/**
 * The minimal structural DOM surface the web selection layer uses.
 *
 * Paseo forbids `/// <reference lib="dom" />`: a plugin bundle also runs on
 * native, where a DOM lib would let DOM globals leak into cross-platform code.
 * These interfaces describe only the members this plugin calls, so `tsc` keeps
 * checking the web code without giving the rest of the plugin DOM types.
 * Values are read from `globalThis` at call time (see `domGlobals`).
 */

export interface DomRectLike {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

export interface DomDataset {
  caScope?: string;
  caOwner?: string;
  caOwned?: string;
  caMarker?: string;
  [key: string]: string | undefined;
}

export interface DomStyle {
  [key: string]: string | number;
}

export interface DomNode {
  readonly nodeType: number;
  readonly parentElement: DomElement | null;
  readonly data?: string;
}

export interface DomElement extends DomNode {
  readonly parentElement: DomElement | null;
  readonly dataset: DomDataset;
  readonly style: DomStyle;
  readonly offsetWidth: number;
  readonly offsetHeight: number;
  className: string;
  textContent: string | null;
  title: string;
  value: string;
  placeholder: string;
  type: string;
  closest<T extends DomElement = DomElement>(selector: string): T | null;
  matches(selector: string): boolean;
  querySelectorAll<T extends DomElement = DomElement>(selector: string): ArrayLike<T>;
  contains(node: DomNode | null): boolean;
  append(...nodes: DomNode[]): void;
  replaceChildren(...nodes: DomNode[]): void;
  remove(): void;
  setAttribute(name: string, value: string): void;
  addEventListener(type: string, listener: (event: DomEvent) => void, capture?: boolean): void;
  removeEventListener(type: string, listener: (event: DomEvent) => void, capture?: boolean): void;
  focus(): void;
  getBoundingClientRect(): DomRectLike;
  getClientRects(): ArrayLike<DomRectLike>;
}

export interface DomRange {
  readonly startContainer: DomNode;
  readonly startOffset: number;
  readonly endContainer: DomNode;
  readonly endOffset: number;
  selectNodeContents(node: DomNode): void;
  comparePoint(node: DomNode, offset: number): number;
  setStart(node: DomNode, offset: number): void;
  setEnd(node: DomNode, offset: number): void;
  toString(): string;
  getBoundingClientRect(): DomRectLike;
  getClientRects(): ArrayLike<DomRectLike>;
}

export interface DomSelection {
  readonly isCollapsed: boolean;
  readonly rangeCount: number;
  getRangeAt(index: number): DomRange;
  removeAllRanges(): void;
}

export interface DomTreeWalker {
  nextNode(): DomNode | null;
}

export interface DomMutationRecord {
  readonly target: DomNode;
  readonly addedNodes: ArrayLike<DomNode>;
  readonly removedNodes: ArrayLike<DomNode>;
}

export interface DomObserverOptions {
  childList?: boolean;
  subtree?: boolean;
  characterData?: boolean;
  attributes?: boolean;
  attributeFilter?: readonly string[];
}

export interface DomObserver {
  observe(target: DomNode, options: DomObserverOptions): void;
  disconnect(): void;
}

export interface DomEvent {
  readonly target: unknown;
  readonly key?: string;
  readonly isComposing?: boolean;
  readonly ctrlKey?: boolean;
  readonly metaKey?: boolean;
  readonly clientX?: number;
  readonly clientY?: number;
  preventDefault(): void;
  stopImmediatePropagation(): void;
  stopPropagation(): void;
}

export interface DomDocument {
  createElement(tag: string): DomElement;
  createElementNS(namespace: string, tag: string): DomElement;
  createTreeWalker(root: DomNode, whatToShow: number, filter?: { acceptNode(node: DomNode): number }): DomTreeWalker;
  createRange(): DomRange;
  readonly head: DomElement;
  readonly body: DomElement;
  querySelectorAll<T extends DomElement = DomElement>(selector: string): ArrayLike<T>;
  addEventListener(type: string, listener: (event: DomEvent) => void, capture?: boolean): void;
  removeEventListener(type: string, listener: (event: DomEvent) => void, capture?: boolean): void;
}

export interface DomWindow {
  readonly innerWidth: number;
  readonly innerHeight: number;
  addEventListener(type: string, listener: (event: DomEvent) => void, capture?: boolean): void;
  removeEventListener(type: string, listener: (event: DomEvent) => void, capture?: boolean): void;
}

export interface DomGlobals {
  document?: DomDocument;
  window?: DomWindow;
  getSelection?: () => DomSelection | null;
  getComputedStyle?: (element: DomElement) => { readonly overflowY: string; readonly overflowX: string };
  requestAnimationFrame?: (callback: () => void) => number;
  cancelAnimationFrame?: (handle: number) => void;
  MutationObserver?: new (callback: (records: DomMutationRecord[]) => void) => DomObserver;
}

/** The browser globals, absent on native; callers guard before use. */
export const domGlobals: DomGlobals = globalThis as unknown as DomGlobals;

export const SHOW_TEXT = 4;
export const FILTER_ACCEPT = 1;
export const FILTER_REJECT = 2;

/** Structural stand-ins for `instanceof Node` / `instanceof Element`. */
export function isDomNode(value: unknown): value is DomNode {
  return typeof value === 'object' && value !== null && typeof (value as { nodeType?: unknown }).nodeType === 'number';
}

export function isDomElement(value: unknown): value is DomElement {
  return isDomNode(value) && value.nodeType === 1;
}

/** requestAnimationFrame with a timer fallback for non-browser test runs. */
export function nextFrame(callback: () => void): number {
  if (domGlobals.requestAnimationFrame) return domGlobals.requestAnimationFrame(callback);
  return setTimeout(callback, 16) as unknown as number;
}

export function cancelFrame(handle: number): void {
  if (domGlobals.cancelAnimationFrame) { domGlobals.cancelAnimationFrame(handle); return; }
  clearTimeout(handle);
}
