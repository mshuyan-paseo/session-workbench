import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createToastBridge } from '../../client/annotations/toast-bridge.ts';

/** A recording double of the official ToastApi (show + error). */
function fakeApi() {
  const calls: Array<{ method: 'show' | 'error'; message: string; variant?: string }> = [];
  return {
    calls,
    api: {
      show(message: string, options?: { variant?: string }) { calls.push({ method: 'show', message, variant: options?.variant }); },
      error(message: string) { calls.push({ method: 'error', message }); },
    },
  };
}

test('notify before any pill mounts is a silent no-op (bridge not ready)', () => {
  const bridge = createToastBridge();
  assert.doesNotThrow(() => bridge.notify('尚未就绪'));
  assert.doesNotThrow(() => bridge.notify('尚未就绪', 'info'));
});

test('notify defaults to the error tone and rides ToastApi.error', () => {
  const bridge = createToastBridge();
  const { calls, api } = fakeApi();
  bridge.register(api);
  bridge.notify('复制失败');
  assert.deepEqual(calls, [{ method: 'error', message: '复制失败' }]);
});

test('info/success/warning tones map onto official show variants', () => {
  const bridge = createToastBridge();
  const { calls, api } = fakeApi();
  bridge.register(api);
  bridge.notify('提示', 'info');
  bridge.notify('成功', 'success');
  bridge.notify('警告', 'warning');
  bridge.notify('失败', 'error');
  assert.deepEqual(calls, [
    { method: 'show', message: '提示', variant: 'info' },
    { method: 'show', message: '成功', variant: 'success' },
    { method: 'show', message: '警告', variant: 'warning' },
    { method: 'error', message: '失败' },
  ]);
});

test('the oldest mounted tab wins; unmounting one tab keeps the others registered', () => {
  const bridge = createToastBridge();
  const first = fakeApi(), second = fakeApi();
  const removeFirst = bridge.register(first.api);
  bridge.register(second.api);
  bridge.notify('甲');
  assert.equal(first.calls.length, 1);
  assert.equal(second.calls.length, 0);
  removeFirst();
  bridge.notify('乙');
  assert.equal(first.calls.length, 1, 'the unmounted tab receives nothing more');
  assert.deepEqual(second.calls, [{ method: 'error', message: '乙' }]);
});

test('the same host API object mounted by two tabs is tracked by token, not identity', () => {
  const bridge = createToastBridge();
  const { calls, api } = fakeApi();
  const removeA = bridge.register(api);
  bridge.register(api);
  removeA();
  bridge.notify('仍在');
  assert.deepEqual(calls, [{ method: 'error', message: '仍在' }], 'the second tab keeps its own entry');
});

test('removers are idempotent and never remove a newer entry', () => {
  const bridge = createToastBridge();
  const first = fakeApi(), second = fakeApi();
  const removeFirst = bridge.register(first.api);
  removeFirst();
  bridge.register(second.api);
  removeFirst(); // late double cleanup must not touch the newer tab
  bridge.notify('消息');
  assert.equal(first.calls.length, 0);
  assert.equal(second.calls.length, 1);
});

test('a throwing host toast never breaks the caller', () => {
  const bridge = createToastBridge();
  bridge.register({
    show() { throw new Error('host toast exploded'); },
    error() { throw new Error('host toast exploded'); },
  });
  assert.doesNotThrow(() => bridge.notify('失败', 'error'));
  assert.doesNotThrow(() => bridge.notify('提示', 'info'));
});

test('after the last tab unmounts the bridge is silent again', () => {
  const bridge = createToastBridge();
  const { calls, api } = fakeApi();
  const remove = bridge.register(api);
  remove();
  bridge.notify('静默');
  assert.equal(calls.length, 0);
});
