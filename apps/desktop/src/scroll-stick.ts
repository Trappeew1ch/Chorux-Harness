export interface ScrollMetrics {
  top: number;
  height: number;
  clientHeight: number;
}

export interface ResolveScrollStickInput {
  wasStuck: boolean;
  prev: ScrollMetrics;
  next: ScrollMetrics;
  inProgrammatic: boolean;
  recentUserUp: boolean;
  threshold?: number;
}

export interface ResolveScrollStickResult {
  stick: boolean;
  rePin: boolean;
  scrolledUpByUser: boolean;
}

export function readScrollMetrics(el: {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}): ScrollMetrics {
  return {
    top: el.scrollTop,
    height: el.scrollHeight,
    clientHeight: el.clientHeight,
  };
}

export function computeBottomScrollTop(el: {
  scrollHeight: number;
  clientHeight: number;
}): number {
  return Math.max(0, el.scrollHeight - el.clientHeight);
}

/**
 * Resolves whether a scrollable transcript should stay pinned to the bottom.
 * WebKit/WKWebView fires `onScroll` with decreased `scrollTop` whenever content
 * shrinks (e.g., collapsing live tool cards) or viewport `clientHeight` changes;
 * this distinguishes layout clamping from explicit upward user intent.
 */
export function resolveScrollStick(input: ResolveScrollStickInput): ResolveScrollStickResult {
  const { wasStuck, prev, next, inProgrammatic, recentUserUp } = input;
  const threshold = input.threshold ?? 48;
  const distFromBottom = Math.max(0, next.height - next.top - next.clientHeight);
  const heightChanged = next.height !== prev.height || next.clientHeight !== prev.clientHeight;
  const topDecreased = next.top < prev.top - 1;

  if (wasStuck && !recentUserUp && (inProgrammatic || heightChanged || distFromBottom <= 4)) {
    return {
      stick: true,
      rePin: distFromBottom > 1,
      scrolledUpByUser: false,
    };
  }

  const scrolledUpByUser = topDecreased && (recentUserUp || (!heightChanged && distFromBottom > 8));
  const atBottom = distFromBottom < threshold && !scrolledUpByUser;
  return {
    stick: atBottom,
    rePin: false,
    scrolledUpByUser,
  };
}

export function isScrollbarPointerDown(e: {
  clientX: number;
  currentTarget: { getBoundingClientRect(): { right: number } };
}): boolean {
  const rect = e.currentTarget.getBoundingClientRect();
  return e.clientX >= rect.right - 18 && e.clientX <= rect.right;
}

export function isUpwardScrollKey(key: string): boolean {
  return key === "ArrowUp" || key === "PageUp" || key === "Home";
}
