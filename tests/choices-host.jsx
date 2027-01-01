import React, { createContext, forwardRef, useContext, useImperativeHandle, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { z } from 'zod';
import { actionSubmitsSelections, choiceInputKey, CHOICES_METADATA_KEY, CHOICES_TOOL, choiceSubmitMessageId, buildChoiceSubmitMessage } from './shared/choices.ts';
import { clearChoiceDraftsForAgent } from './client/choices/draft-store.ts';
// 派单 135-B R1：真实 Paseo 浅/深主题令牌（出处见 host-theme.mjs PROVENANCE），删除旧 #444 统一映射。
import { lightTheme, darkTheme } from './tests/host-theme.mjs';
// 派单 158：共享 RN-web 样式展开与真实 Lucide SVG 图标（paddingHorizontal/Vertical、borderStyle、真实复选框图标）。
import { rnStyle, rnTextStyle, Icon } from './tests/shared/rn-test-primitives.jsx';
import { HostComposerPill } from './tests/shared/host-composer-pill.jsx';
import { renderMarkdownBlocks } from './tests/shared/markdown-blocks.jsx';
import { QA_TOPICS_METADATA_KEY, QA_STATE_METADATA_KEY, deriveReview, parseQaStoredProjection, projectQaStateDoc, serializeQaPublicDoc } from './shared/qa-contract.ts';
import { advanceQaConsumedWatermarkForExplicitCards, nextQaReadUpToSeqPrefix } from './shared/qa-stream.ts';
export { Icon };

// ---- 忠实宿主替身：SDK UI 原语（与 browser-host.jsx 同语义，RN 基础样式 + 真实 RN-web 展开）----
export const Platform = { OS: 'web', Version: 'test' };
// v0.8.13：原生键盘回归可显式让真实 RN 平台分支运行在 Edge 中；默认仍为 web，既有移动 Web 套件不受影响。
if (typeof window !== 'undefined') {
  const swQuery = new URLSearchParams(window.location?.search ?? '');
  if (swQuery.get('nativeKeyboard') === '1') Platform.OS = swQuery.get('platform') === 'android' ? 'android' : 'ios';
}
// v0.8.12: named react-native imports used by production keyboard avoidance / image primitives.
export const Dimensions = {
  get: (kind) => kind === 'screen'
    ? { width: typeof window !== 'undefined' ? window.innerWidth : 390, height: typeof window !== 'undefined' ? window.innerHeight : 844 }
    : { width: typeof window !== 'undefined' ? window.innerWidth : 390, height: typeof window !== 'undefined' ? window.innerHeight : 844 },
  addEventListener: () => ({ remove() {} }),
};
// v0.8.13：忠实 RN Keyboard 事件替身。旧版 addListener 永不回调、KeyboardAvoidingView 只是普通 div，
// 既不能驱动真实 hook，也无法暴露生产误用非宿主 KAV 的问题。现在按 RN API 订阅/退订并派发真实形状事件。
const swNativeKeyboardListeners = new Map();
let swNativeKeyboardVisible = false;
export const Keyboard = {
  addListener: (eventName, handler) => {
    let set = swNativeKeyboardListeners.get(eventName);
    if (!set) { set = new Set(); swNativeKeyboardListeners.set(eventName, set); }
    set.add(handler);
    return { remove() { set.delete(handler); } };
  },
  dismiss: () => {},
  isVisible: () => swNativeKeyboardVisible,
};
// Paseo 0.22.4 的主聊天避让由内部 KeyboardShiftProvider / KeyboardTranslateView（keyboard-controller + Reanimated）承担，
// 并不向插件公开；插件误用 RN KeyboardAvoidingView 时测试必须显式失败，绝不再用惰性 div 伪装它生效。
export function KeyboardAvoidingView() {
  throw new Error('KeyboardAvoidingView is not Paseo host keyboard avoidance and is unavailable to plugin UI');
}
export const HostContext = createContext('s1');

function useLayoutCallback(ref, onLayout) {
  const cbRef = useRef(onLayout);
  cbRef.current = onLayout;
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || typeof cbRef.current !== 'function') return;
    let lastX = -1;
    let lastY = -1;
    let lastW = -1;
    let lastH = -1;
    const realOnLayout = typeof window !== 'undefined' && new URLSearchParams(window.location?.search ?? '').get('realOnLayout') === '1';
    const report = () => {
      if (typeof cbRef.current !== 'function') return;
      // R192: 与真实 RN onLayout 一致——位置变化（例如上方原文加载后卡片 y 下移）也必须上报，
      // 不能只在宽高变化时才触发，否则问答专注页的卡片绝对 y 会停留在加载前的旧值。
      const x = Math.round(el.offsetLeft * 10) / 10;
      const y = Math.round(el.offsetTop * 10) / 10;
      const r = el.getBoundingClientRect();
      const w = Math.round(r.width * 10) / 10;
      const h = Math.round(r.height * 10) / 10;
      if (x === lastX && y === lastY && w === lastW && h === lastH) return;
      lastX = x;
      lastY = y;
      lastW = w;
      lastH = h;
      if (realOnLayout) {
        const log = (window.__swR210LayoutReports ??= []);
        log.push({ testID: el.getAttribute('data-testid') ?? null, y, width: w, height: h });
      }
      cbRef.current({ nativeEvent: { layout: { x, y, width: w, height: h } } });
    };
    report();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(report);
    ro.observe(el);
    // R192 legacy test double: the historical suite intentionally observed offsetParent size changes
    // so cached card y followed siblings. Real react-native-web onLayout only observes the element's
    // OWN box; R210 adds `realOnLayout=1` to bypass this artificial parent repaint and reproduce the
    // genuine stale-onLayout bug (sibling growth does not change this card's width/height).
    let parentRo = null;
    const offsetParent = el.offsetParent;
    if (!realOnLayout && offsetParent && offsetParent !== el) {
      parentRo = new ResizeObserver(report);
      parentRo.observe(offsetParent);
    }
    return () => { ro.disconnect(); parentRo?.disconnect(); };
  }, [ref]);
}

