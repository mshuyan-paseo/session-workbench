import React, { useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import contribute from '../index.client.tsx';
import { controls, client, PillHost, theme, layout } from 'browser-test-host';

/**
 * R81（派单 223）真实无头浏览器夹具：挂载统一入口 contribute 注册的全部真实胶囊组件
 * （待确认/批注/目标停下位/需求/目标末位），由忠实宿主 PillHost + HostComposerPill 按注册顺序渲染在横向轨道中。
 * 轨道几何对齐宿主 0.22.4 ComposerTrackBar：外层左右 padding16、trackViewport 宽 100% 最大 820、
 * 横向滚动容器（不自动滚动）、track flexDirection row + alignItems center + gap4，子项不折行。
 *
 * 与 R80 夹具的差异：同一 pane 内含一个真实可选区聊天区（[data-testid="agent-chat-scroll"] +
 * article[data-message-id="m1"]），供 tagComposerPane 把祖先 pane 标记为批注作用域，
 * 从而在真实 Chromium 中验证：空草稿时批注根 View 脱离排版但仍被标记、选区右键批注保存后出现
 * 真实 [data-ca-marker] 与「批注 · 1」胶囊、删除草稿后胶囊隐藏且根 View 重回脱离排版状态。
 */
function useFixtureRevision() {
  return useSyncExternalStore(
    listener => { controls.listeners.add(listener); return () => controls.listeners.delete(listener); },
    () => controls.revision,
  );
}

function App() {
  useFixtureRevision();
  const compact = Boolean(layout.compact);
  return (
    <div
      data-testid="r81-stage"
      style={{
        minHeight: '100vh', width: '100%', maxWidth: '100%', overflowX: 'hidden', boxSizing: 'border-box', display: 'flex', flexDirection: 'column', justifyContent: 'flex-end',
        padding: compact ? '20px 16px 24px' : '28px 16px 32px',
        background: theme.colors.surface0, color: theme.colors.foreground,
        fontFamily: 'system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif',
      }}
    >
      <div data-testid="r81-pane" style={{ width: '100%', maxWidth: 820, margin: '0 auto', minWidth: 0 }}>
        <div
          data-testid="agent-chat-scroll"
          style={{ boxSizing: 'border-box', width: '100%', marginBottom: 14, padding: compact ? '10px 12px' : '14px 16px', borderRadius: 14, border: `1px solid ${theme.colors.border}`, background: theme.colors.surface1 }}
        >
          <div data-history-row-id="r1">
            <article
              data-message-id="m1"
              data-testid="assistant-message"
              style={{ margin: 0, color: theme.colors.foreground, fontSize: 14, lineHeight: '24px', background: theme.colors.surface1 }}
            >
              <p style={{ margin: 0 }}>这里是 R81 批注选区验证文本，用于确认空 View 脱离排版后批注仍可标记。</p>
            </article>
          </div>
        </div>
        <div
          data-testid="r81-caption"
          style={{ marginBottom: 10, color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: '16px' }}
        >
          会话工作台 · 顶栏胶囊（R81 按是否要用户操作、是否常看重排 / 真实组件 / 忠实宿主 Pill）
        </div>
        <div
          data-testid="r81-composer-surface"
          style={{
            boxSizing: 'border-box', padding: '12px 0', borderRadius: 14,
            border: `1px solid ${theme.colors.border}`, background: theme.colors.surface0,
          }}
        >
          <div
            data-testid="composer-track-viewport"
            style={{ boxSizing: 'border-box', width: '100%', maxWidth: 820, minWidth: 0, flexGrow: 0, flexShrink: 1 }}
          >
            <div
              data-testid="composer-track-scroll"
              style={{ boxSizing: 'border-box', width: '100%', maxWidth: '100%', overflowX: 'auto', overflowY: 'hidden', alignSelf: 'flex-start' }}
            >
              <div
                data-testid="composer-track"
                style={{ boxSizing: 'border-box', display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 4, width: 'max-content' }}
              >
                <PillHost agentId="a1" hostId="s1" />
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

window.cleanupR81 = contribute(client);
createRoot(document.getElementById('root')).render(<App />);
