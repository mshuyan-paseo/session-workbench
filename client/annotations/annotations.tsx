import React, { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Platform, Pressable, Text, View } from 'react-native';
import { useComposers, type PluginComposerPillItemProps, type PluginComposerPillPopoverProps } from '@getpaseo/plugin/client';
import { ComposerPill, Icon, ScrollView, TextInput, useToast } from '@getpaseo/plugin/client/ui';
import { type Anchor, type Scope } from '../../shared/model.ts';
import type { PluginRuntime } from './runtime.ts';
import type { AnnotationSession } from './sessions.ts';
import { EditorModal } from './editor-modal.tsx';
import { fontSizeOf } from './theme.ts';
import { tagComposerPane } from './web.ts';
import { formatDisplayError } from '../../shared/sanitize.ts';

/**
 * R81（派单 223）：批注胶囊排在待确认之后、全轨第二注册位。无草稿时不渲染胶囊，
 * 但根 View 仍须挂载以承载 paneRef/编辑器容器并供 tagComposerPane 打标；用 position:'absolute'
 * 让它脱离横向轨道排版，不占宽度、不参与 gap，避免多占一个胶囊间距或形成前置空隙。
 * 有草稿时根 View 不带该样式，恢复常规流式布局，胶囊几何完全由宿主 ComposerPill 决定。
 */
const DETACHED_EMPTY_PANE_STYLE = { position: 'absolute' as const };

function useSessionRevision(session: AnnotationSession): number {
  return useSyncExternalStore(session.subscribe, () => session.revision);
}

function manualAnchor(text: string): Anchor {
  const quote = text.trim();
  return { messageId: `manual-${Date.now()}`, rowId: '', start: 0, end: quote.length, quote, prefix: '', suffix: '' };
}

/**
 * Builds the composer pill entry bound to one runtime instance, mounted for
 * every visible agent tab of that host. Besides the entry button it keeps the
 * plugin drafts and the official aggregate attachment consistent in both
 * directions, and hosts the editor modal so the first annotation can be
 * created even while the pill itself stays hidden. The closure keeps parallel
 * host instances in one window fully isolated.
 */
