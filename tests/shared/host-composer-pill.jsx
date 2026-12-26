import React, { createContext, useContext, useEffect, useRef, useState } from 'react';
import { Icon } from './rn-test-primitives.jsx';
import { hostPillTokensFor } from '../host-theme.mjs';

/**
 * 派单 221（R80）忠实宿主 ComposerPill / Pill 替身。
 *
 * 规格出处（Paseo 0.22.4 已装客户端 bundle，见 tests/host-theme.mjs PROVENANCE 与
 * artifacts/self-check-204/r80-pill/host-pill-contract-extracted.json）：
 * - 模块 2263 ComposerPill：icon 支持 Lucide 名称、内联 SVG 或组件（组件收到 size=14、color=foregroundMuted）；
 *   title?.trim() || label.trim() 作为 accessibilityLabel/tooltip；打开且锚定到本胶囊时 raised。
 * - 模块 2265 Pill：body flexDirection row / alignItems center / gap spacing[2] / minHeight 32 /
 *   paddingHorizontal spacing[3] / paddingVertical spacing[1] / borderRadius 2xl / borderWidth 1 /
 *   borderColor borderAccent / backgroundColor surface1（悬停·按下·raised 为 surface2）；
 *   label fontSize.sm、color foregroundMuted、单行省略；icon 容器 16×16、图标 14；
 *   pillStyle flexShrink 1 / minWidth 0 加 ComposerPill style maxWidth 160。
 *
 * 旧替身只是一个无尺寸的裸 button，既没有 32px 高度/12×4 内边距/16px 圆角/12px 字号，也没有图标，
 * 因此旧自绘待确认胶囊（手机 40px、14px/600）在测试中看不出与宿主胶囊不一致。这里逐项按真实规格绘制。
 */
export const HostComposerPillFrameContext = createContext(null);

export function HostComposerPillFrameProvider({ frame, children }) {
  return <HostComposerPillFrameContext.Provider value={frame}>{children}</HostComposerPillFrameContext.Provider>;
}

function renderIcon(icon, tokens) {
  if (typeof icon === 'string') return <Icon name={icon} size={tokens.iconSize} color={tokens.colors.foregroundMuted} />;
  if (typeof icon === 'function' || (typeof icon === 'object' && icon !== null && icon.$$typeof)) {
    const IconComponent = icon;
    return <IconComponent size={tokens.iconSize} color={tokens.colors.foregroundMuted} />;
  }
  if (icon && typeof icon === 'object' && typeof icon.svg === 'string') {
    return <span data-host-inline-svg-icon="true" style={{ display: 'inline-flex', width: tokens.iconSize, height: tokens.iconSize, color: tokens.colors.foregroundMuted }} dangerouslySetInnerHTML={{ __html: icon.svg }} />;
  }
  return null;
}

export function HostComposerPill({ icon, label, title, disabled = false, onPress, theme }) {
  const tokens = hostPillTokensFor(theme);
  const colors = tokens.colors;
  const frame = useContext(HostComposerPillFrameContext);
  const buttonRef = useRef(null);
  const [hovered, setHovered] = useState(false);
  const [pressed, setPressed] = useState(false);
  const offerAnchor = frame?.offerAnchor;
  const releaseAnchor = frame?.releaseAnchor;
  useEffect(() => {
    const element = buttonRef.current;
    if (!element || typeof offerAnchor !== 'function') return undefined;
    offerAnchor(element);
    return () => { if (typeof releaseAnchor === 'function') releaseAnchor(element); };
  }, [offerAnchor, releaseAnchor]);
  // R145-r2 D12：键盘 Escape 关闭弹层后同步解除宿主被动的悬停/按压 high-light，
  // 避免触屏/残留指针使胶囊在弹层关闭后永久停在 raised(surface2) 背景。
  useEffect(() => {
    const onKeyDown = event => {
      if (event?.key === 'Escape') { setHovered(false); setPressed(false); }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
  const resolvedTitle = typeof title === 'string' && title.trim() ? title.trim() : undefined;
  const fallback = typeof label === 'string' && label.trim() ? label.trim() : frame?.title;
  const accessibilityLabel = resolvedTitle ?? fallback ?? undefined;
  const raised = Boolean(frame?.popoverOpen && typeof frame?.isAnchoredTo === 'function' && frame.isAnchoredTo(buttonRef.current));
  const active = !disabled && (raised || hovered || pressed);
  const iconNode = icon ? (
    <span
      data-host-pill-icon="true"
      style={{ width: tokens.iconBox, height: tokens.iconBox, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0, overflow: 'hidden', pointerEvents: 'none' }}
    >
      {renderIcon(icon, tokens)}
    </span>
  ) : null;
  const labelNode = label ? (
    <span
      data-composer-pill-label="true"
      style={{ display: 'block', minWidth: 0, flexShrink: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: tokens.fontSize.sm, fontWeight: 'normal', lineHeight: 'normal', color: colors.foregroundMuted }}
    >
      {label}
    </span>
  ) : null;
  return (
    <button
      ref={buttonRef}
      type="button"
      data-host-composer-pill="true"
      data-testid={frame?.testID}
      data-host-popover-open={raised ? 'true' : undefined}
      aria-label={accessibilityLabel}
      aria-busy={false}
      aria-disabled={disabled ? true : undefined}
      disabled={disabled}
      onClick={event => {
        if (disabled) return;
        if (typeof frame?.anchorTo === 'function') frame.anchorTo(buttonRef.current);
        onPress?.(event);
      }}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => { setHovered(false); setPressed(false); }}
      onMouseDown={() => { if (!disabled) setPressed(true); }}
      onMouseUp={() => setPressed(false)}
      style={{
        boxSizing: 'border-box',
        display: 'inline-flex',
        flexDirection: 'row',
        alignItems: 'center',
        gap: tokens.spacing[2],
        minHeight: tokens.minHeight,
        paddingLeft: tokens.spacing[3],
        paddingRight: tokens.spacing[3],
        paddingTop: tokens.spacing[1],
        paddingBottom: tokens.spacing[1],
        borderRadius: tokens.borderRadius['2xl'],
        borderWidth: tokens.borderWidth[1],
        borderStyle: 'solid',
        borderColor: colors.borderAccent,
        backgroundColor: active ? colors.surface2 : colors.surface1,
        color: colors.foregroundMuted,
        maxWidth: tokens.maxWidth,
        flexShrink: 1,
        minWidth: 0,
        margin: 0,
        fontFamily: 'inherit',
        fontWeight: 'normal',
        textAlign: 'left',
        appearance: 'none',
        WebkitAppearance: 'none',
        cursor: disabled ? 'default' : 'pointer',
        opacity: disabled ? tokens.opacity[50] : 1,
        outline: 'none',
        WebkitTapHighlightColor: 'transparent',
      }}
    >
      {iconNode}
      {labelNode}
    </button>
  );
}