function dataSetAttrs(dataSet) {
  if (!dataSet || typeof dataSet !== 'object') return {};
  const out = {};
  for (const [key, value] of Object.entries(dataSet)) {
    if (value === undefined || value === null) continue;
    out[`data-${key.replace(/[A-Z]/g, ch => `-${ch.toLowerCase()}`)}`] = String(value);
  }
  return out;
}
export const View = forwardRef(function View({ children, style, onLayout, dataSet, ...rest }, ref) {
  const innerRef = useRef(null);
  useImperativeHandle(ref, () => innerRef.current);
  useLayoutCallback(innerRef, onLayout);
  return <div ref={innerRef} data-testid={rest.testID} {...dataSetAttrs(dataSet)} style={{ boxSizing: 'border-box', display: 'flex', flexDirection: 'column', alignItems: 'stretch', flexShrink: 0, ...rnStyle(style) }} role={rest.accessibilityRole} aria-label={rest.accessibilityLabel}>{children}</div>;
});
export const Text = forwardRef(function Text({ children, style, accessibilityRole, accessibilityLabel, numberOfLines, testID, onLayout }, forwardedRef) {
  const ref = useRef(null);
  useImperativeHandle(forwardedRef, () => ref.current);
  useLayoutCallback(ref, onLayout);
  const clampStyle = typeof numberOfLines === 'number' && numberOfLines > 0
    ? { display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: numberOfLines, overflow: 'hidden', textOverflow: 'ellipsis' }
    : {};
  return <span ref={ref} data-testid={testID} style={{ whiteSpace: 'pre-wrap', ...rnTextStyle(style), ...clampStyle }} role={accessibilityRole} aria-label={accessibilityLabel}>{children}</span>;
});
export const Pressable = forwardRef(function Pressable({
  children, style, onPress, disabled, testID, onLayout,
  accessibilityLabel, accessibilityRole, accessibilityState, accessibilityHint,
  onHoverIn, onHoverOut, onFocus, onBlur,
}, forwardedRef) {
  const ref = useRef(null);
  useImperativeHandle(forwardedRef, () => ref.current);
  useLayoutCallback(ref, onLayout);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [pressed, setPressed] = useState(false);
  const resolvedStyle = typeof style === 'function' ? style({ pressed, hovered, focused }) : style;
  return (
    <div
      ref={ref}
      data-testid={testID}
      role={accessibilityRole ?? 'button'}
      tabIndex={disabled ? undefined : 0}
      aria-label={accessibilityLabel}
      aria-description={accessibilityHint}
      data-accessibility-hint={accessibilityHint}
      aria-disabled={disabled ? true : undefined}
      aria-checked={accessibilityState?.checked}
      aria-selected={accessibilityState?.selected}
      aria-expanded={accessibilityState?.expanded}
      onClick={disabled ? undefined : onPress}
      onKeyDown={disabled ? undefined : (e) => {
        if (e.key === ' ' || e.key === 'Enter') {
          e.preventDefault();
          onPress?.(e);
        }
      }}
      onMouseEnter={(e) => { setHovered(true); onHoverIn?.(e); }}
      onMouseLeave={(e) => { setHovered(false); setPressed(false); onHoverOut?.(e); }}
      onMouseDown={() => { if (!disabled) setPressed(true); }}
      onMouseUp={() => setPressed(false)}
      onFocus={(e) => { setFocused(true); onFocus?.(e); }}
      onBlur={(e) => { setFocused(false); onBlur?.(e); }}
      style={{
        boxSizing: 'border-box', display: 'flex', flexDirection: 'column', alignItems: 'stretch',
        flexShrink: 0, cursor: disabled ? 'default' : 'pointer', outline: 'none',
        ...rnStyle(resolvedStyle),
      }}
    >{children}</div>
  );
});
export const ScrollView = forwardRef(function ScrollView({ children, style, contentContainerStyle, testID, onLayout, onContentSizeChange, onScroll, keyboardShouldPersistTaps, keyboardDismissMode, horizontal, showsHorizontalScrollIndicator, showsVerticalScrollIndicator }, ref) {
  const outerRef = useRef(null);
  const contentRef = useRef(null);
  const onContentRef = useRef(onContentSizeChange);
  onContentRef.current = onContentSizeChange;
  useLayoutCallback(outerRef, onLayout);
  useLayoutEffect(() => {
    const el = contentRef.current;
    if (!el || typeof onContentRef.current !== 'function') return;
    let lastW = -1;
    let lastH = -1;
    const report = () => {
      if (typeof onContentRef.current !== 'function') return;
      const w = Math.round(el.scrollWidth * 10) / 10;
      const h = Math.round(el.scrollHeight * 10) / 10;
      if (w === lastW && h === lastH) return;
      lastW = w;
      lastH = h;
      onContentRef.current(w, h);
    };
    report();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(report);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  useImperativeHandle(ref, () => {
    const el = outerRef.current;
    if (!el) return null;
    // RN wrapper calls ({x,y,animated}); native DOM / R3 scrollToY calls ({left,top,behavior}).
    // Accept both when this fixture augments a real DOM node; native Element.prototype.scrollTo
    // itself is never relied upon to understand RN keys.
    const scrollTo = (opts = {}) => {
      const x = opts.x ?? opts.left ?? 0;
      const y = opts.y ?? opts.top ?? 0;
      el.scrollLeft = x;
      el.scrollTop = y;
      el.dispatchEvent(new Event('scroll'));
    };
    // R163：真实 RN ScrollView.scrollToEnd 忠实替身（滚到内容底部并触发 onScroll 同步）。
    const scrollToEnd = ({ animated = true } = {}) => {
      void animated;
      el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
      el.dispatchEvent(new Event('scroll'));
    };
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location?.search ?? '');
      if (params.get('realOnLayout') === '1') {
        // R210 wrapper fidelity: real react-native-web ScrollView ref.current is an imperative
        // handle, NOT the DOM node. Top-level geometry props intentionally do not exist.
        if (params.get('bareScrollHandle') === '1') return { scrollTo, scrollToEnd };
        return { scrollTo, scrollToEnd, getScrollableNode: () => el, getNativeScrollRef: () => null };
      }
    }
    // Legacy default suites keep the augmented real DOM element.
    el.scrollTo = scrollTo;
    el.scrollToEnd = scrollToEnd;
    return el;
  });
  return (
    <div
      ref={outerRef}
      data-scrollview="true"
      data-testid={testID}
      data-horizontal={horizontal ? 'true' : undefined}
      data-keyboard-should-persist-taps={keyboardShouldPersistTaps}
      data-keyboard-dismiss-mode={keyboardDismissMode}
      onScroll={(e) => {
        if (typeof onScroll !== 'function') return;
        const el = e.currentTarget;
        onScroll({
          nativeEvent: {
            contentOffset: { x: el.scrollLeft, y: el.scrollTop },
            contentSize: { width: el.scrollWidth, height: el.scrollHeight },
            layoutMeasurement: { width: el.clientWidth, height: el.clientHeight },
          },
        });
      }}
      style={{ boxSizing: 'border-box', display: 'flex', flexDirection: horizontal ? 'row' : 'column', flexGrow: 0, flexShrink: 1, overflowY: horizontal ? 'hidden' : 'auto', overflowX: horizontal ? 'auto' : 'visible', ...rnStyle(style) }}
    >
      <div ref={contentRef} data-scroll-content="true" style={{ boxSizing: 'border-box', position: 'relative', display: 'flex', flexDirection: 'column', flexShrink: 0, ...rnStyle(contentContainerStyle) }}>{children}</div>
    </div>
  );
});
// R174 r3: faithful DOM textarea double. Forwards the DOM node ref (so production can measure real
// scrollHeight like RN-web TextInput does), honours scrollEnabled->overflowY, and reports content size.
export const TextInput = forwardRef(function TextInput({ accessibilityLabel, value, defaultValue, onChangeText, placeholder, editable, multiline, numberOfLines, maxLength, style, testID, autoFocus, onFocus, onBlur, onKeyDown, scrollEnabled, onContentSizeChange, onLayout }, ref) {
  const innerRef = useRef(null);
  const assignRef = node => {
    innerRef.current = node;
    // v0.8.17：镜像 RN TextInput.isFocused，供生产自动聚焦兜底判定「已聚焦不重复 focus」。
    if (node) node.isFocused = () => document.activeElement === node;
    if (typeof ref === 'function') ref(node);
    else if (ref) ref.current = node;
  };
  useLayoutEffect(() => {
    const el = innerRef.current;
    if (!el) return;
    if (multiline && scrollEnabled !== undefined) el.style.overflowY = scrollEnabled ? 'auto' : 'hidden';
    onContentSizeChange?.(el.offsetWidth, el.scrollHeight);
    onLayout?.({ nativeEvent: { layout: { x: el.offsetLeft, y: el.offsetTop, width: el.offsetWidth, height: el.offsetHeight } } });
  }, [value, multiline, scrollEnabled, style]);
  const isTextarea = multiline !== false;
  const common = {
    ref: assignRef,
    'data-testid': testID,
    'aria-label': accessibilityLabel,
    placeholder,
    disabled: editable === false,
    maxLength,
    rows: numberOfLines,
    style: (() => {
      const css = { boxSizing: 'border-box', font: 'inherit', resize: isTextarea ? 'vertical' : 'none', ...rnStyle(style) };
      // RN lineHeight is absolute px; CSS unitless line-height is a multiplier. Match RN-web/rnTextStyle.
      if (typeof css.lineHeight === 'number') css.lineHeight = `${css.lineHeight}px`;
      if (isTextarea && scrollEnabled !== undefined) css.overflowY = scrollEnabled ? 'auto' : 'hidden';
      return css;
    })(),
    ...(value !== undefined ? { value } : {}),
    ...(value === undefined && defaultValue !== undefined ? { defaultValue } : {}),
    ...(autoFocus ? { autoFocus: true } : {}),
    onChange: event => onChangeText?.(event.target.value),
    onFocus: event => onFocus?.(event),
    onBlur: event => onBlur?.(event),
    onKeyDown: event => onKeyDown?.(event),
  };
  return isTextarea ? <textarea {...common} /> : <input {...common} type="text" />;
});
// R145：真实 RN Image 的浏览器替身（blob:/data: URI，objectFit 对齐 resizeMode）。
export const Image = ({ source, style, resizeMode, accessibilityLabel, testID }) => (
  <img
    data-testid={testID}
    data-qa-rn-image="true"
    src={typeof source === 'string' ? source : source?.uri}
    alt={accessibilityLabel ?? ''}
    style={{ boxSizing: 'border-box', display: 'block', objectFit: resizeMode === 'contain' ? 'contain' : 'cover', ...rnStyle(style) }}
  />
);
export const theme = {
  colors: { ...lightTheme.colors },
  fontSize: { ...lightTheme.fontSize },
};
export const layout = { compact: false, platform: 'web' };
// 派单 221（R80）：宿主 ComposerPill 忠实替身（真实 Pill 规格，见 tests/shared/host-composer-pill.jsx）。
export const ComposerPill = props => <HostComposerPill {...props} theme={theme} />;
export function defineRpc(c) { return c; }
export function defineSubscription(c) { return c; }
// R193：生产新增 shared/settings.ts（defineSettings）与 useSettings/Toggle 引用；补齐默认关闭替身。
export function defineSettings(definition) { return definition; }
export function useSettings(definition) {
  const values = definition?.schema ? definition.schema.parse({}) : {};
  return { status: 'ready', values, revision: 'choices-test', saving: false, saveError: null, save: async () => true, reset: async () => true, reload: async () => {} };
}
// R193 返工#1 MF-02：Toggle 是作曲家工具栏控件（仅图标、无设置开关语义），不再伪装成带文字开关；
// 设置开关用 SettingsSwitch（真实 switch 语义：可见 label + aria-checked + onValueChange(boolean)）。
export function Toggle({ value, onValueChange, testID }) {
  return <Pressable testID={testID} accessibilityRole="button" accessibilityState={{ checked: value ? true : false }} onPress={() => onValueChange?.({ value: !value })}><Text>{value ? '●' : '○'}</Text></Pressable>;
}
export function SettingsSection({ title, info, children, testID }) {
  return <div data-testid={testID} data-settings-section="true"><strong>{title}</strong>{info ? <div>{info}</div> : null}{children}</div>;
}
export function SettingsSwitch({ label, hint, value, onValueChange, disabled, testID }) {
  return (
    <div data-testid={testID} role="switch" aria-checked={value ? true : false} aria-label={label} aria-disabled={disabled ? true : undefined}
      onClick={disabled ? undefined : () => onValueChange?.(!value)} style={{ cursor: disabled ? 'default' : 'pointer', display: 'flex', flexDirection: 'column', gap: 4 }}>
      <span>{label}</span>{hint ? <span style={{ opacity: 0.7 }}>{hint}</span> : null}
    </div>
  );
}
// R265：官方 SettingsSelect 忠实替身（label/hint/value/options/onValueChange/disabled/testID；真实 select 可交互）。
export function SettingsSelect({ label, hint, value, options, onValueChange, disabled, testID }) {
  return (
    <div data-settings-select="true" style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      <span>{label}</span>
      {hint ? <span style={{ opacity: 0.7 }}>{hint}</span> : null}
      <select data-testid={testID} aria-label={label} value={value} disabled={disabled === true}
        onChange={event => onValueChange?.(event.target.value)} style={{ cursor: disabled ? 'default' : 'pointer' }}>
        {(options ?? []).map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select>
    </div>
  );
}
export const PluginAttachmentItemSchema = z.any();
export const PluginAttachmentSearchPayloadSchema = z.any();
export async function copyText() {}

// R163：移动端 Web 软键盘模拟——忠实 visualViewport 夹具。默认 height=window.innerHeight（未弹键盘，零遮挡）；
// 测试控制 setSimulatedKeyboardHeight(300) 将可视视口高度收缩 300px 并在真实监听目标上派发 resize。
const swKeyboardViewportTarget = typeof EventTarget !== 'undefined' ? new EventTarget() : null;
let swSimulatedKeyboardHeight = 0;
if (typeof window !== 'undefined' && swKeyboardViewportTarget) {
  try {
    const simulatedVisualViewport = {
      get height() { return Math.max(0, (Number(window.innerHeight) || 0) - swSimulatedKeyboardHeight); },
      get offsetTop() { return 0; },
      get width() { return Number(window.innerWidth) || 0; },
      get scale() { return 1; },
      get pageTop() { return 0; },
      get pageLeft() { return 0; },
      addEventListener(type, listener, options) { swKeyboardViewportTarget.addEventListener(type, listener, options); },
      removeEventListener(type, listener, options) { swKeyboardViewportTarget.removeEventListener(type, listener, options); },
      dispatchEvent(event) { return swKeyboardViewportTarget.dispatchEvent(event); },
    };
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: simulatedVisualViewport });
  } catch { /* 非浏览器或属性不可覆写保持原生 visualViewport */ }
}

