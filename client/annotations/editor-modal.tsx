import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Pressable, Text, View } from 'react-native';
import type { PluginHostProps } from '@getpaseo/plugin/client';
import { Modal, TextInput } from '@getpaseo/plugin/client/ui';
import { scopeKey } from '../../shared/model.ts';
import type { AnnotationSession } from './sessions.ts';
import type { PluginRuntime } from './runtime.ts';
import { fontSizeOf } from './theme.ts';
import { formatDisplayError } from '../../shared/sanitize.ts';
import { DEFAULT_EDITOR_HOST } from './editor-state.ts';

/**
 * The single annotation editor modal, shared by the composer pill and the
 * manual-entry screen. It renders only while its own scope is the one the
 * editor controller has open, so mounting it on two surfaces can never show
 * two dialogs for different scopes.
 *
 * `onSaved` / `onDismissed` let the manual screen keep its quote until the
 * draft is actually saved; a cancel never discards the typed text.
 *
 * R170 r2 (SWV085-R170-02): visibility is decided ONLY by top-level host
 * ownership, never by who called openEditor. `hostToken` binds this instance
 * to the one active host token; the active host renders the single dialog
 * regardless of editing.owner (including unowned main-entry/pre-opened edits),
 * while every other mounted host stays hidden. Releasing a route host hands
 * the same open edit back to the default host with no 0-modal gap.
 */
export function EditorModal({
  runtime,
  session,
  theme,
  hostToken = DEFAULT_EDITOR_HOST,
  onSaved,
  onDismissed,
}: {
  runtime: PluginRuntime;
  session: AnnotationSession;
  theme: PluginHostProps['theme'];
  /** Legacy caller attribution retained for diagnostics/cleanup; never used to suppress an active host's dialog. */
  owner?: string;
  /** Which top-level modal host this instance belongs to (default: regular composer pill). Only the active token renders. */
  hostToken?: string;
  onSaved?: () => void;
  onDismissed?: () => void;
}) {
  const { editor } = runtime;
  const editing = useSyncExternalStore(editor.subscribeEditor, editor.getEditing);
  const activeHost = useSyncExternalStore(editor.subscribeEditor, () => (typeof editor.getActiveHost === 'function' ? editor.getActiveHost() : DEFAULT_EDITOR_HOST));
  const effectiveHost = activeHost ?? DEFAULT_EDITOR_HOST;
  const current = editing?.key === scopeKey(session.scope) && effectiveHost === hostToken ? editing : undefined;
  const draft = useRef('');
  const [nonempty, setNonempty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const muted = theme.colors.foregroundMuted;
  const baseSize = fontSizeOf(theme, 'base', 14);
  useEffect(() => { draft.current = current?.note?.question ?? ''; setNonempty(!!draft.current.trim()); setError(''); }, [current]);
  const close = () => {
    if (saving) return;
    editor.closeEditor();
    onDismissed?.();
  };
  const save = async () => {
    if (!current || saving) return;
    setSaving(true); setError('');
    try {
      const question = draft.current;
      if (current.note) await session.update(current.note.id, current.note.revision, question);
      else await session.add(current.anchor, question);
      const composer = runtime.client.composers({ agentId: session.scope.agentId })[0];
      if (composer) runtime.sync.push(composer, session.store, session.scope);
      editor.closeEditor();
      onSaved?.();
    } catch (e) { setError(formatDisplayError(e)); }
    finally { setSaving(false); }
  };
  const remove = async () => {
    if (!current?.note || saving) return;
    setSaving(true); setError('');
    try {
      await session.remove(current.note.id, current.note.revision);
      const composer = runtime.client.composers({ agentId: session.scope.agentId })[0];
      if (composer) runtime.sync.push(composer, session.store, session.scope);
      editor.closeEditor();
      onSaved?.();
    } catch (e) { setError(formatDisplayError(e)); }
    finally { setSaving(false); }
  };
  return <Modal title="批注" open={!!current} onOpenChange={open => { if (!open) close(); }}>
    <Modal.Content>
      <Text style={{ color: muted, borderLeftWidth: 2, borderLeftColor: theme.colors.accent, paddingLeft: 10 }} numberOfLines={6}>{current?.anchor.quote}</Text>
      <TextInput key={current?.token ?? 'closed'} accessibilityLabel="批注问题" multiline defaultValue={current?.note?.question ?? ''} onChangeText={text => { draft.current = text; setNonempty(!!text.trim()); }} editable={!saving} placeholder="针对这段内容，你想问什么？" placeholderTextColor={muted}
        style={{ minHeight: 100, maxHeight: 220, color: theme.colors.foreground, borderWidth: 1, borderColor: theme.colors.border, borderRadius: 10, padding: 12, textAlignVertical: 'top' }} />
      {!!error && <Text accessibilityRole="alert" style={{ color: theme.colors.foreground }}>{error}</Text>}
      <View style={{ flexDirection: 'row', justifyContent: 'flex-end', gap: 16, alignItems: 'center' }}>
        {current?.note && <Pressable disabled={saving} accessibilityRole="button" accessibilityLabel="删除批注" onPress={() => { void remove(); }}><Text style={{ color: muted }}>删除</Text></Pressable>}
        <Pressable disabled={saving} accessibilityRole="button" onPress={close}><Text style={{ color: muted }}>取消</Text></Pressable>
        <Pressable disabled={saving || !nonempty} accessibilityRole="button" accessibilityLabel="保存批注" onPress={() => { void save(); }} style={{ backgroundColor: theme.colors.accent, paddingVertical: 10, paddingHorizontal: 16, borderRadius: 9, opacity: saving || !nonempty ? 0.5 : 1 }}>
          <Text style={{ color: theme.colors.accentForeground, fontSize: baseSize }}>{saving ? '保存中…' : '保存批注'}</Text>
        </Pressable>
      </View>
    </Modal.Content>
  </Modal>;
}
