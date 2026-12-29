import React from 'react';

/**
 * 派单 158：全仓测试页面共用的 React Native Web 样式展开与真实 Lucide 图标实现（零运行时依赖）。
 *
 * 复刻 remote-workspaces-sidebar/tests/browser/host.jsx 的保真契约：
 * - react-native-web 会展开 paddingHorizontal/paddingVertical/marginHorizontal/marginVertical，
 *   并对正数 borderWidth / border*Width 补全 borderStyle:'solid'；React DOM 会直接忽略 RN 简写且
 *   无 borderStyle 时将 borderWidth 计算为 0，导致按钮贴边、边框消失。
 * - 真实宿主 Icon 渲染 Lucide 24x24 SVG（stroke="currentColor"、width/height=size、color=color），
 *   旧空 span 会导致复选框、标题图标与按钮图标在截图中完全缺失。
 */

export const flat = (style) => Array.isArray(style)
  ? Object.assign({}, ...style.filter(Boolean).map(flat))
  : typeof style === 'function'
    ? flat(style({ pressed: false, hovered: false }))
    : typeof style === 'object' && style !== null
      ? style
      : {};

export const rnStyle = (style) => {
  const source = flat(style);
  const css = {};
  const assignPair = (prefix, suffixA, suffixB, value) => {
    css[`${prefix}${suffixA}`] = value;
    css[`${prefix}${suffixB}`] = value;
  };
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (key === 'paddingHorizontal') assignPair('padding', 'Left', 'Right', value);
    else if (key === 'paddingVertical') assignPair('padding', 'Top', 'Bottom', value);
    else if (key === 'marginHorizontal') assignPair('margin', 'Left', 'Right', value);
    else if (key === 'marginVertical') assignPair('margin', 'Top', 'Bottom', value);
    else css[key] = value;
  }
  // 仅当四边 borderWidth > 0 且未显式指定 borderStyle 时补全 solid；单边同理，避免 CSS 默认 medium 给未设边画黑线。
  if (css.borderStyle === undefined && Number(css.borderWidth) > 0) css.borderStyle = 'solid';
  for (const side of ['Top', 'Right', 'Bottom', 'Left']) {
    const widthKey = `border${side}Width`;
    const styleKey = `border${side}Style`;
    if (css[styleKey] === undefined && Number(css[widthKey]) > 0) css[styleKey] = 'solid';
  }
  return css;
};

/** RN lineHeight 为绝对像素；CSS 无单位数值会被乘以 fontSize，统一转为 px。 */
export const rnTextStyle = (style) => {
  const resolved = rnStyle(style);
  return typeof resolved.lineHeight === 'number'
    ? { ...resolved, lineHeight: `${resolved.lineHeight}px` }
    : resolved;
};