// ---- 宿主代理快照缓存替身（useAgent 官方投影 + 写入广播）----
export const controls = window.fixture = {
  revision: 0, listeners: new Set(),
  submitCalls: [], sendCalls: [], qaCalls: [],
  transformer: null, renderer: null, pillItem: null,
  // R145 QA v3 宿主替身观测面
  qaV3Calls: [], qaV3Rounds: new Map(), qaV3PageSize: 999, qaV3Failures: new Map(), qaV3Submissions: [], qaV3BatchSends: [], qaV3QueuedBatches: [], qaImageCalls: [], qaV3ImageError: null,
  qaV3HeldMetadata: null, qaV3ReplyDelays: new Map(), qaV3DelayedDeliveries: [],
  // R145-r2：追问出站 journal/发送观测（clientRequestId 强校验与丢失响应后的幂等重试）
  qaV3FollowSends: [], qaV3Outbound: new Map(), qaV3DropResponses: new Map(),
};
controls.setSimulatedKeyboardHeight = height => {
  swSimulatedKeyboardHeight = Math.max(0, Number(height) || 0);
  try { swKeyboardViewportTarget?.dispatchEvent(new Event('resize')); } catch { /* ignore */ }
};
controls.simulatedKeyboardHeight = () => swSimulatedKeyboardHeight;
// v0.8.13：RN 原生 Keyboard 事件夹具（仅 nativeKeyboard=1 时生产 hook 使用）。不触发 visualViewport；
// 事件形状与 iOS Keyboard 模块一致：endCoordinates.screenY 为完整屏幕坐标，键盘顶 = 屏高 - 键盘高。
controls.emitNativeKeyboard = (eventName, height) => {
  const screenHeight = Math.max(0, Number(window.innerHeight) || 844);
  const screenWidth = Math.max(0, Number(window.innerWidth) || 390);
  const rawHeight = Math.max(0, Number(height) || 0);
  const hiding = eventName === 'keyboardWillHide' || eventName === 'keyboardDidHide' || rawHeight === 0;
  swNativeKeyboardVisible = !hiding;
  const event = { endCoordinates: { height: hiding ? 0 : rawHeight, width: screenWidth, screenX: 0, screenY: hiding ? screenHeight : screenHeight - rawHeight } };
  for (const handler of Array.from(swNativeKeyboardListeners.get(eventName) ?? [])) handler(event);
};
controls.setNativeKeyboardHeight = height => {
  const rawHeight = Math.max(0, Number(height) || 0);
  if (rawHeight > 0) {
    controls.emitNativeKeyboard('keyboardWillShow', rawHeight);
    controls.emitNativeKeyboard('keyboardDidShow', rawHeight);
  } else {
    controls.emitNativeKeyboard('keyboardWillHide', 0);
    controls.emitNativeKeyboard('keyboardDidHide', 0);
  }
};
const emit = () => { controls.revision++; controls.listeners.forEach(l => l()); };
// 派单 135-B R1 / 158：浅/深主题切换（同步文档背景色，emit 触发组件重渲染）。
controls.setTheme = (mode) => {
  const t = mode === 'dark' ? darkTheme : lightTheme;
  theme.colors = { ...t.colors };
  theme.fontSize = { ...t.fontSize };
  document.body.style.background = t.colors.surface0;
  document.body.style.color = t.colors.foreground;
  emit();
};
// 派单 161：切换宿主 layout.compact / platform（桌面/手机由宿主 layout.compact 驱动，不靠窗口宽度自判）。
controls.setLayout = (next) => {
  if (next && typeof next === 'object') Object.assign(layout, next);
  emit();
};
// R120 r3：供动态字号回归模拟宿主实时更新 theme.fontSize（真实组件仍只读 theme.fontSize.sm/base）。
controls.setFontSize = (next) => {
  if (next && typeof next === 'object') Object.assign(theme.fontSize, next);
  emit();
};
export const useFixtureRevision = () => useSyncExternalStore(l => { controls.listeners.add(l); return () => controls.listeners.delete(l); }, () => controls.revision);
// R122：官方 <Markdown> 忠实替身（块级/行内渲染共用 tests/shared/markdown-blocks.jsx）。
// 生产 PendingChoicesPanel 直接使用 @getpaseo/plugin/client/ui 的 Markdown，替身保留官方主题前景色与 data-markdown 包装。
export const Markdown = ({ children }) => {
  useFixtureRevision();
  return <div data-markdown="true" style={{ color: theme.colors.foreground, minWidth: 0, maxWidth: '100%', overflowWrap: 'anywhere', wordBreak: 'break-word', lineHeight: 1.55 }}>{renderMarkdownBlocks(children)}</div>;
};

// R170：官方 Modal / useToast / useComposers 的最小忠实替身（批注 EditorModal 与底层批注胶囊共用）。
export function Modal({ open, title, children, onOpenChange }) {
  if (!open) return null;
  const content = (
    <div data-testid="plugin-modal" data-modal="true" role="dialog" aria-label={title} style={{ position: 'fixed', inset: 0, zIndex: 500, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'rgba(0,0,0,0.35)' }}>
      <div style={{ width: 'min(420px, calc(100vw - 32px))', maxHeight: '82vh', overflowY: 'auto', boxSizing: 'border-box', padding: 16, display: 'flex', flexDirection: 'column', gap: 12, borderRadius: 16, background: theme.colors.surface0, color: theme.colors.foreground, border: `1px solid ${theme.colors.border}` }}>
        {title ? <strong>{title}</strong> : null}
        {children}
      </div>
    </div>
  );
  return typeof document === 'undefined' || !document.body ? content : createPortal(content, document.body);
}
Modal.Content = ({ children }) => <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>{children}</div>;
const noopToast = Object.freeze({ show() {}, error() {} });
export function useToast() { return noopToast; }
export function useComposers() { return []; }
const agentSnapshots = new Map();
// localStorage 持久化 metadata：同一 browser context 的两页共享同一「daemon」状态，
// storage 事件跨页广播（忠实宿主写入广播全端）。RPC 调用时新鲜读盘，模拟事务新鲜读。
const metaKey = agentId => 'choices.test.meta.' + agentId;
const archKey = agentId => 'choices.test.arch.' + agentId;
function readMeta(agentId) { try { return JSON.parse(localStorage.getItem(metaKey(agentId)) ?? '{}'); } catch { return {}; } }
function readArchived(agentId) { return localStorage.getItem(archKey(agentId)) ?? null; }
function agentSnapshot(agentId) {
  return { id: agentId, workspaceId: 'w1', title: '会话 ' + agentId, status: 'idle', metadata: readMeta(agentId), archivedAt: readArchived(agentId) };
}
window.addEventListener('storage', e => { if (e.key && (e.key.startsWith('choices.test.meta.') || e.key.startsWith('choices.test.arch.'))) emit(); });
export const useAgent = (id, selector) => { useFixtureRevision(); return selector(agentSnapshot(typeof id === 'string' ? id : id.id)); };
controls.setAgentMetadata = (agentId, patch) => { localStorage.setItem(metaKey(agentId), JSON.stringify({ ...readMeta(agentId), ...patch })); emit(); };
controls.setArchived = (agentId, archived) => {
  if (archived) localStorage.setItem(archKey(agentId), new Date().toISOString()); else localStorage.removeItem(archKey(agentId));
  // 忠实 archive.after：同步置文档 archivedAt（客户端视图据此判归档）。
  const doc = readMeta(agentId)[CHOICES_METADATA_KEY];
  if (doc) controls.setAgentMetadata(agentId, { [CHOICES_METADATA_KEY]: { ...doc, archivedAt: archived ? Date.now() : null } });
  emit();
};
controls.clearChoices = (agentId) => {
  const meta = readMeta(agentId);
  delete meta[CHOICES_METADATA_KEY];
  localStorage.setItem(metaKey(agentId), JSON.stringify(meta));
  clearChoiceDraftsForAgent('s1', agentId);
  emit();
};
// R122：独立 AI 回答 metadata 键（绝不混入 choices 文档）。
const QA_METADATA_KEY = 'session-workbench-qa-answers';
const QA_RPC_NAME = 'session-workbench.qa-answers.control';
controls.clearQaAnswers = (agentId) => {
  qaPendingWrites.delete(agentId);
  const meta = readMeta(agentId);
  delete meta[QA_METADATA_KEY];
  localStorage.setItem(metaKey(agentId), JSON.stringify(meta));
  emit();
};
const qaPendingWrites = new Map();
function effectiveQaMeta(agentId) { return qaPendingWrites.get(agentId) ?? readMeta(agentId); }
controls.qaDoc = agentId => effectiveQaMeta(agentId)[QA_METADATA_KEY] ?? null;
let qaFailure = null;
let qaDelayMs = 0;
// R134-S2：仅测试用——模拟 RPC 成功落盘但宿主 metadata 广播延迟到达客户端（tombstone 回归专用）。
let qaBroadcastDelayMs = 0;
controls.failNextQaRpc = msg => { qaFailure = msg; };
controls.delayNextQaRpc = ms => { qaDelayMs = ms; };
controls.delayNextQaBroadcast = ms => { qaBroadcastDelayMs = Math.max(0, Number(ms) || 0); };
function commitQaMetadata(agentId, patch) {
  const delay = qaBroadcastDelayMs;
  qaBroadcastDelayMs = 0;
  const next = { ...effectiveQaMeta(agentId), ...patch };
  if (delay <= 0) {
    qaPendingWrites.delete(agentId);
    controls.setAgentMetadata(agentId, patch);
    return;
  }
  // 服务端账本已更新（qaPendingWrites 让后续 RPC 看到最新版本），但本页 useAgent 的 localStorage 广播晚 delay ms 才到。
  qaPendingWrites.set(agentId, next);
  setTimeout(() => {
    if (qaPendingWrites.get(agentId) !== next) return;
    qaPendingWrites.delete(agentId);
    localStorage.setItem(metaKey(agentId), JSON.stringify(next));
    emit();
  }, delay);
}
function sortQaIds(items) {
  return Object.keys(items).sort((a, b) => {
    const delta = (items[b].updatedAt ?? 0) - (items[a].updatedAt ?? 0);
    if (delta !== 0) return delta;
    const seq = n => Number(/(\d+)$/.exec(n)?.[1] ?? 0);
    return seq(b) - seq(a);
  });
}
controls.seedQaAnswers = (agentId, defs, base = Date.now()) => {
  const items = {};
  defs.forEach((def, index) => {
    const answerId = def.answerId ?? `qa-${index + 1}`;
    const createdAt = def.createdAt ?? base + index * 1000;
    const updatedAt = def.updatedAt ?? createdAt;
    const read = def.read === true;
    items[answerId] = {
      answerId,
      question: def.question ?? `问题 ${answerId}`,
      ...(def.summary !== undefined && String(def.summary).trim() ? { summary: String(def.summary).trim() } : {}),
      answer: def.answer ?? '回答正文',
      ...(def.detail !== undefined && String(def.detail).trim() ? { detail: String(def.detail).trim() } : {}),
      read,
      readAt: read ? (def.readAt ?? updatedAt) : null,
      createdAt,
      updatedAt,
    };
  });
  const doc = { version: 1, agentId, seq: defs.reduce((max, def, index) => Math.max(max, Number(/(\d+)$/.exec(def.answerId ?? `qa-${index + 1}`)?.[1] ?? 0)), 0), order: sortQaIds(items), items };
  controls.setAgentMetadata(agentId, { [QA_METADATA_KEY]: doc });
  return doc;
};

