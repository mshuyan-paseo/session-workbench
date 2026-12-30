import React, { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { Pressable, Text, View } from 'react-native';
import { useAgent, useAgents, type AgentRef, type PluginClientContext, type PluginScreenProps, type PluginTimelineItemProps } from '@getpaseo/plugin/client';
import { Icon, ScrollView, TextInput, useToast } from '@getpaseo/plugin/client/ui';
import { z } from 'zod';
import { scopeKey, type Anchor, type Scope } from '../../shared/model.ts';
import { mobileDiagnosticRpc } from '../../shared/mobile-rpc.ts';
import type { PluginRuntime } from './runtime.ts';
import { EditorModal } from './editor-modal.tsx';
import { fontSizeOf } from './theme.ts';
import { attachSelectionMenu, type SelectionMenuHandle } from './native-selection-menu.ts';
import { ChatAssistantBody } from '../chat/chat-assistant-body.tsx';
import { analyzeChatAssistantBody, type ChatAssistantBodyModel } from '../../shared/chat-image-strip.ts';

const messageSchema = z.object({ messageId: z.string(), text: z.string() });
type MessageData = z.infer<typeof messageSchema>;
/** Shown when the native selection menu returns a selection that cannot be anchored. */
const INVALID_SELECTION_HINT = '无法定位所选文字，请改用消息下方的“批注”按钮。';
/** Editor owner tag for the manual screen, so only its own modal renders an edit it started. */
const MANUAL_EDITOR_OWNER = 'manual';
/** Top-level host token for the manual-entry route; its modal renders only while this host is active. */
const MANUAL_EDITOR_HOST = 'manual';

function messageAnchor(data: MessageData): Anchor {
  const quote = data.text.trim();
  return { messageId: data.messageId, rowId: '', start: 0, end: Math.max(quote.length, 1), quote, prefix: '', suffix: '' };
}

/**
 * Native-only surfaces bound to one runtime instance: completed-message
 * renderer, manual entry, command center. The closure keeps parallel host
 * instances fully isolated.
 */
export function registerNativeSurfaces(client: PluginClientContext, runtime: PluginRuntime): () => void {
  const { editor } = runtime;

  /**
   * Completed assistant messages render through the plugin so they can carry
   * annotation chips and a message-level annotation entry. While a message is
   * streaming the transform is skipped entirely, leaving the host renderer in
   * charge and the plugin out of the streaming hot path.
   */
  function Message(props: PluginTimelineItemProps<MessageData>) {
    const workspaceId = useAgent(props.agentId, agent => agent.workspaceId);
    const scope: Scope = { serverId: props.host.id, agentId: props.agentId, workspaceId: workspaceId ?? '' };
    const session = runtime.registry.get(scope);
    useSyncExternalStore(session.subscribe, () => session.revision);
    const viewRef = useRef<any>(null);
    const menuRef = useRef<SelectionMenuHandle | undefined>(undefined);
    // R256 r3 / O-01 residual + S-01 residual: parse the message ONCE, share the same analysis with
    // ChatAssistantBody, and bind Markdown-host offsets by rendered host index (duplicate text safe).
    const analysis = useMemo<ChatAssistantBodyModel>(() => {
      try {
        return analyzeChatAssistantBody(props.item.data.text);
      } catch {
        return { blocks: [{ kind: 'markdown', text: props.item.data.text, startOffset: 0 }], strip: { items: [], total: 0, countCapped: false } };
      }
    }, [props.item.data.text]);
    const markdownOffsetsRef = useRef<readonly number[]>([]);
    const markdownHostOffsets: number[] = [];
    for (const block of analysis.blocks) if (block.kind === 'markdown' && block.text.trim().length > 0) markdownHostOffsets.push(block.startOffset);
    markdownOffsetsRef.current = markdownHostOffsets;
    const toast = useToast(), toastRef = useRef(toast); toastRef.current = toast;
    const selectRef = useRef<(selection: { start: number; end: number; quote: string }) => void>(() => {});    selectRef.current = selection => editor.openEditor(scope, {
      messageId: props.item.data.messageId, rowId: '',
      start: selection.start, end: selection.end, quote: selection.quote, prefix: '', suffix: '',
    });
    useEffect(() => session.retain(), [session]);
    useEffect(() => { if (workspaceId) void session.load().catch(() => { /* surfaced through session.error */ }); }, [session, workspaceId]);
    // Render-driven (no polling): attach on first usable render, re-sync on later
    // renders; the private-surface module degrades without affecting rendering.
    useEffect(() => {
      if (!workspaceId) return;
      const onSelect = (selection: { start: number; end: number; quote: string }) => selectRef.current(selection);
      if (!menuRef.current) menuRef.current = attachSelectionMenu(viewRef.current, onSelect, {
        selectionOffsetForHost: (hostIndex) => markdownOffsetsRef.current[hostIndex] ?? 0,
        onInvalidSelection: () => toastRef.current.show(INVALID_SELECTION_HINT, { variant: 'warning' }),
        // The renderer console is not part of the host log; forward the one
        // degradation so it becomes visible there. A report that fails to
        // send lets the selection menu report the next failure again.
        onDegraded: report => client.rpc(mobileDiagnosticRpc, report),
      });
      else menuRef.current.resync(onSelect);
    });
    useEffect(() => () => { menuRef.current?.cleanup(); menuRef.current = undefined; }, []);
    if (!workspaceId) {
      return <ChatAssistantBody
        agentId={props.agentId}
        messageId={props.item.data.messageId}
        text={props.item.data.text}
        precomputedAnalysis={analysis}
        hostId={props.host.id}
        theme={props.theme}
        topMargin={2}
        layout={props.layout}
      />;
    }
    const notes = session.store.drafts(scope).filter(note => note.anchor.messageId === props.item.data.messageId);
    const annotate = () => editor.openEditor(scope, messageAnchor(props.item.data));
    return <View ref={viewRef} collapsable={false} style={{ gap: 6 }}>
      <ChatAssistantBody
        agentId={props.agentId}
        messageId={props.item.data.messageId}
        text={props.item.data.text}
        precomputedAnalysis={analysis}
        hostId={props.host.id}
        theme={props.theme}
        topMargin={2}
        layout={props.layout}
      />
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
        {notes.map(note => <Pressable key={note.id} accessibilityRole="button" accessibilityLabel={`打开批注：${note.question}`} onPress={() => editor.openEditor(scope, note.anchor, note)} style={{ padding: 5, borderRadius: 7, backgroundColor: props.theme.colors.surface1 }}>
          <Icon name="MessageSquareText" size={16} color={props.theme.colors.accent} />
        </Pressable>)}
        <Pressable accessibilityRole="button" accessibilityLabel="批注这条消息" onPress={annotate} style={({ pressed }) => ({ flexDirection: 'row', alignItems: 'center', gap: 4, paddingVertical: 3, paddingHorizontal: 8, borderRadius: 7, backgroundColor: pressed ? props.theme.colors.surface2 : props.theme.colors.surface1 })}>
          <Icon name="MessageSquarePlus" size={14} color={props.theme.colors.foregroundMuted} />
          <Text style={{ color: props.theme.colors.foregroundMuted, fontSize: fontSizeOf(props.theme, 'sm', 12) }}>批注</Text>
        </Pressable>
      </View>
    </View>;
  }

  /**
   * Manual entry lists every live agent of this host (not just scopes some
   * surface already touched) and shows the real agent title, so the user can
   * pick a session that has never been opened on this device. The quote is only
   * cleared after the editor saves; cancelling keeps it for another attempt.
   */
  function ManualScreen({ host, theme }: PluginScreenProps) {
    const [quote, setQuote] = React.useState('');
    const [picked, setPicked] = React.useState<Scope | undefined>();
    const [manualEditing, setManualEditing] = React.useState(false);
    const pickedSession = picked ? runtime.registry.get(picked) : null;
    useEffect(() => (pickedSession ? pickedSession.retain() : undefined), [pickedSession]);
    useEffect(() => {
      if (pickedSession) void pickedSession.load().catch(() => { /* surfaced through session.error */ });
    }, [pickedSession]);
    // R170 r2: only while a manual edit is actually open does the manual entry become the active
    // modal host (the manual route may stay mounted behind a normal chat pill). Closing/leaving
    // releases it, closes a manual-owned edit, and hands any other open edit back to the default host.
    useEffect(() => {
      if (!manualEditing || typeof editor.activateHost !== 'function') return undefined;
      const releaseHost = editor.activateHost(MANUAL_EDITOR_HOST);
      return () => {
        releaseHost();
        if (editor.getEditing()?.owner === MANUAL_EDITOR_OWNER) editor.closeEditor();
      };
    }, [editor, manualEditing]);
    // Only live agents of this host are pickable; background helper sessions are
    // not conversations a manual quote can belong to, and another host's agents
    // would silently write the draft into a different daemon. `orderBy` accepts
    // a single key as well as a `[key, "asc" | "desc"]` tuple, so the string
    // form below is the SDK's legal shorthand; `slice().reverse()` only changes
    // the picker's display order.
    const liveAgents = useAgents({
      hosts: [host.id],
      where: agent => agent.status !== 'closed' && !agent.background,
      orderBy: 'lastActivityAt',
    }).slice().reverse();
    const pickedKey = picked ? scopeKey(picked) : undefined;
    return <View style={{ flex: 1, padding: 20, gap: 14, backgroundColor: theme.colors.surface0 }}>
      <Text style={{ color: theme.colors.foreground, fontSize: fontSizeOf(theme, 'base', 14) }}>手动添加批注</Text>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSizeOf(theme, 'sm', 13) }}>粘贴或输入要批注的内容，选择会话后填写问题。</Text>
      <TextInput accessibilityLabel="手动批注引用内容" multiline value={quote} onChangeText={setQuote} placeholder="粘贴或输入要批注的内容" placeholderTextColor={theme.colors.foregroundMuted}
        style={{ minHeight: 84, maxHeight: 180, color: theme.colors.foreground, borderWidth: 1, borderColor: theme.colors.border, borderRadius: 10, padding: 10, textAlignVertical: 'top' }} />
      <ScrollView style={{ maxHeight: 240 }}>
        <View style={{ gap: 8 }}>
          {liveAgents.map(reference => <ManualAgentRow key={reference.key} reference={reference} pickedKey={pickedKey} theme={theme} onPick={setPicked} />)}
          {!liveAgents.length && <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSizeOf(theme, 'sm', 13) }}>暂无在线会话。请先打开一个会话，或从消息下方的“批注”入口创建。</Text>}
        </View>
      </ScrollView>
      <Pressable accessibilityRole="button" accessibilityLabel="添加手动批注" disabled={!quote.trim() || !picked} onPress={() => {
        const text = quote.trim();
        if (!picked || !text) return;
        editor.openEditor(picked, { messageId: `manual-${Date.now()}`, rowId: '', start: 0, end: text.length, quote: text, prefix: '', suffix: '' }, undefined, MANUAL_EDITOR_OWNER);
        setManualEditing(true);
      }} style={{ alignSelf: 'flex-end', paddingVertical: 8, paddingHorizontal: 12, borderRadius: 8, backgroundColor: theme.colors.accent, opacity: quote.trim() && picked ? 1 : 0.5 }}>
        <Text style={{ color: theme.colors.accentForeground, fontSize: fontSizeOf(theme, 'base', 13) }}>添加批注</Text>
      </Pressable>
      {manualEditing && pickedSession && <EditorModal runtime={runtime} session={pickedSession} theme={theme} owner={MANUAL_EDITOR_OWNER} hostToken={MANUAL_EDITOR_HOST}
        onSaved={() => { setQuote(''); setManualEditing(false); }}
        onDismissed={() => setManualEditing(false)} />}
    </View>;
  }

  /** One pickable live agent; reads the real title and falls back to a short id. */
  function ManualAgentRow({ reference, pickedKey, theme, onPick }: {
    reference: AgentRef;
    pickedKey?: string;
    theme: PluginScreenProps['theme'];
    onPick(scope: Scope): void;
  }) {
    const title = useAgent(reference, agent => agent.title);
    const workspaceId = useAgent(reference, agent => agent.workspaceId);
    const label = title?.trim() || reference.id.slice(0, 8);
    const scope: Scope | undefined = workspaceId ? { serverId: reference.hostId, agentId: reference.id, workspaceId } : undefined;
    const selected = !!scope && scopeKey(scope) === pickedKey;
    return <Pressable accessibilityRole="button" accessibilityLabel={`选择会话 ${label}`} disabled={!scope} onPress={() => { if (scope) onPick(scope); }} style={{ padding: 10, borderRadius: 9, borderWidth: 1, borderColor: selected ? theme.colors.accent : theme.colors.border, backgroundColor: theme.colors.surface1, opacity: scope ? 1 : 0.6 }}>
      <Text style={{ color: theme.colors.foreground, fontSize: fontSizeOf(theme, 'base', 13) }}>{label}</Text>
      {!!title?.trim() && <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSizeOf(theme, 'sm', 11) }}>会话 {reference.id.slice(0, 8)}</Text>}
    </Pressable>;
  }

  const removers: (() => void)[] = [];
  removers.push(client.addScreen({ id: 'manual-annotation', title: '手动添加批注', Component: ManualScreen }));
  removers.push(client.addCommandCenterItem({ id: 'manual-annotation', title: '手动添加批注', icon: 'MessageSquarePlus', context: 'global', onSelect: ({ openScreen }) => openScreen({ screenId: 'manual-annotation' }) }));
  removers.push(client.addTimelineRenderer({ kind: 'chat-annotations', version: 1, schema: messageSchema, Component: Message }));
  removers.push(client.addTimelineTransformer({
    id: 'chat-annotations',
    query: { itemType: 'assistant_message' },
    transform: ({ item, phase }) => {
      // Streaming messages keep the host renderer: no plugin work in the hot path.
      if (phase === 'streaming' || !item.messageId) return;
      return { items: [{ type: 'plugin', kind: 'chat-annotations', version: 1, data: { messageId: item.messageId, text: item.text } }] };
    },
  }));
  return () => { for (const remove of removers) remove(); };
}