/** 标准 Lucide 24x24 矢量路径（覆盖 session-workbench 全仓图标）。 */
function LucideShape({ name }) {
  switch (name) {
    case 'Square':
      return <rect width="18" height="18" x="3" y="3" rx="2" />;
    case 'CheckSquare':
    case 'SquareCheck':
      return (
        <>
          <rect width="18" height="18" x="3" y="3" rx="2" />
          <path d="m9 12 2 2 4-4" />
        </>
      );
    case 'ListChecks':
      return (
        <>
          <path d="m3 17 2 2 4-4" />
          <path d="m3 7 2 2 4-4" />
          <path d="M13 6h8" />
          <path d="M13 12h8" />
          <path d="M13 18h8" />
        </>
      );
    case 'ListX':
      return (
        <>
          <path d="M11 12H3" />
          <path d="M16 6H3" />
          <path d="M16 18H3" />
          <path d="m19 10-4 4" />
          <path d="m15 10 4 4" />
        </>
      );
    case 'Target':
      return (
        <>
          <circle cx="12" cy="12" r="10" />
          <circle cx="12" cy="12" r="6" />
          <circle cx="12" cy="12" r="2" />
        </>
      );
    case 'ClipboardList':
      return (
        <>
          <rect width="8" height="4" x="8" y="2" rx="1" ry="1" />
          <path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2" />
          <path d="M12 11h4" />
          <path d="M12 16h4" />
          <path d="M8 11h.01" />
          <path d="M8 16h.01" />
        </>
      );
    case 'ClipboardPaste':
      return (
        <>
          <path d="M15 2H9a1 1 0 0 0-1 1v2c0 .6.4 1 1 1h6c.6 0 1-.4 1-1V3c0-.6-.4-1-1-1Z" />
          <path d="M8 4H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2M16 4h2a2 2 0 0 1 2 2v2M11 14h10" />
          <path d="m17 10 4 4-4 4" />
        </>
      );
    case 'MessageSquareText':
      return (
        <>
          <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
          <path d="M13 8H7" />
          <path d="M17 12H7" />
        </>
      );
    case 'MessageSquarePlus':
      return (
        <>
          <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
          <path d="M12 7v6" />
          <path d="M9 10h6" />
        </>
      );
    case 'Pause':
      return (
        <>
          <rect x="14" y="4" width="4" height="16" rx="1" />
          <rect x="6" y="4" width="4" height="16" rx="1" />
        </>
      );
    case 'Play':
      return <polygon points="6 3 20 12 6 21 6 3" />;
    case 'Trash2':
      return (
        <>
          <path d="M3 6h18" />
          <path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" />
          <path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" />
          <line x1="10" x2="10" y1="11" y2="17" />
          <line x1="14" x2="14" y1="11" y2="17" />
        </>
      );
    case 'Lock':
      return (
        <>
          <rect width="18" height="11" x="3" y="11" rx="2" ry="2" />
          <path d="M7 11V7a5 5 0 0 1 10 0v4" />
        </>
      );
    case 'Anchor':
      return (
        <>
          <path d="M12 22V8" />
          <path d="M5 12H2a10 10 0 0 0 20 0h-3" />
          <circle cx="12" cy="5" r="3" />
        </>
      );
    case 'Pencil':
      return (
        <>
          <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
          <path d="m15 5 4 4" />
        </>
      );
    case 'Check':
      return <path d="M20 6 9 17l-5-5" />;
    case 'X':
      return (
        <>
          <path d="M18 6 6 18" />
          <path d="m6 6 12 12" />
        </>
      );
    case 'Circle':
      return <circle cx="12" cy="12" r="10" />;
    case 'CircleDot':
      return (
        <>
          <circle cx="12" cy="12" r="10" />
          <circle cx="12" cy="12" r="1" />
        </>
      );
    case 'CircleCheck':
      return (
        <>
          <circle cx="12" cy="12" r="10" />
          <path d="m9 12 2 2 4-4" />
        </>
      );
    case 'CircleX':
      return (
        <>
          <circle cx="12" cy="12" r="10" />
          <path d="m15 9-6 6" />
          <path d="m9 9 6 6" />
        </>
      );
    case 'Clock':
      return (
        <>
          <circle cx="12" cy="12" r="10" />
          <polyline points="12 6 12 12 16 14" />
        </>
      );
    case 'ChevronDown':
      return <path d="m6 9 6 6 6-6" />;
    case 'ChevronRight':
      return <path d="m9 18 6-6-6-6" />;
    case 'AlertCircle':
      return (
        <>
          <circle cx="12" cy="12" r="10" />
          <line x1="12" x2="12" y1="8" y2="12" />
          <line x1="12" x2="12.01" y1="16" y2="16" />
        </>
      );
    default:
      return (
        <>
          <rect x="4" y="4" width="16" height="16" rx="4" />
          <path d="M8 12h8" />
        </>
      );
  }
}

export function Icon({ name, size = 16, color }) {
  const pixels = typeof size === 'number' && size > 0 ? size : 16;
  return (
    <span
      data-icon={name}
      data-icon-size={pixels}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: pixels,
        height: pixels,
        flexShrink: 0,
        color: color ?? 'currentColor',
        lineHeight: 0,
      }}
    >
      <svg
        width={pixels}
        height={pixels}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <LucideShape name={name} />
      </svg>
    </span>
  );
}