// ---- 忠实 choices RPC 替身（对齐 server/choices/service 语义：首写获胜/幂等/重试/过期/归档）----
let sendFailure = null;
let rpcFailure = null;
let submitDelayMs = 0;
controls.failNextSubmitSend = msg => { sendFailure = msg; };
controls.failNextSubmitRpc = msg => { rpcFailure = msg; };
controls.delayNextSubmitRpc = ms => { submitDelayMs = ms; };
controls.seedCards = (agentId, defs) => {
  const now = Date.now();
  clearChoiceDraftsForAgent('s1', agentId);
  const cards = {};
  let seq = 1;
  for (const def of defs) {
    const { input, opts = {} } = def;
    const cardId = opts.cardId ?? `c-${seq}`;
    seq += 1;
    const mode = input.mode ?? 'multi';
    const items = input.items ?? [];
    const actions = input.actions && input.actions.length > 0
      ? input.actions
      : (mode === 'text' ? [{ id: 'submit', label: '提交回答', kind: 'primary', submitsSelections: true }] : []);
    const normalized = { ...input, mode, items, actions };
    cards[cardId] = {
      cardId, inputKey: choiceInputKey(normalized), title: input.title, hint: input.hint,
      ...(input.detail !== undefined ? { detail: input.detail } : {}),
      groups: input.groups ?? [],
      items, actions,
      mode,
      allowNote: input.allowNote === true || mode === 'text',
      ...(input.notePlaceholder !== undefined ? { notePlaceholder: input.notePlaceholder } : {}),
      ...(input.noteRequired !== undefined ? { noteRequired: input.noteRequired } : {}),
      createdAt: opts.createdAt ?? now, expiresAt: opts.expiresAt ?? now + 72 * 3600_000,
      submission: opts.submission ?? null, resolved: opts.resolved ?? null,
    };
  }
  const doc = { version: 1, agentId, nextSeq: seq, archivedAt: null, updatedAt: now, cards };
  controls.setAgentMetadata(agentId, { [CHOICES_METADATA_KEY]: doc });
  return Object.values(cards);
};
controls.seedCard = (agentId, input, opts = {}) => {
  const [card] = controls.seedCards(agentId, [{ input, opts: { cardId: 'c-1', ...opts } }]);
  return card;
};
controls.cardDoc = agentId => agentSnapshot(agentId).metadata[CHOICES_METADATA_KEY] ?? null;
function doChoicesRpc(input) {
  controls.submitCalls.push(input);
  const agentId = input.agentId;
  const doc = controls.cardDoc(agentId);
  if (input.action === 'get' || input.action === 'refresh') {
    const archived = doc?.archivedAt != null || agentSnapshot(agentId).archivedAt != null;
    const cards = Object.values(doc?.cards ?? {}).map(c => ({ ...c, state: archived ? 'archived' : c.submission ? (c.submission.sendFailed ? 'send_failed' : 'submitted') : c.resolved ? 'resolved' : Date.now() >= c.expiresAt ? 'expired' : 'awaiting' }));
    return Promise.resolve({ cards });
  }
  if (input.action === 'submit') {
    if (rpcFailure) { const m = rpcFailure; rpcFailure = null; return Promise.reject(new Error(m)); }
    if (!doc || !doc.cards[input.cardId]) return Promise.reject(new Error('卡片不存在'));
    if (doc.archivedAt != null || agentSnapshot(agentId).archivedAt != null) return Promise.reject(new Error('会话已归档'));
    const card = doc.cards[input.cardId];
    const now = Date.now();
    const messageId = choiceSubmitMessageId(agentId, input.cardId);
    if (card.submission && !card.submission.sendFailed) return Promise.resolve({ card: { ...card, state: 'submitted' } });
    if (card.resolved) return Promise.reject(new Error('卡片已撤回'));
    const doSend = sub => {
      controls.sendCalls.push({ agentId, messageId, text: buildChoiceSubmitMessage(card, sub), activeTurnBehavior: 'queue', note: sub.note });
      if (sendFailure) { const m = sendFailure; sendFailure = null; throw new Error(m); }
    };
    if (card.submission && card.submission.sendFailed) {
      const sub = { ...card.submission, sendFailed: false };
      try { doSend(sub); } catch { return Promise.resolve({ card: { ...card, state: 'send_failed' } }); }
      const next = { ...doc, cards: { ...doc.cards, [input.cardId]: { ...card, submission: sub } } };
      controls.setAgentMetadata(agentId, { [CHOICES_METADATA_KEY]: next });
      return Promise.resolve({ card: { ...next.cards[input.cardId], state: 'submitted' } });
    }
    if (now >= card.expiresAt) return Promise.reject(new Error('卡片已过期'));
    if (!card.actions.some(a => a.id === input.actionId)) return Promise.reject(new Error('动作不存在'));
    const itemIds = new Set(card.items.map(i => i.id));
    if (input.selectedIds.some(id => !itemIds.has(id))) return Promise.reject(new Error('条目不存在'));
    const action = card.actions.find(a => a.id === input.actionId);
    const mode = card.mode ?? 'multi';
    const note = typeof input.note === 'string' ? input.note.trim() : '';
    // R242：allowNote!==false 且补充说明非空时，single/multi 零勾选也可直接提交；allowNote=false 不得硬传 note 绕过。
    const noteAllowed = card.allowNote !== false;
    if (mode === 'single' && input.selectedIds.length > 1) return Promise.reject(new Error('单选卡片最多只能选择 1 项'));
    // 派单 207-A S-02：替身服务端与真实服务端/客户端共用唯一权威 actionSubmitsSelections（省略口径一致）。
    const submits = actionSubmitsSelections(action);
    if (mode === 'text') {
      if (submits && (card.noteRequired ?? true) && !note) return Promise.reject(new Error('文本回答不能为空，请输入回答或选择推荐答案'));
    } else if (submits && input.selectedIds.length === 0 && !(noteAllowed && note.length > 0)) {
      return Promise.reject(new Error(noteAllowed ? (mode === 'single' ? '请选择一个选项或填写补充说明后再提交' : '请至少勾选一项或填写补充说明后再提交') : '请至少选择一项后再提交'));
    }
    const selectedIds = mode === 'text' || !submits ? [] : input.selectedIds;
    const sub = { action: input.actionId, selectedIds, ...(note ? { note } : {}), messageId, submittedAt: now, sendFailed: false };
    const recorded = { ...doc, cards: { ...doc.cards, [input.cardId]: { ...card, submission: sub } } };
    controls.setAgentMetadata(agentId, { [CHOICES_METADATA_KEY]: recorded });
    try { doSend(sub); } catch {
      const failed = { ...doc, cards: { ...doc.cards, [input.cardId]: { ...card, submission: { ...sub, sendFailed: true } } } };
      controls.setAgentMetadata(agentId, { [CHOICES_METADATA_KEY]: failed });
      return Promise.resolve({ card: { ...failed.cards[input.cardId], state: 'send_failed' } });
    }
    return Promise.resolve({ card: { ...recorded.cards[input.cardId], state: 'submitted' } });
  }
  return Promise.reject(new Error('unexpected action ' + input.action));
}
// 串行队列：忠实 MetadataTransactionManager 按 agentId 串行（并发提交首写获胜）。
let rpcQueue = Promise.resolve();
function hostChoicesRpc(input) {
  const delay = input.action === 'submit' && submitDelayMs > 0 ? submitDelayMs : 0;
  if (delay > 0) submitDelayMs = 0;
  const run = rpcQueue.catch(() => {}).then(async () => {
    if (delay > 0) await new Promise(r => setTimeout(r, delay));
    return doChoicesRpc(input);
  });
  rpcQueue = run.catch(() => {});
  return run;
}
export function useRpc(contract) {
  useContext(HostContext);
  return async input => {
    if (contract.name === 'session-workbench.choices.control') return hostChoicesRpc(input);
    if (contract.name === QA_RPC_NAME) return hostQaRpc(input);
    if (contract.name === 'session-workbench.qa.control') return hostQaV3Rpc(input);
    if (contract.name === 'session-workbench.qa.image.read') return hostQaV3ImageRpc(input);
    throw new Error('unexpected rpc ' + contract.name);
  };
}
controls.callChoicesRpc = input => hostChoicesRpc(input);
controls.callQaRpc = input => hostQaRpc(input);

// R122/R127：忠实问答控制 RPC（metadata 事务 + 失败注入），与真实 server/qa/service 同语义：
// mark_read/remove 复用同一移除逻辑（删 items/order、保留 seq、返回原 item 与剩余计数）；
// mark_all_read 清空全部回答（含旧版 read:true 残留）并保留 seq，空 items 幂等零写；mark_unread 仅作旧端兼容。
function doQaRpc(input) {
  controls.qaCalls.push(input);
  if (qaFailure) { const message = qaFailure; qaFailure = null; return Promise.reject(new Error(message)); }
  const agentId = input.agentId;
  const doc = controls.qaDoc(agentId);
  const countOf = items => ({
    unreadCount: Object.values(items).filter(item => item && item.read !== true).length,
    totalCount: Object.keys(items).length,
  });
  if (!doc) {
    if (input.action === 'mark_all_read') return Promise.resolve({ ok: true, unreadCount: 0, totalCount: 0, markedVersions: {} });
    return Promise.reject(new Error(`回答 ${input.answerId ?? ''} 不存在`));
  }
  const now = Date.now();
  if (input.action === 'mark_all_read') {
    if (Object.keys(doc.items ?? {}).length === 0) return Promise.resolve({ ok: true, unreadCount: 0, totalCount: 0, markedVersions: {} });
    // R134 r2 / D2：回执带本次实际清空条目的权威版本表（含旧版 read:true 残留）。
    const markedVersions = Object.fromEntries(Object.entries(doc.items ?? {}).map(([id, item]) => [id, { createdAt: item.createdAt, updatedAt: item.updatedAt, read: item.read === true }]));
    // 清空 items/order 但保留 doc.seq；旧版 read:true 残留也一并清空。
    commitQaMetadata(agentId, { [QA_METADATA_KEY]: { ...doc, items: {}, order: [] } });
    return Promise.resolve({ ok: true, unreadCount: 0, totalCount: 0, markedVersions });
  }
  const answerId = input.answerId;
  const current = doc.items[answerId];
  if (!current) return Promise.reject(new Error(`回答 ${answerId} 不存在`));
  if (input.action === 'mark_read' || input.action === 'remove') {
    const items = { ...doc.items };
    delete items[answerId];
    const order = (doc.order ?? Object.keys(doc.items)).filter(id => id !== answerId);
    commitQaMetadata(agentId, { [QA_METADATA_KEY]: { ...doc, items, order } });
    return Promise.resolve({
      ok: true, ...countOf(items), item: current,
      markedUpdatedAt: current.updatedAt,
      markedVersions: { [answerId]: { createdAt: current.createdAt, updatedAt: current.updatedAt, read: current.read === true } },
    });
  }
  if (input.action === 'mark_unread') {
    if (current.read !== true) return Promise.resolve({ ok: true, ...countOf(doc.items) });
    const items = { ...doc.items, [answerId]: { ...current, read: false, readAt: null } };
    commitQaMetadata(agentId, { [QA_METADATA_KEY]: { ...doc, items } });
    return Promise.resolve({ ok: true, ...countOf(items), item: items[answerId] });
  }
  return Promise.reject(new Error('unexpected qa action ' + input.action));
}
function hostQaRpc(input) {
  const delay = qaDelayMs > 0 ? qaDelayMs : 0;
  if (delay > 0) qaDelayMs = 0;
  const run = rpcQueue.catch(() => {}).then(async () => {
    if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
    return doQaRpc(input);
  });
  rpcQueue = run.catch(() => {});
  return run;
}

