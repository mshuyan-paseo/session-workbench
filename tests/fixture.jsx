import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import contribute from '../index.client.tsx';
import { controls, client, createClient, PillHost, GoalPillGallery, AnchoredSurface, HostContext, theme, layout } from 'browser-test-host';
import { GoalEditScreen, GoalPanel } from '../client/goal/goal-panel';
import { RequirementPanel } from '../client/requirements/requirement-panel';

function Composer({ agentId, hostId = 's1', fixed = true }) {
  const [value, change] = useState('');
  React.useSyncExternalStore(listener => { controls.listeners.add(listener); return () => controls.listeners.delete(listener); }, () => controls.revision);
  const state = controls.composerState(agentId, hostId);
  const sendable = !!value.trim() || state.attachments.length > 0;
  const send = () => {
    if (!sendable) return;
    controls.calls.push({ agentId, hostId, text: value.trim(), attachments: state.attachments });
    // Official post-send behavior: Paseo clears the prompt and the attachments.
    change(''); state.attachments = []; state.pending = []; controls.revision++; controls.listeners.forEach(listener => listener());
  };
  return <div data-testid="message-input-root" className="composer" style={fixed ? undefined : { position: 'static', width: 'auto', boxShadow: 'none', marginTop: 16 }}>
    <textarea data-composer-input="true" aria-label="消息正文" value={value} onChange={e => change(e.target.value)} onKeyDown={e => {
      if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); }
    }} />
    <div className="actions">
      <span>附件：{state.attachments.length}</span>
      <button aria-label="Send message" disabled={!sendable} onClick={send}>↑</button>
    </div>
    <PillHost agentId={agentId} hostId={hostId} />
  </div>;
}
function AgentPanel({ agentId }) {
  const [mounted, setMounted] = useState(true);
  const [spacer, setSpacer] = useState(false);
  const variant = controls.scrollVariant ?? 'testid';
  // R221 D-C7 async host mount: ComposerPill first, chat scroll region inserted 100ms later.
  const [lateScrollReady, setLateScrollReady] = useState(variant !== 'async');
  // R221 D-C7 real 0.23.0 ordering: empty new chat has no scroll region (draft/hasHistory false)
  // until the user sends the first message; the pill mounts first and must stay recoverable.
  const [firstMessageSent, setFirstMessageSent] = useState(false);
  controls.sendFirstMessage = () => setFirstMessageSent(true);
  React.useEffect(() => {
    if (variant !== 'async') return;
    const timer = setTimeout(() => setLateScrollReady(true), 100);
    return () => clearTimeout(timer);
  }, [variant]);
  controls.toggleMessage = () => setMounted(v => !v);
  // A block above the messages: toggling it moves every message without touching them.
  controls.toggleSpacer = () => setSpacer(v => !v);
  const row1 = mounted && <div data-history-row-id="r1"><article data-message-id="m1" data-testid="assistant-message"><p>这里是第一段原文。这里有重复内容，接着还是重复内容。</p><p>第二段包含 <strong>跨格式选择</strong> 的文本。</p></article></div>;
  const row2 = <div data-history-row-id="r2"><article data-message-id="m2" data-testid="assistant-message"><p>另一条消息，供第二个批注使用。</p></article></div>;
  const row3 = <div data-history-row-id="r3"><article data-message-id="m3" data-testid="assistant-message"><p>公式前的文本<span className="katex"><span className="katex-mathml">HIDDEN_MATHML</span><span className="katex-html" aria-hidden="true">VISIBLE_MATH</span></span>公式后的文本</p></article></div>;
  // A long lead before the quoted words, so the lead can be rewritten without touching the 32 characters an anchor keeps as context.
  const row4 = <div data-history-row-id="r4"><article data-message-id="m4" data-testid="assistant-message"><p>这一段是结论之前的铺垫文字，用来把正文撑开一些，使引用位置前面有足够多的内容：被引用的关键结论，后面还有一句结尾。</p></article></div>;
  // D-CA-03: an inline SVG carrying a text node, mirroring chart-like host content. The host's
  // rendered-text extraction excludes `svg`, so the plugin must never quote SVG_HIDDEN_TEXT.
  const row5 = <div data-history-row-id="r5"><article data-message-id="m5" data-testid="assistant-message"><p>图表前的文本<svg width="40" height="16" viewBox="0 0 40 16"><text x="0" y="12">SVG_HIDDEN_TEXT</text></svg>图表后的文本</p></article></div>;
  const rows = <>{row1}{row2}{row3}{row4}{row5}</>;
  // Scroll-anchor variants for the DOM degradation regressions. The default
  // renders exactly the original data-testid container; the others exercise the
  // union selector, the nested-match filter, a shared split ancestor and a
  // completely missing anchor.
  const scroll = variant === 'async'
    ? (lateScrollReady ? <div id="agent-chat-scroll-web-dom-scroll">{rows}</div> : null)
    : variant === 'empty'
      ? (firstMessageSent ? <div id="agent-chat-scroll-web-dom-scroll">{rows}</div> : null)
    : variant === 'id-only'
    ? <div id="agent-chat-scroll-web-dom-scroll">{rows}</div>
    : variant === 'nested'
      ? <div data-testid="agent-chat-scroll"><div id="agent-chat-scroll-web-dom-virtualized">{rows}</div></div>
      : variant === 'split'
        ? <><div data-testid="agent-chat-scroll">{row1}{row2}</div><div data-testid="agent-chat-scroll">{row3}{row4}</div></>
        : variant === 'none'
          ? <div>{rows}</div>
          : <div data-testid="agent-chat-scroll">{rows}</div>;
  return <main data-host-panel="s1" data-testid="agent-chat-a1">
    <h1>聊天批注测试会话</h1>
    {spacer && <div data-spacer="true" style={{ height: 120 }} />}
    {scroll}
    <Composer agentId={agentId} />
  </main>;
}
// Second host in the SAME window: its own contribute instance, chat panel and
// composer, registered after host A.
function HostBPanel() {
  return <main data-host-panel="s2">
    <h1>主机 B 测试会话</h1>
    <div data-testid="agent-chat-scroll">
      <div data-history-row-id="br1"><article data-message-id="n1" data-testid="assistant-message"><p>主机B的第一段原文，用于双主机隔离验证。</p></article></div>
      <div data-history-row-id="br2"><article data-message-id="n2" data-testid="assistant-message"><p>主机B的另一条消息，供后续批注使用。</p></article></div>
    </div>
    <Composer agentId="a1" hostId="s2" fixed={false} />
  </main>;
}
// 派单 79：真实 GoalPanel / RequirementPanel 挂载在忠实 0.22.1 AnchoredSurface 壳体内，
// 经 HostContext 走与生产一致的 useRpc/useAgent 替身链路；close 即卸载壳体（宿主关闭弹层）。
function WorkbenchHost() {
  const [goalOpen, setGoalOpen] = useState(true);
  const [reqOpen, setReqOpen] = useState(true);
  controls.reopenGoalPanel = () => setGoalOpen(true);
  controls.reopenRequirementPanel = () => setReqOpen(true);
  // 派单 169（R66）：真实无头浏览器 390 宽检查——窄视口按宿主移动端 compact 布局挂载并贴边，
  // 桌面（1200 宽）仍保持原 400 宽 AnchoredSurface 与既有几何断言。
  const narrow = typeof window !== 'undefined' && window.innerWidth <= 500;
  const workbenchLayout = narrow ? { compact: true, platform: 'web' } : layout;
  return <HostContext.Provider value="s1">
    <div data-workbench-host="true" style={{ position: 'fixed', right: narrow ? 0 : 20, left: narrow ? 0 : undefined, top: 20, display: 'flex', flexDirection: 'column', gap: 16, zIndex: 100, ...(narrow ? {} : { maxWidth: 'calc(100vw - 40px)' }) }}>
      {goalOpen && <AnchoredSurface testID="goal-shell"><GoalPanel agentId="a1" theme={theme} layout={workbenchLayout} close={() => setGoalOpen(false)} store={null} /></AnchoredSurface>}
      {reqOpen && <AnchoredSurface testID="requirement-shell"><RequirementPanel agentId="a1" theme={theme} layout={workbenchLayout} close={() => setReqOpen(false)} seed={null} /></AnchoredSurface>}
    </div>
  </HostContext.Provider>;
}
// 派单 100-C SW-1：全屏目标编辑屏（Command Center「设置会话目标」路径）真实挂载入口，
// 经与生产一致的 HostContext/useRpc/useAgent 替身链路；远程 revision 广播经 seedGoal 模拟。
function GoalEditHost() {
  return <HostContext.Provider value="s1">
    <div data-goal-edit-host="true" style={{ position: 'fixed', left: 20, top: 20, width: 480, height: 760, zIndex: 101, display: 'flex', flexDirection: 'column', background: '#fff', border: '1px solid #ddd', borderRadius: 12, boxSizing: 'border-box', overflow: 'hidden' }}>
      <GoalEditScreen theme={theme} layout={layout} params={{ agentId: 'a1' }} openScreen={() => {}} host={{ id: 's1', label: 'Test host s1' }} />
    </div>
  </HostContext.Provider>;
}
// R214：Command Center 全屏编辑屏（GoalEditScreen）桌面宽屏 + 390×844 手机真实入口——
// production GoalEditScreen 在 compact/wide 两种宿主布局下都完整铺满目标屏幕，双字段手动编辑只在此承载。
function R214GoalEditHost() {
  const narrow = typeof window !== 'undefined' && window.innerWidth <= 500;
  return <HostContext.Provider value="s1">
    <div data-testid="r214-goal-edit-host" style={{ position: 'fixed', inset: 0, zIndex: 205, display: 'flex', flexDirection: 'column', boxSizing: 'border-box', background: theme.colors.surface0, overflow: 'hidden' }}>
      <GoalEditScreen theme={theme} layout={{ compact: narrow, platform: 'web' }} params={{ agentId: 'a1' }} openScreen={() => {}} host={{ id: 's1', label: 'Test host s1' }} />
    </div>
  </HostContext.Provider>;
}
// R214：真实手机底部抽屉壳体（对齐 browser-host.jsx 的 compact PillHost bottom-sheet 样式）——
// 390×844 真实 Edge 验收生产 GoalPanel（R36 只读两按钮）新双层只读展示的长文本滚动与裁切。
function GoalDrawerHost() {
  return <HostContext.Provider value="s1">
    <div data-testid="goal-drawer-overlay" data-host-pill-popover="true" data-placement="bottom-sheet" style={{ position: 'fixed', inset: 0, zIndex: 201, display: 'flex', flexDirection: 'column', justifyContent: 'flex-end', alignItems: 'stretch', boxSizing: 'border-box' }}>
      <div data-testid="goal-drawer" data-host-bottom-sheet="true" style={{ width: '100%', maxWidth: '100%', maxHeight: '85vh', minHeight: 0, display: 'flex', flexDirection: 'column', boxSizing: 'border-box', background: theme.colors.surface0, borderTopLeftRadius: 16, borderTopRightRadius: 16, boxShadow: '0 -8px 32px rgba(0,0,0,0.24)', overflow: 'hidden' }}>
        <GoalPanel agentId="a1" theme={theme} layout={{ compact: true, platform: 'web' }} close={() => controls.unmountGoalDrawer?.()} store={null} />
      </div>
    </div>
  </HostContext.Provider>;
}
function App() {
  const [agent, setAgent] = useState('a1');
  const [hostB, setHostB] = useState(false);
  const [panelOpen, setPanelOpen] = useState(true);
  const [epoch, setEpoch] = useState(0);
  const [workbench, setWorkbench] = useState(false);
  const [goalEdit, setGoalEdit] = useState(false);
  const [r214GoalEdit, setR214GoalEdit] = useState(false);
  const [goalDrawer, setGoalDrawer] = useState(false);
  const [gallery, setGallery] = useState(false);
  controls.switchAgent = setAgent;
  // Remount the panel so the pill re-runs tagComposerPane against the current
  // scroll-anchor variant (a DOM attribute change alone never re-tags).
  // Tests change scrollVariant then immediately inspect the remounted DOM. Flush the React commit
  // synchronously so an assertion can never observe the previous panel after the remount call.
  controls.remountPanel = () => flushSync(() => setEpoch(v => v + 1));
  controls.setScrollVariant = variant => { controls.scrollVariant = variant; };
  // Closing the whole agent tab (not switching to another one) is the path that
  // used to leave the selection layer observing the document for a draft whose
  // pane no longer exists.
  controls.closePanel = () => setPanelOpen(false);
  controls.mountHostB = () => {
    if (controls.hostBMounted) return;
    controls.hostBMounted = true;
    controls.cleanupHostB = contribute(createClient('s2'));
    setHostB(true);
  };
  controls.mountWorkbench = () => setWorkbench(true);
  controls.unmountWorkbench = () => setWorkbench(false);
  controls.mountGoalEdit = () => setGoalEdit(true);
  controls.unmountGoalEdit = () => setGoalEdit(false);
  controls.mountR214GoalEdit = () => setR214GoalEdit(true);
  controls.unmountR214GoalEdit = () => setR214GoalEdit(false);
  controls.mountGoalDrawer = () => setGoalDrawer(true);
  controls.unmountGoalDrawer = () => setGoalDrawer(false);
  controls.mountGoalPillGallery = () => setGallery(true);
  controls.unmountGoalPillGallery = () => setGallery(false);
  return <>
    {gallery ? <GoalPillGallery /> : panelOpen && <AgentPanel key={`${agent}-${epoch}`} agentId={agent} />}
    {hostB && <HostBPanel />}
    {workbench && <WorkbenchHost />}
    {goalEdit && <GoalEditHost />}
    {r214GoalEdit && <R214GoalEditHost />}
    {goalDrawer && <GoalDrawerHost />}
  </>;
}
// Simulates the host streaming a reply: one text node per animation frame is
// appended to the message, exactly the per-frame mutation rhythm of streaming.
controls.stream = async (messageId, chunk, frames) => {
  const target = document.querySelector(`[data-message-id="${messageId}"] p:last-child`);
  if (!target) throw new Error('missing message ' + messageId);
  for (let frame = 0; frame < frames; frame++) {
    target.append(document.createTextNode(chunk));
    await new Promise(requestAnimationFrame);
  }
  await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame);
};
window.cleanupAnnotations = contribute(client);
createRoot(document.getElementById('root')).render(<App />);