export function createAnnotationPillItem(runtime: PluginRuntime) {
  const { editor } = runtime;

  function AnnotationPillItem(props: PluginComposerPillItemProps) {
    const scope: Scope = { serverId: props.host.id, agentId: props.agentId, workspaceId: props.workspaceId };
    const session = runtime.registry.get(scope);
    const revision = useSessionRevision(session);
    const composers = useComposers({ agentId: props.agentId });
    const composer = composers[0];
    // The host may hand back a fresh composer wrapper on every render (e.g. a
    // keystroke in the composer). The sync only needs the newest one when the
    // attachment snapshot or the drafts changed, so keep it in a ref instead of
    // re-running the effect for every render and keystroke.
    const composerRef = useRef(composer);
    composerRef.current = composer;
    const toast = useToast();
    // Register this tab's host toast API with the instance bridge so the web
    // selection layer (outside React) can notify through the official toast.
    // Token-tracked: unmounting one tab never unregisters another tab's API.
    useEffect(() => runtime.toast.register(toast), [toast]);
    const paneRef = useRef<any>(null);
    // Hold the host subscription while this agent tab is mounted; the idle
    // lease otherwise releases it once the tab closes and drafts are empty.
    useEffect(() => session.retain(), [session]);
    useEffect(() => { void session.load().catch(() => { /* surfaced through session.error */ }); }, [session]);
    useEffect(() => {
      const current = composerRef.current;
      if (!current || !session.ready) return;
      try {
        const result = runtime.sync.reconcile(current, session.store, scope);
        if (result === 'cleared-drafts') void session.clear().catch(error => toast.error(formatDisplayError(error)));
      }
      catch (error) { toast.error(formatDisplayError(error)); }
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [composer?.attachments, revision, session.ready, Boolean(composer)]);
    useLayoutEffect(() => {
      if (Platform.OS !== 'web') return;
      // The pane may outlive this pill (a hidden tab, a remount): remove only
      // this instance's tag on unmount so a draft cannot keep the DOM-wide
      // observer and scroll capture alive after the tab is gone.
      return tagComposerPane(paneRef.current, scope, runtime.instanceId, runtime.onPaneTagged, runtime.reportWebDiagnostic);
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [props.host.id, props.workspaceId, props.agentId, runtime.instanceId]);
    const drafts = session.store.drafts(scope);
    return <View ref={paneRef} collapsable={false} style={drafts.length > 0 ? undefined : DETACHED_EMPTY_PANE_STYLE}>
      {drafts.length > 0 && <ComposerPill icon="MessageSquareText" label={`批注 · ${drafts.length}`} title="聊天批注" onPress={() => props.openPopover(Manager)} />}
      <EditorModal runtime={runtime} session={session} theme={props.theme} />
    </View>;
  }

  function Manager(props: PluginComposerPillPopoverProps) {
    const scope: Scope = { serverId: props.host.id, agentId: props.agentId, workspaceId: props.workspaceId };
    const session = runtime.registry.get(scope);
    useSessionRevision(session);
    useEffect(() => session.retain(), [session]);
    const notes = session.store.drafts(scope);
    /**
     * R82（派单 226）同类横扫：批注管理弹层由宿主批注胶囊帧持有，草稿清空后根 View 仍挂载但 ComposerPill 隐藏，
     * 宿主不会因此关闭弹层。桌面端锚定气泡（!compact）在草稿归零时必须自行 close，不能悬停在旧锚点；
     * 移动端/窄屏 compact 贴底全宽抽屉无水平锚点，保持打开实时刷新为「0 条批注 / 暂无待发送批注」。
     * session.error 非空时保留错误展示，不抢先关闭。
     */
    const compact = Boolean(props.layout?.compact);
    const { close } = props;
    const sessionError = session.error;
    const closeRef = useRef(close);
    closeRef.current = close;
    const autoCloseRequested = useRef(false);
    useEffect(() => {
      if (compact || notes.length > 0 || sessionError || autoCloseRequested.current) return;
      autoCloseRequested.current = true;
      closeRef.current();
    }, [compact, notes.length, sessionError]);
    return <View style={{ gap: 12, padding: 12 }}>
      <Text style={{ color: props.theme.colors.foregroundMuted, fontSize: fontSizeOf(props.theme, 'base', 13) }}>{notes.length} 条批注</Text>
      {notes.length > 0
        ? <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ flexDirection: 'row', gap: 10, paddingVertical: 4, paddingHorizontal: 2 }}>
          {notes.map(note => <Pressable key={note.id} accessibilityRole="button" accessibilityLabel={`调整批注：${note.question}`} onPress={() => { props.close(); editor.openEditor(scope, note.anchor, note); }} style={({ pressed }) => ({ width: 44, height: 44, alignItems: 'center', justifyContent: 'center', borderRadius: 12, backgroundColor: pressed ? props.theme.colors.surface2 : props.theme.colors.surface1, borderWidth: 1, borderColor: props.theme.colors.border })}>
            <Icon name="MessageSquareText" size={21} color={props.theme.colors.accent} />
          </Pressable>)}
        </ScrollView>
        : <Text style={{ color: props.theme.colors.foregroundMuted, fontSize: fontSizeOf(props.theme, 'base', 13) }}>暂无待发送批注</Text>}
      <ManualFallback session={session} theme={props.theme} beforeOpen={props.close} />
      {!!session.error && <Text style={{ color: props.theme.colors.foreground }}>{session.error}</Text>}
    </View>;
  }

  function ManualFallback({ session, theme, beforeOpen }: { session: AnnotationSession; theme: PluginComposerPillPopoverProps['theme']; beforeOpen?: () => void }) {
    const [open, setOpen] = useState(false);
    const [quote, setQuote] = useState('');
    const add = () => {
      const text = quote.trim();
      if (!text) return;
      setQuote(''); setOpen(false); beforeOpen?.();
      editor.openEditor(session.scope, manualAnchor(text));
    };
    return <View style={{ gap: 8 }}>
      <Pressable accessibilityRole="button" accessibilityLabel="手动引用" onPress={() => setOpen(value => !value)} style={{ alignSelf: 'flex-start', flexDirection: 'row', alignItems: 'center', gap: 7, paddingVertical: 8, paddingHorizontal: 10, borderRadius: 9, backgroundColor: theme.colors.surface1, borderWidth: 1, borderColor: theme.colors.border }}>
        <Icon name="ClipboardPaste" size={16} color={theme.colors.foregroundMuted} />
        <Text style={{ color: theme.colors.foreground }}>手动引用</Text>
      </Pressable>
      {open && <View style={{ gap: 8 }}>
        <TextInput accessibilityLabel="手动批注引用内容" multiline value={quote} onChangeText={setQuote} placeholder="粘贴或输入要批注的内容" placeholderTextColor={theme.colors.foregroundMuted}
          style={{ minHeight: 84, maxHeight: 180, color: theme.colors.foreground, borderWidth: 1, borderColor: theme.colors.border, borderRadius: 10, padding: 10, textAlignVertical: 'top' }} />
        <Pressable accessibilityRole="button" accessibilityLabel="添加手动引用的批注" disabled={!quote.trim()} onPress={add} style={{ alignSelf: 'flex-end', paddingVertical: 8, paddingHorizontal: 12, borderRadius: 8, backgroundColor: theme.colors.accent, opacity: quote.trim() ? 1 : 0.5 }}>
          <Text style={{ color: theme.colors.accentForeground }}>添加引用</Text>
        </Pressable>
      </View>}
    </View>;
  }

  return AnnotationPillItem;
}