// ---- R145 问答 v3 忠实宿主替身（权威 QA 索引 + 两阶段提交；DOM 黑盒测试用真实客户端 RPC） ----
const QA_V3_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAADAAAAAgCAIAAADbtmxLAAAAN0lEQVR4nO3OMQ0AMAgAMIQhEQ0zuJsfE4SrSQU0+uWKrL8ihISEhISEhISEhISEhISEhIQuQwP3oYaXFsPfGwAAAABJRU5ErkJggg==';
const QA_OUTBOX_METADATA_KEY = 'session-workbench-qa-outbox';
function readQaProjection(meta, agentId = 'a1') {
  if (!meta?.[QA_TOPICS_METADATA_KEY]) return null;
  return parseQaStoredProjection(meta[QA_TOPICS_METADATA_KEY], meta[QA_STATE_METADATA_KEY], agentId, meta[QA_OUTBOX_METADATA_KEY]);
}
function readQaWorking(meta, agentId = 'a1') { return readQaProjection(meta, agentId)?.qa ?? null; }
function readQaOutbox(meta, agentId = 'a1') { return readQaProjection(meta, agentId)?.state.outbox ?? null; }
function qaPersistPatch(agentId, working, outbox) {
  return {
    [QA_TOPICS_METADATA_KEY]: serializeQaPublicDoc(working),
    [QA_STATE_METADATA_KEY]: projectQaStateDoc(agentId, working, outbox ?? null, Math.max(working.updatedAt ?? 0, outbox?.updatedAt ?? 0)),
    [QA_OUTBOX_METADATA_KEY]: null,
  };
}
let qaV3SendDelayMs = 0;
let qaV3FailDeliveries = 0;
const qaV3DeliveryTimers = new Set();
controls.setQaV3SendDelay = ms => { qaV3SendDelayMs = Math.max(0, Number(ms) || 0); };
controls.setQaV3FailDeliveries = count => { qaV3FailDeliveries = Math.max(0, Math.floor(Number(count) || 0)); };
const activeQaTopics = (doc, now) => Object.values(doc?.topics ?? {})
  .filter(t => (t.awaiting && t.awaiting.expiresAt > now) || t.unreadAssistant)
  .sort((a, b) => Number(Boolean(b.awaiting && b.awaiting.expiresAt > now)) - Number(Boolean(a.awaiting && a.awaiting.expiresAt > now)) || b.updatedAt - a.updatedAt || b.seq - a.seq);
controls.resetQaV3 = () => {
  controls.qaV3Calls.length = 0;
  controls.qaV3Rounds.clear();
  controls.qaV3Failures.clear();
  controls.qaV3Submissions.length = 0;
  controls.qaV3BatchSends.length = 0;
  controls.qaV3QueuedBatches.length = 0;
  qaV3SendDelayMs = 0;
  qaV3FailDeliveries = 0;
  for (const timer of qaV3DeliveryTimers) clearTimeout(timer);
  qaV3DeliveryTimers.clear();
  controls.qaImageCalls.length = 0;
  controls.qaV3ImageError = null;
  controls.qaV3PageSize = 999;
  controls.qaV3FollowSends.length = 0;
  controls.qaV3Outbound.clear();
  controls.qaV3DropResponses.clear();
  controls.qaV3HeldMetadata = null;
  controls.qaV3ReplyDelays.clear();
  controls.qaV3DelayedDeliveries.length = 0;
};
controls.failNextQaV3 = (action, message) => { controls.qaV3Failures.set(action, message); };
controls.dropNextQaV3Response = action => { controls.qaV3DropResponses.set(action, (controls.qaV3DropResponses.get(action) ?? 0) + 1); };
// R161 竞态/到达顺序控制：服务端先落盘但 metadata 广播延后，或广播先到但 RPC 回执延后。
// R2：hold 期间服务端权威账本继续前进（authoritative），只把推送给客户端的 metadata 广播排队延迟到 release。
controls.holdNextQaV3Metadata = () => { controls.qaV3HeldMetadata = { queued: [], authoritative: new Map() }; };
controls.releaseHeldQaV3Metadata = () => {
  const held = controls.qaV3HeldMetadata;
  controls.qaV3HeldMetadata = null;
  if (!held) return;
  for (const { agentId, patch } of held.queued) controls.setAgentMetadata(agentId, patch);
};
controls.delayNextQaV3Reply = (action, ms) => { controls.qaV3ReplyDelays.set(action, Math.max(0, Number(ms) || 0)); };
controls.seedQaV3 = (agentId, spec = {}) => {
  const now = spec.now ?? Date.now();
  const topics = {};
  for (const topic of spec.topics ?? []) topics[topic.topicId] = structuredClone(topic);
  const maxSeq = Math.max(0, ...Object.values(topics).map(t => t.seq ?? 0));
  const doc = {
    version: 1, agentId, revision: spec.revision ?? 1, nextSeq: spec.nextSeq ?? maxSeq, archivedAt: spec.archivedAt ?? null,
    ...(spec.readUpToSeq !== undefined ? { readUpToSeq: spec.readUpToSeq } : {}),
    updatedAt: spec.updatedAt ?? now + 10, topics,
    review: { alertRevision: spec.alertRevision ?? 1, pendingCount: 0, unreadCount: 0, actionableCount: 0, earliestExpiresAt: null, items: [] },
  };
  doc.review = deriveReview(doc, doc.updatedAt, doc.review.alertRevision);
  const patch = qaPersistPatch(agentId, doc, spec.outbox ?? null);
  if (spec.choices) patch[CHOICES_METADATA_KEY] = structuredClone(spec.choices);
  if (spec.clearChoices) delete readMeta(agentId)[CHOICES_METADATA_KEY];
  controls.setAgentMetadata(agentId, patch);
  for (const [topicId, rounds] of Object.entries(spec.rounds ?? {})) {
    controls.qaV3Rounds.set(`${agentId}:${topicId}`, structuredClone(rounds).map((round, index) => ({
      ...round, roundSeq: typeof round.roundSeq === 'number' ? round.roundSeq : index + 1,
    })));
  }
  return doc;
};
/**
 * R166/R167 真实 Edge 回归：写入由真实生产 server/qa/v3 引擎生成的完整 metadata 与归档 rounds 快照，
 * 客户端仍然只走真实生产胶囊/列表/专注页组件与 get_topic/mark_read/follow_up RPC 替身。
 */
controls.seedQaV3Raw = (agentId, metadata, rounds = {}) => {
  localStorage.removeItem(metaKey(agentId));
  const raw = structuredClone(metadata);
  const projection = readQaProjection(raw, agentId);
  if (projection) Object.assign(raw, qaPersistPatch(agentId, projection.qa, projection.state.outbox));
  controls.setAgentMetadata(agentId, raw);
  for (const [topicId, list] of Object.entries(rounds)) {
    controls.qaV3Rounds.set(`${agentId}:${topicId}`, structuredClone(list).map((round, index) => ({
      ...round, roundSeq: typeof round.roundSeq === 'number' ? round.roundSeq : index + 1,
    })));
  }
  return readQaWorking(readMeta(agentId), agentId);
};
controls.qaV3Doc = agentId => readQaWorking(readMeta(agentId), agentId);
// R161：模拟服务端状态刷新（另一客户端完成/到期归一化等）——权威账本就地更新后广播新鲜快照。
controls.refreshQaV3Externally = (agentId, topicId, patch = {}) => {
  const now = Date.now();
  const stored = readMeta(agentId);
  const doc = structuredClone(readQaWorking(stored, agentId));
  if (!doc?.topics?.[topicId]) return false;
  const prev = doc.topics[topicId];
  const next = { ...prev, ...patch, updatedAt: Math.max(now + 1, doc.updatedAt + 1, prev.updatedAt + 1), revision: prev.revision + 1 };
  if (!next.awaiting && !next.unreadAssistant && next.settledAt == null) next.settledAt = now;
  doc.topics[topicId] = next;
  doc.revision += 1;
  doc.updatedAt = Math.max(now + 2, doc.updatedAt + 1);
  doc.review = deriveReview(doc, now, doc.review?.alertRevision ?? 1);
  // 服务端 follow_up/归一化清空 awaiting 时同事务把未被提交的待选卡标为 answered_in_chat（resolved），
  // 避免陈旧 choices 卡被客户端误当成尚未接管的 legacy 活跃条目。
  let choices = stored[CHOICES_METADATA_KEY] ? structuredClone(stored[CHOICES_METADATA_KEY]) : null;
  let choicesChanged = false;
  if (choices && prev.awaiting && !next.awaiting) {
    for (const cardId of prev.awaiting.cardIds) {
      const card = choices.cards?.[cardId];
      if (card && !card.submission && card.resolved == null) {
        choices.cards[cardId] = { ...card, resolved: { at: now, reason: 'answered_in_chat' } };
        choicesChanged = true;
      }
    }
    if (choicesChanged) choices.updatedAt = Math.max(now, choices.updatedAt ?? now);
  }
  controls.setAgentMetadata(agentId, { ...qaPersistPatch(agentId, doc, readQaOutbox(stored, agentId)), ...(choicesChanged ? { [CHOICES_METADATA_KEY]: choices } : {}) });
  return true;
};
function readServerMeta(agentId) {
  const held = controls.qaV3HeldMetadata;
  if (held && held.authoritative?.has(agentId)) return structuredClone(held.authoritative.get(agentId));
  return readMeta(agentId);
}
function commitQaV3Metadata(agentId, patch) {
  const held = controls.qaV3HeldMetadata;
  if (held) {
    const current = readServerMeta(agentId);
    const next = { ...structuredClone(current), ...structuredClone(patch) };
    held.authoritative.set(agentId, next);
    held.queued.push({ agentId, patch: structuredClone(patch) });
    return;
  }
  controls.setAgentMetadata(agentId, patch);
}
// R174 r2 fixture mirror of the atomic submit_batch contract (real production code lives in shared/choices.ts +
// server/choices/service.ts + server/qa/v3.ts). Kept local so this host double never depends on server modules.
function batchHash(input) {
  let h1 = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) { h1 ^= input.charCodeAt(i); h1 = Math.imul(h1, 0x01000193) >>> 0; }
  let h2 = 0x9e3779b9;
  for (let i = input.length - 1; i >= 0; i -= 1) { h2 ^= input.charCodeAt(i); h2 = Math.imul(h2, 0x85ebca6b) >>> 0; }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}
