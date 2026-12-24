import React, { useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import contribute from '../index.client.tsx';
import { controls, client, PillHost, theme, layout } from 'browser-test-host';

/**
 * R80（派单 221）真实无头浏览器夹具：挂载统一入口 contribute 注册的全部真实胶囊组件
 * （待确认/目标/需求/批注），由忠实宿主 PillHost + HostComposerPill 按注册顺序渲染在横向轨道中。
 * 轨道几何对齐宿主 0.22.4 ComposerTrackBar：外层左右 padding16、trackViewport 宽 100% 最大 820、
 * 横向滚动容器（不自动滚动）、track flexDirection row + alignItems center + gap4，子项不折行。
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
      data-testid="r80-stage"
      style={{
        minHeight: '100vh', width: '100%', maxWidth: '100%', overflowX: 'hidden', boxSizing: 'border-box', display: 'flex', flexDirection: 'column', justifyContent: 'flex-end',
        padding: compact ? '20px 16px 24px' : '28px 16px 32px',
        background: theme.colors.surface0, color: theme.colors.foreground,
        fontFamily: 'system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif',
      }}
    >
      <div style={{ width: '100%', maxWidth: 820, margin: '0 auto', minWidth: 0 }}>
        <div
          data-testid="r80-caption"
          style={{ marginBottom: 10, color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: '16px' }}
        >
          会话工作台 · 顶栏胶囊（R80 真实组件 / 忠实宿主 Pill）
        </div>
        <div
          data-testid="r80-composer-surface"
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

window.cleanupR80 = contribute(client);
createRoot(document.getElementById('root')).render(<App />);