function qaBatchMessageId(agentId, cards, text) {
  if (cards.length === 1 && !(typeof text === 'string' && text.trim().length > 0)) return choiceSubmitMessageId(agentId, cards[0].cardId);
  const ids = cards.map(c => c.cardId).sort().join('+');
  return `session-workbench:choices:batch:${batchHash(`${agentId}\u0000${ids}\u0000${cards.length === 0 ? text : ''}`)}`;
}
function choiceBlockLines(card, sub) {
  const note = typeof sub.note === 'string' ? sub.note.trim() : '';
  const payload = {
    cardId: card.cardId, action: sub.action, selectedIds: sub.selectedIds,
    ...(note.length > 0 ? { note } : {}), submittedAt: new Date(sub.submittedAt).toISOString(), messageId: sub.messageId,
  };
  return ['<session-workbench-choices submitted>', JSON.stringify(payload), '</session-workbench-choices>'];
}
function qaBatchText(agentId, pairs, text) {
  const hasText = typeof text === 'string' && text.trim().length > 0;
  if (pairs.length === 0) return hasText ? text : '';
  if (pairs.length === 1 && !hasText) return buildChoiceSubmitMessage(pairs[0].card, pairs[0].sub);
  const blocks = pairs.map(({ card, sub }) => choiceBlockLines(card, sub).join('\n'));
  return blocks.join('\n') + (hasText ? '\n' + text : '');
}
function deliverQaV3QueuedBatch(agentId, messageId, text, cardIds, sentAt) {
  const meta = readMeta(agentId);
  const workingQa = readQaWorking(meta, agentId);
  const outbox = readQaOutbox(meta, agentId);
  const job = outbox?.jobs?.find(j => j.messageId === messageId && j.status === 'queued');
  if (!job || job.status !== 'queued') return;
  job.status = 'sent';
  job.sentAt = sentAt;
  const patch = qaPersistPatch(agentId, workingQa, outbox);
  const choices = meta[CHOICES_METADATA_KEY] ? structuredClone(meta[CHOICES_METADATA_KEY]) : null;
  if (choices && cardIds.length > 0) {
    for (const cardId of cardIds) {
      const card = choices.cards?.[cardId];
      if (card?.submission && card.submission.messageId === messageId && card.submission.delivery === 'queued') {
        choices.cards[cardId] = { ...card, submission: { ...card.submission, delivery: 'sent', sendFailed: false } };
      }
    }
    choices.updatedAt = Math.max(sentAt, choices.updatedAt ?? sentAt);
    patch[CHOICES_METADATA_KEY] = choices;
  }
  controls.setAgentMetadata(agentId, patch);
  controls.qaV3BatchSends.push({ agentId, messageId, text, cards: [...cardIds], supersedeCardIds: [...(job.supersededCardIds ?? [])], consumeUnreadUpToSeq: job.consumeUnreadUpToSeq ?? null, at: sentAt });
}
// R184 fixture mirror of terminal background rollback (cards -> send_failed, QA awaiting/unread/watermark/read cursor
// restored, job failed while retaining its raw retry recovery snapshot). Browser tests use it to verify client rehydration.
function failQaV3QueuedBatch(agentId, messageId, failedAt) {
  const meta = readMeta(agentId);
  const workingQa = readQaWorking(meta, agentId);
  const outbox = readQaOutbox(meta, agentId);
  const job = outbox?.jobs?.find(j => j.messageId === messageId && j.status === 'queued');
  if (!job || job.status !== 'queued') return;
  job.status = 'failed';
  job.failedAt = failedAt;
  job.failureReason = '后台投递确定性拒绝，已回翻待重试';
  const patch = {};
  const choices = meta[CHOICES_METADATA_KEY] ? structuredClone(meta[CHOICES_METADATA_KEY]) : null;
  if (choices) {
    let choicesChanged = false;
    if (job.cardIds.length > 0) {
      for (const cardId of job.cardIds) {
        const card = choices.cards?.[cardId];
        if (card?.submission && card.submission.messageId === messageId && card.submission.delivery === 'queued') {
          choices.cards[cardId] = { ...card, submission: { ...card.submission, delivery: 'failed', sendFailed: true } };
          choicesChanged = true;
        }
      }
    }
    // S-02：真实服务端对纯文字/纯图（job.cardIds 为空）同样回翻其实际收口的 superseded 卡；不得包在 cardIds>0 分支内。
    for (const cardId of job.supersededCardIds ?? []) {
      const card = choices.cards?.[cardId];
      if (card && !card.submission && card.resolved && (card.resolved.reason === 'superseded' || card.resolved.reason === 'answered_in_chat')) {
        choices.cards[cardId] = { ...card, resolved: null };
        choicesChanged = true;
      }
    }
    if (choicesChanged) {
      choices.updatedAt = Math.max(failedAt, (choices.updatedAt ?? failedAt) + 1);
      patch[CHOICES_METADATA_KEY] = choices;
    }
  }
  const qaDoc = workingQa;
  if (qaDoc && qaDoc.archivedAt === null) {
    let anyChanged = false;
    let maxUpdated = qaDoc.updatedAt ?? failedAt;
    for (const effect of job.topicEffects ?? []) {
      const original = qaDoc.topics?.[effect.topicId];
      if (!original) continue;
      const next = { ...original };
      let changed = false;
      const currentWatermark = typeof original.consumedUpToRoundSeq === 'number' ? original.consumedUpToRoundSeq : 0;
      const updated = Math.max(failedAt, (qaDoc.updatedAt ?? failedAt) + 1, (original.updatedAt ?? failedAt) + 1);
      if ((effect.submittedCardIds ?? []).length > 0 || (effect.supersededCardIds ?? []).length > 0) {
        const restored = [];
        let maxExpires = 0;
        const consider = id => {
          if (restored.includes(id)) return;
          const card = choices?.cards?.[id];
          if (!card) return;
          const state = !card.submission ? 'awaiting' : (card.submission.delivery === 'failed' && card.submission.sendFailed === true ? 'send_failed' : card.submission.delivery === 'queued' ? 'sending' : 'submitted');
          if (state !== 'awaiting' && state !== 'send_failed') return;
          restored.push(id);
          if (card.expiresAt > maxExpires) maxExpires = card.expiresAt;
        };
        for (const id of effect.previousAwaitingCardIds ?? []) consider(id);
        for (const id of original.awaiting?.cardIds ?? []) consider(id);
        const bindingOrder = new Map((original.cardBindings ?? []).map((binding, index) => [binding.cardId, index]));
        restored.sort((a, b) => (bindingOrder.get(a) ?? Number.MAX_SAFE_INTEGER) - (bindingOrder.get(b) ?? Number.MAX_SAFE_INTEGER));
        if (restored.length > 0) {
          let capped = currentWatermark;
          let known = true;
          for (const id of restored) {
            const binding = (original.cardBindings ?? []).find(candidate => candidate.cardId === id);
            if (typeof binding?.roundSeq !== 'number') { known = false; break; }
            capped = Math.min(capped, Math.max(0, binding.roundSeq - 1));
          }
          if (!known) capped = Math.min(capped, effect.previousWatermark ?? 0);
          if (capped > 0) next.consumedUpToRoundSeq = capped;
          else delete next.consumedUpToRoundSeq;
          next.awaiting = { cardIds: restored, expiresAt: Math.max(maxExpires, updated + 1, failedAt + 1) };
          next.unreadAssistant = next.unreadAssistant || effect.previousUnreadAssistant === true;
          next.settledAt = null;
          changed = true;
        }
      } else {
        if (currentWatermark === effect.appliedWatermark && effect.previousUnreadAssistant && !next.unreadAssistant) {
          next.unreadAssistant = true;
          next.settledAt = null;
          changed = true;
        }
        if (currentWatermark === effect.appliedWatermark && effect.previousWatermark !== effect.appliedWatermark) {
          if ((effect.previousWatermark ?? 0) > 0) next.consumedUpToRoundSeq = effect.previousWatermark;
          else delete next.consumedUpToRoundSeq;
          changed = true;
        }
      }
      if (!changed) continue;
      next.revision = original.revision + 1;
      next.updatedAt = updated;
      qaDoc.topics[effect.topicId] = next;
      maxUpdated = Math.max(maxUpdated, updated);
      anyChanged = true;
    }
    if (job.previousReadUpToSeq !== undefined && job.appliedReadUpToSeq !== undefined && (qaDoc.readUpToSeq ?? 0) === job.appliedReadUpToSeq) {
      qaDoc.readUpToSeq = job.previousReadUpToSeq;
      anyChanged = true;
    }
    if (anyChanged) {
      qaDoc.revision = (qaDoc.revision ?? 0) + 1;
      qaDoc.updatedAt = Math.max(maxUpdated, (qaDoc.updatedAt ?? failedAt) + 1, failedAt);
      qaDoc.review = deriveReview(qaDoc, qaDoc.updatedAt, qaDoc.review?.alertRevision ?? 1);
    }
  }
  Object.assign(patch, qaPersistPatch(agentId, workingQa, outbox));
  controls.setAgentMetadata(agentId, patch);
}
function doQaV3Rpc(input) {
  const action = input.action;
  const fail = controls.qaV3Failures.get(action);
  if (fail) { controls.qaV3Failures.delete(action); return Promise.reject(new Error(fail)); }
  const agentId = input.agentId;
  const now = Date.now();
  const serverMeta = readServerMeta(agentId);
  const storedQaChoices = serverMeta[CHOICES_METADATA_KEY];
  const workingQa = readQaWorking(serverMeta, agentId);
  const existingOutbox = readQaOutbox(serverMeta, agentId);
  const qaDoc = workingQa ? structuredClone(workingQa) : null;
  if (action === 'get_topic') {
    if (!qaDoc || !qaDoc.topics?.[input.topicId]) return Promise.resolve({ ok: false, error: 'NOT_FOUND' });
    const all = controls.qaV3Rounds.get(`${agentId}:${input.topicId}`) ?? [];
    const start = input.cursor !== undefined ? Number(input.cursor) || 0 : 0;
    const size = Math.max(1, controls.qaV3PageSize ?? 999);
    const rounds = all.slice(start, start + size);
    const end = start + rounds.length;
    return Promise.resolve({ ok: true, action, topicMeta: qaDoc.topics[input.topicId], rounds, nextCursor: end < all.length ? String(end) : null, source: 'archive', contextComplete: true });
  }
  if (!qaDoc) return Promise.resolve({ ok: false, error: 'NOT_FOUND' });
  if (action === 'submit_batch') {
    const items = Array.isArray(input.cards) ? input.cards : [];
    const hasText = typeof input.text === 'string' && input.text.trim().length > 0;
    const supersedeRequested = Array.isArray(input.supersedeCardIds) ? [...new Set(input.supersedeCardIds)] : [];
    if (items.length === 0 && !hasText && supersedeRequested.length === 0) return Promise.resolve({ ok: false, code: 'INVALID_INPUT', error: 'empty batch' });
    if (items.length > 20) return Promise.resolve({ ok: false, code: 'INVALID_INPUT', error: 'too many cards' });
    if (new Set(items.map(c => c.cardId)).size !== items.length) return Promise.resolve({ ok: false, code: 'INVALID_INPUT', error: 'duplicate cardId' });
    if (qaDoc.archivedAt !== null) return Promise.resolve({ ok: false, code: 'ARCHIVED', error: 'archived' });
    const choices = storedQaChoices ? structuredClone(storedQaChoices) : null;
    const pairs = [];
    for (const item of items) {
      const card = choices?.cards?.[item.cardId];
      if (!card) return Promise.resolve({ ok: false, code: 'NOT_FOUND', error: 'CARD_NOT_FOUND' });
      if (card.submission) {
        if (card.submission.delivery !== 'failed' && !(card.submission.delivery === undefined && card.submission.sendFailed)) {
          return Promise.resolve({ ok: false, code: 'INVALID_ARGUMENT', error: 'CARD_ALREADY_SUBMITTED' });
        }
        pairs.push({ card, sub: { ...card.submission, delivery: 'queued', sendFailed: false } });
        continue;
      }
      if (card.resolved) return Promise.resolve({ ok: false, code: 'INVALID_ARGUMENT', error: 'CARD_RESOLVED' });
      if (!(card.expiresAt > now)) return Promise.resolve({ ok: false, code: 'INVALID_ARGUMENT', error: 'CARD_EXPIRED' });
      const owner = Object.values(qaDoc.topics ?? {}).find(t => t.awaiting && t.awaiting.expiresAt > now && (t.awaiting.cardIds ?? []).includes(item.cardId));
      if (!owner) return Promise.resolve({ ok: false, code: 'NOT_FOUND', error: 'CARD_NOT_PENDING' });
      const choiceAction = (card.actions ?? []).find(a => a.id === item.actionId);
      if (!choiceAction) return Promise.resolve({ ok: false, code: 'INVALID_ARGUMENT', error: 'ACTION_NOT_FOUND' });
      const submits = actionSubmitsSelections(choiceAction);
      const mode = card.mode ?? 'multi';
      const note = typeof item.note === 'string' ? item.note.trim() : '';
      const rawSelected = Array.isArray(item.selectedIds) ? item.selectedIds : [];
      const ids = new Set((card.items ?? []).map(i => i.id));
      if (rawSelected.some(id => !ids.has(id))) return Promise.resolve({ ok: false, code: 'INVALID_ARGUMENT', error: 'ITEM_NOT_FOUND' });
      if (mode === 'single' && rawSelected.length > 1) return Promise.resolve({ ok: false, code: 'INVALID_ARGUMENT', error: 'SINGLE_TOO_MANY' });
      // R242：与真实服务端一致——allowNote!==false 且 note 非空时零勾选可直接提交；禁用备注时不允许硬传绕过。
      const noteAllowed = card.allowNote !== false;
      if (mode === 'text') {
        if (submits && (card.noteRequired ?? true) && !note) return Promise.resolve({ ok: false, code: 'INVALID_ARGUMENT', error: 'EMPTY_ANSWER' });
      } else if (submits && rawSelected.length === 0 && !(noteAllowed && note.length > 0)) return Promise.resolve({ ok: false, code: 'INVALID_ARGUMENT', error: 'EMPTY_SELECTION' });
      const selectedIds = mode === 'text' || !submits ? [] : [...rawSelected];
      pairs.push({ card, pendingSub: { action: item.actionId, selectedIds, ...(note ? { note } : {}) } });
    }
    const messageId = qaBatchMessageId(agentId, items, input.text);
    const finalized = pairs.map(({ card, sub, pendingSub }) => {
      const base = sub ?? pendingSub;
      const value = {
        action: base.action, selectedIds: [...(base.selectedIds ?? [])],
        ...(typeof base.note === 'string' && base.note.length > 0 ? { note: base.note } : {}),
        messageId: typeof base.messageId === 'string' ? base.messageId : messageId,
        submittedAt: typeof base.submittedAt === 'number' ? base.submittedAt : now,
        delivery: 'queued', sendFailed: false,
      };
      return { card, sub: value };
    });
    const text = qaBatchText(agentId, finalized, input.text);
    // v0.8.12 Rule A mirror: untouched cards in supersedeCardIds are resolved in the SAME atomic submit_batch
    // (never fake submission/selectedIds); v3-bound -> superseded, uncovered legacy -> answered_in_chat.
    const resolvedSupersedeIds = [];
    if (choices) {
      const boundIds = new Set();
      for (const t of Object.values(qaDoc.topics ?? {})) for (const id of t.awaiting?.cardIds ?? []) boundIds.add(id);
      for (const id of supersedeRequested) {
        const card = choices.cards?.[id];
        if (!card || card.submission || card.resolved || !(card.expiresAt > now)) continue;
        choices.cards[id] = { ...card, resolved: { at: now, reason: boundIds.has(id) ? 'superseded' : 'answered_in_chat' } };
        resolvedSupersedeIds.push(id);
      }
      if (resolvedSupersedeIds.length > 0) choices.updatedAt = Math.max(now, choices.updatedAt ?? now);
    }
    const supersedeSet = new Set(resolvedSupersedeIds);
    const submittedIds = new Set(items.map(i => i.cardId));
    const handledIds = new Set([...items.map(i => i.cardId), ...resolvedSupersedeIds]);
    const cursor = typeof input.consumeUnreadUpToSeq === 'number' && Number.isFinite(input.consumeUnreadUpToSeq) ? Math.max(0, Math.floor(input.consumeUnreadUpToSeq)) : undefined;
    const submittedTopics = new Set();
    const submittedByTopic = new Map();
    for (const t of Object.values(qaDoc.topics ?? {})) {
      if (t.awaiting && (t.awaiting.cardIds ?? []).some(id => handledIds.has(id))) {
        submittedTopics.add(t.topicId);
        submittedByTopic.set(t.topicId, (t.awaiting.cardIds ?? []).filter(id => submittedIds.has(id)));
      }
    }
    const effects = [];
    let maxAffectedRevision = qaDoc.revision ?? 0;
    for (const t of Object.values(qaDoc.topics ?? {})) {
      const wasSubmitted = submittedTopics.has(t.topicId);
      // S-02：先冻结原始 awaiting 快照，再计算 remaining/effects；绝不在已清空的 t.awaiting 上回头找 superseded。
      const previousAwaitingCardIds = [...(t.awaiting?.cardIds ?? [])];
      const originalTopic = structuredClone(t);
      const remaining = wasSubmitted ? previousAwaitingCardIds.filter(id => !handledIds.has(id)) : [];
      const entrySeq = typeof t.entrySeq === 'number' ? t.entrySeq : t.seq;
      const pureConsumed = cursor !== undefined && entrySeq <= cursor && t.awaiting === null && t.unreadAssistant === true;
      if (!wasSubmitted && !pureConsumed) continue;
      const previousWatermark = typeof t.consumedUpToRoundSeq === 'number' ? t.consumedUpToRoundSeq : 0;
      const previousUnreadAssistant = t.unreadAssistant === true;
      const previousSettledAt = typeof t.settledAt === 'number' ? t.settledAt : null;
      const roundCount = Math.max(1, typeof t.turnCount === 'number' ? t.turnCount : 1);
      let appliedWatermark = previousWatermark;
      if (wasSubmitted) {
        let expiresAt = 0;
        for (const id of remaining) { const c = choices?.cards?.[id]; if (c && c.expiresAt > expiresAt) expiresAt = c.expiresAt; }
        const updated = Math.max(now + 1, qaDoc.updatedAt + 1, t.updatedAt + 1);
        t.awaiting = remaining.length > 0 ? { cardIds: remaining, expiresAt: Math.max(expiresAt, updated + 1) } : null;
        t.unreadAssistant = false;
        t.settledAt = remaining.length > 0 ? null : now;
        t.revision += 1; t.updatedAt = updated;
        maxAffectedRevision = Math.max(maxAffectedRevision, t.revision);
        // S-02：直接复用真实服务端同一纯函数。submittedCardIds 只含真正提交的卡；纯 supersede 时为空 → 原样返回 previous，
        // 同回合仍有 pending 兄弟卡时按真实绑定 roundSeq 正确封顶，绝不因前面改写了 t.awaiting 而误推进水位。
        appliedWatermark = advanceQaConsumedWatermarkForExplicitCards(originalTopic, submittedByTopic.get(t.topicId) ?? [], remaining);
      } else {
        const updated = Math.max(now + 1, qaDoc.updatedAt + 1, t.updatedAt + 1);
        t.unreadAssistant = false;
        if (t.settledAt === null) t.settledAt = now;
        t.revision += 1; t.updatedAt = updated;
        maxAffectedRevision = Math.max(maxAffectedRevision, t.revision);
        appliedWatermark = Math.max(previousWatermark, roundCount);
      }
      if (appliedWatermark > 0) t.consumedUpToRoundSeq = appliedWatermark;
      effects.push({
        topicId: t.topicId, previousWatermark, appliedWatermark, previousUnreadAssistant, previousSettledAt,
        previousAwaitingCardIds, submittedCardIds: submittedByTopic.get(t.topicId) ?? [],
        ...(previousAwaitingCardIds.some(id => !submittedIds.has(id) && supersedeSet.has(id))
          ? { supersededCardIds: previousAwaitingCardIds.filter(id => !submittedIds.has(id) && supersedeSet.has(id)) }
          : {}),
      });
    }
    const watermarkSnapshot = effects.map(e => ({ topicId: e.topicId, previous: e.previousWatermark, applied: e.appliedWatermark }));
    for (const { sub } of finalized) {
      sub.queuedPayloadText = text;
      sub.queuedWatermarkSnapshot = structuredClone(watermarkSnapshot);
    }
    if (choices) {
      for (const { card, sub } of finalized) {
        choices.cards[card.cardId] = { ...card, submission: { ...sub, messageId: sub.messageId } };
      }
      choices.updatedAt = Math.max(now, choices.updatedAt ?? now);
    }
    const previousOutbox = existingOutbox?.jobs ? structuredClone(existingOutbox) : null;
    const nextOutboxSeq = (previousOutbox?.nextSeq ?? 0) + 1;
    const previousReadUpToSeq = typeof qaDoc.readUpToSeq === 'number' ? qaDoc.readUpToSeq : 0;
    const job = {
      jobId: `qj-${nextOutboxSeq}`, order: nextOutboxSeq, kind: finalized.length > 0 ? 'cards' : 'text',
      messageId, queuedPayloadText: text, createdAt: now, submittedAt: finalized[0]?.sub.submittedAt ?? now,
      status: 'queued', attempts: 0, cardIds: items.map(i => i.cardId),
      ...(resolvedSupersedeIds.length > 0 ? { supersededCardIds: resolvedSupersedeIds } : {}),
      ...(cursor !== undefined ? { consumeUnreadUpToSeq: cursor } : {}),
      ...(input.recovery ? { recovery: structuredClone(input.recovery) } : {}),
      previousReadUpToSeq,
      topicEffects: structuredClone(effects),
    };
    const outbox = {
      version: 1, agentId, nextSeq: nextOutboxSeq, updatedAt: Math.max(now, previousOutbox?.updatedAt ?? now),
      jobs: [...(previousOutbox?.jobs ?? []), job],
    };
    // S-02：与真实 applyBatchQaState 一致，用共享 nextQaReadUpToSeqPrefix 计算连续已处理前缀的精确游标。
    qaDoc.readUpToSeq = nextQaReadUpToSeqPrefix({ topics: qaDoc.topics, readUpToSeq: typeof qaDoc.readUpToSeq === 'number' ? qaDoc.readUpToSeq : 0 });
    job.appliedReadUpToSeq = qaDoc.readUpToSeq;
    qaDoc.revision += 1; qaDoc.updatedAt = Math.max(now + 2, qaDoc.updatedAt + 1);
    qaDoc.review = deriveReview(qaDoc, now, qaDoc.review?.alertRevision ?? 1);
    commitQaV3Metadata(agentId, {
      ...qaPersistPatch(agentId, qaDoc, outbox), ...(choices ? { [CHOICES_METADATA_KEY]: choices } : {}),
    });
    controls.qaV3QueuedBatches.push({
      agentId, messageId, text, cards: items.map(i => i.cardId),
      supersedeCardIds: [...resolvedSupersedeIds],
      consumeUnreadUpToSeq: input.consumeUnreadUpToSeq ?? null, jobId: job.jobId,
    });
    const delayMs = qaV3SendDelayMs;
    const timer = setTimeout(() => {
      qaV3DeliveryTimers.delete(timer);
      if (qaV3FailDeliveries > 0) {
        qaV3FailDeliveries -= 1;
        failQaV3QueuedBatch(agentId, messageId, Date.now());
      } else {
        deliverQaV3QueuedBatch(agentId, messageId, text, items.map(i => i.cardId), Date.now());
      }
    }, Math.max(0, delayMs));
    qaV3DeliveryTimers.add(timer);
    const next = activeQaTopics(qaDoc, now)[0] ?? null;
    return Promise.resolve({ ok: true, action, delivery: 'queued', messageId, remainingActionable: qaDoc.review.actionableCount, nextTopicId: next?.topicId ?? null, topicRevision: Math.max(1, maxAffectedRevision), resolvedSupersededCardIds: [...resolvedSupersedeIds] });
  }
  const topic = qaDoc.topics?.[input.topicId];
  if (!topic) return Promise.resolve({ ok: false, error: 'NOT_FOUND' });
  if (input.expectedRevision !== undefined && input.expectedRevision !== topic.revision) return Promise.resolve({ ok: false, error: 'STALE_REVISION' });
  if (action === 'mark_read') {
    if (topic.awaiting && topic.awaiting.expiresAt > now) return Promise.resolve({ ok: false, error: 'PENDING_CHOICE' });
    topic.unreadAssistant = false; topic.settledAt = now; topic.updatedAt = now + 1; topic.revision += 1;
    qaDoc.readUpToSeq = Math.max(qaDoc.readUpToSeq ?? 0, typeof topic.entrySeq === 'number' ? topic.entrySeq : topic.seq);
    qaDoc.revision += 1; qaDoc.updatedAt = Math.max(now + 2, qaDoc.updatedAt + 1, topic.updatedAt + 1); qaDoc.review = deriveReview(qaDoc, now, qaDoc.review?.alertRevision ?? 1);
    commitQaV3Metadata(agentId, qaPersistPatch(agentId, qaDoc, existingOutbox));
    const next = activeQaTopics(qaDoc, now)[0] ?? null;
    return Promise.resolve({ ok: true, action, topicRevision: topic.revision, remainingActionable: qaDoc.review.actionableCount, nextTopicId: next?.topicId ?? null });
  }
  if (action === 'follow_up') {
    const text = typeof input.text === 'string' ? input.text : '';
    if (!text.trim()) return Promise.resolve({ ok: false, error: 'EMPTY_FOLLOWUP' });
    if (typeof input.clientRequestId !== 'string' || input.clientRequestId.trim().length === 0) {
      return Promise.resolve({ ok: false, error: 'CLIENT_REQUEST_ID_REQUIRED' });
    }
    const messageId = `session-workbench:qa:follow:${input.topicId}:${input.clientRequestId}`;
    const outboundKey = `${agentId}:${input.topicId}:${input.clientRequestId}`;
    const existing = controls.qaV3Outbound.get(outboundKey);
    if (existing && existing.status === 'sent') {
      if (existing.text !== text) {
        return Promise.resolve({ ok: false, code: 'IDEMPOTENCY_CONFLICT', error: '同一请求号已用于不同追问内容' });
      }
      const replayNext = activeQaTopics(qaDoc, now)[0] ?? null;
      return Promise.resolve({ ok: true, action, messageId, topicRevision: topic.revision, remainingActionable: qaDoc.review?.actionableCount ?? 0, nextTopicId: replayNext?.topicId ?? null, idempotentReplay: true });
    }
    controls.qaV3Outbound.set(outboundKey, { status: 'sent', messageId, text, clientRequestId: input.clientRequestId, at: now });
    controls.qaV3FollowSends.push({ agentId, topicId: input.topicId, text, clientRequestId: input.clientRequestId, messageId });
    // R169 r2：忠实镜像真实 server/qa/v3 followUpSingle 的显式 preservePending 契约。
    // 仅 preservePending===true 且当前 awaiting 仍有效时保留 awaiting/卡片 pending；省略/false 维持历史 answered_in_chat 清卡路径。
    const activeAwaiting = topic.awaiting && topic.awaiting.expiresAt > now ? topic.awaiting : null;
    const preservePending = input.preservePending === true && activeAwaiting !== null;
    let choicesChanged = false;
    let choices = null;
    if (!preservePending) {
      choices = storedQaChoices ? structuredClone(storedQaChoices) : null;
      if (choices && topic.awaiting) {
        for (const cardId of topic.awaiting.cardIds ?? []) {
          const card = choices.cards?.[cardId];
          if (card && !card.submission && card.resolved == null) {
            choices.cards[cardId] = { ...card, resolved: { at: now, reason: 'answered_in_chat' } };
            choicesChanged = true;
          }
        }
      }
      if (choices && choicesChanged) choices.updatedAt = Math.max(now, choices.updatedAt ?? now);
      topic.awaiting = null;
      topic.unreadAssistant = false;
      topic.settledAt = now;
    }
    topic.updatedAt = now + 1; topic.revision += 1;
    qaDoc.revision += 1; qaDoc.updatedAt = now + 1; qaDoc.review = deriveReview(qaDoc, now, qaDoc.review?.alertRevision ?? 1);
    commitQaV3Metadata(agentId, { ...qaPersistPatch(agentId, qaDoc, existingOutbox), ...(choicesChanged && choices ? { [CHOICES_METADATA_KEY]: choices } : {}) });
    const next = activeQaTopics(qaDoc, now)[0] ?? null;
    return Promise.resolve({ ok: true, action, messageId, topicRevision: topic.revision, remainingActionable: qaDoc.review.actionableCount, nextTopicId: next?.topicId ?? null });
  }
  if (action === 'submit_choice') {
    const choices = structuredClone(readServerMeta(agentId)[CHOICES_METADATA_KEY]);
    if (!choices || !choices.cards?.[input.cardId]) return Promise.resolve({ ok: false, error: 'CARD_NOT_FOUND' });
    if (topic.awaiting && topic.awaiting.expiresAt > now && !topic.awaiting.cardIds.includes(input.cardId)) return Promise.resolve({ ok: false, error: 'CARD_NOT_AWAITING' });
    const card = choices.cards[input.cardId];
    const choiceAction = (card.actions ?? []).find(a => a.id === input.actionId);
    if (!choiceAction) return Promise.resolve({ ok: false, error: 'ACTION_NOT_FOUND' });
    const submits = actionSubmitsSelections(choiceAction);
    const selectedIds = card.mode === 'text' || !submits ? [] : (input.selectedIds ?? []);
    const note = typeof input.note === 'string' ? input.note.trim() : '';
    // R242：与真实服务端一致——allowNote!==false 且 note 非空时零勾选可直接提交；禁用备注时不允许硬传绕过。
    const noteAllowed = card.allowNote !== false;
    if (card.mode === 'text') {
      if (submits && (card.noteRequired ?? true) && !note) return Promise.resolve({ ok: false, error: 'EMPTY_ANSWER' });
    } else if (submits && selectedIds.length === 0 && !(noteAllowed && note.length > 0)) return Promise.resolve({ ok: false, error: 'EMPTY_SELECTION' });
    if (card.mode === 'single' && selectedIds.length > 1) return Promise.resolve({ ok: false, error: 'SINGLE_TOO_MANY' });
    const submission = { action: input.actionId, selectedIds, ...(note ? { note } : {}), messageId: `qa-submit-${input.cardId}`, submittedAt: now, sendFailed: false };
    choices.cards[input.cardId] = { ...card, submission };
    const remainingCards = (topic.awaiting?.cardIds ?? []).filter(id => id !== input.cardId);
    if (remainingCards.length > 0) topic.awaiting = { ...topic.awaiting, cardIds: remainingCards };
    else { topic.awaiting = null; topic.unreadAssistant = false; topic.settledAt = now; }
    topic.updatedAt = now + 1; topic.revision += 1;
    qaDoc.revision += 1; qaDoc.updatedAt = now + 1; qaDoc.review = deriveReview(qaDoc, now, qaDoc.review?.alertRevision ?? 1);
    commitQaV3Metadata(agentId, { ...qaPersistPatch(agentId, qaDoc, existingOutbox), [CHOICES_METADATA_KEY]: choices });
    controls.qaV3Submissions.push({ agentId, topicId: input.topicId, cardId: input.cardId, actionId: input.actionId, selectedIds, note, at: now });
    const next = activeQaTopics(qaDoc, now)[0] ?? null;
    return Promise.resolve({ ok: true, action, topicRevision: topic.revision, remainingActionable: qaDoc.review.actionableCount, nextTopicId: next?.topicId ?? null, delivery: 'pending' });
  }
  if (action === 'refresh_topic') return Promise.resolve({ ok: true, action, topicMeta: topic, remainingActionable: qaDoc.review?.actionableCount ?? 0 });
  return Promise.resolve({ ok: false, error: 'UNSUPPORTED_ACTION' });
}
function hostQaV3Rpc(input) {
  controls.qaV3Calls.push({ contract: 'session-workbench.qa.control', input: structuredClone(input) });
  const run = rpcQueue.catch(() => {}).then(async () => {
    const result = await doQaV3Rpc(input);
    const drops = controls.qaV3DropResponses.get(input.action) ?? 0;
    if (drops > 0) {
      controls.qaV3DropResponses.set(input.action, drops - 1);
      throw new Error('network response lost after server accepted');
    }
    return result;
  });
  rpcQueue = run.catch(() => {});
  const delayMs = controls.qaV3ReplyDelays.get(input.action) ?? 0;
  if (delayMs > 0) {
    controls.qaV3ReplyDelays.delete(input.action);
    return run.then(result => new Promise(resolve => setTimeout(() => {
      controls.qaV3DelayedDeliveries.push(input.action);
      resolve(result);
    }, delayMs)));
  }
  return run;
}
function hostQaV3ImageRpc(input) {
  controls.qaImageCalls.push(structuredClone(input));
  const run = rpcQueue.catch(() => {}).then(() => {
    if (controls.qaV3ImageError) return { ok: false, code: controls.qaV3ImageError };
    return { ok: true, mime: 'image/png', base64: QA_V3_PNG_BASE64, byteLength: Math.floor(QA_V3_PNG_BASE64.length * 3 / 4) };
  });
  rpcQueue = run.catch(() => {});
  return run;
}

// ---- 忠实时间线宿主：捕获真实 transformer/renderer 并渲染插件条目 ----
export function createClient() {
  return {
    addTimelineTransformer(t) { controls.transformer = t; return () => { controls.transformer = null; }; },
    addTimelineRenderer(r) { controls.renderer = r; return () => { controls.renderer = null; }; },
    addComposerPillItem(item) { controls.pillItem = item; emit(); return () => { if (controls.pillItem === item) controls.pillItem = null; }; },
  };
}
// 构造忠实 tool_call 条目（Antigravity mcp 形态 / DSH name 形态，取自 design §2 真实结构）。
controls.toolCallItem = (form, input, status = 'completed') => {
  const base = { type: 'tool_call', callId: 'call-' + Math.random().toString(36).slice(2, 8), detail: { type: 'unknown', input, output: null }, status, error: null };
  if (form === 'antigravity') return { ...base, name: `paseo.${CHOICES_TOOL}`, mcp: { server: 'paseo', tool: CHOICES_TOOL } };
  return { ...base, name: `mcp__paseo__${CHOICES_TOOL}` };
};

// R185 phase 2: production QaImageBar imports HtmlFrame from the official UI kit even on web builds.
// The web test hosts never mount the native picker branch (Platform.OS === web), so this inert export keeps bundling faithful.
export function HtmlFrame() { return null; }
