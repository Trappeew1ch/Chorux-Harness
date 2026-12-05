import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefCallback,
} from "react";
import { classNames } from "./util";

/* -------------------------------------------------------------------------- */
/* Sliding pill                                                               */
/* -------------------------------------------------------------------------- */

interface PillState {
  x: number;
  y: number;
  width: number;
  height: number;
  visible: boolean;
  /** Skip transform/size transition on initial reveal so the pill doesn't fly in from (0,0). */
  instant: boolean;
}

const EMPTY_PILL: PillState = {
  x: 0,
  y: 0,
  width: 0,
  height: 0,
  visible: false,
  instant: true,
};

export type SetItemRef = (key: string) => (node: HTMLElement | null) => void;

export interface SlidingPill<T extends HTMLElement = HTMLElement> {
  /** Attach to the positioned container (`.sliding-tabs`). */
  containerRef: RefCallback<T>;
  /** Attach to each tab: `ref={setItemRef(item.key)}`. */
  setItemRef: SetItemRef;
  /** Spread onto the `.sliding-pill-indicator` element. */
  pillStyle: CSSProperties;
}

/**
 * Tracks the active tab's geometry inside a container and returns a GPU-friendly
 * pill style (`translate3d` + `width`/`height` + `opacity`). Coalesces measurements
 * per animation frame and skips sliding from `(0, 0)` on the very first mount.
 */
export function useSlidingPill<T extends HTMLElement = HTMLDivElement>(
  activeKey: string | undefined,
): SlidingPill<T> {
  const containerNodeRef = useRef<T | null>(null);
  const itemsRef = useRef(new Map<string, HTMLElement>());
  const refCallbacksRef = useRef(new Map<string, (node: HTMLElement | null) => void>());
  const observerRef = useRef<ResizeObserver | null>(null);
  const frameRef = useRef<number | null>(null);
  const unlockTimerRef = useRef<number | null>(null);
  const activeKeyRef = useRef<string | undefined>(activeKey);
  const wasVisibleRef = useRef(false);
  const [containerEl, setContainerEl] = useState<T | null>(null);
  const [pill, setPill] = useState<PillState>(EMPTY_PILL);

  const measure = useCallback(() => {
    const container = containerNodeRef.current;
    const key = activeKeyRef.current;
    const item = container && key ? itemsRef.current.get(key) : undefined;

    if (!container || !item) {
      wasVisibleRef.current = false;
      setPill((prev) => (prev.visible ? { ...prev, visible: false, instant: true } : prev));
      return;
    }

    const width = item.offsetWidth;
    const height = item.offsetHeight;
    if (width === 0 || height === 0) {
      wasVisibleRef.current = false;
      setPill((prev) => (prev.visible ? { ...prev, visible: false, instant: true } : prev));
      return;
    }

    const x = item.offsetLeft;
    const y = item.offsetTop;
    const firstReveal = !wasVisibleRef.current;
    wasVisibleRef.current = true;

    setPill((prev) =>
      prev.visible &&
      prev.x === x &&
      prev.y === y &&
      prev.width === width &&
      prev.height === height &&
      prev.instant === firstReveal
        ? prev
        : { x, y, width, height, visible: true, instant: firstReveal },
    );

    if (firstReveal) {
      if (unlockTimerRef.current !== null) cancelAnimationFrame(unlockTimerRef.current);
      unlockTimerRef.current = requestAnimationFrame(() => {
        unlockTimerRef.current = null;
        setPill((prev) => (prev.visible && prev.instant ? { ...prev, instant: false } : prev));
      });
    }
  }, []);

  const scheduleMeasure = useCallback(() => {
    if (frameRef.current !== null) return;
    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = null;
      measure();
    });
  }, [measure]);

  const containerRef = useCallback<RefCallback<T>>(
    (node) => {
      if (containerNodeRef.current === node) return;
      containerNodeRef.current = node;
      if (!node) {
        wasVisibleRef.current = false;
        setPill(EMPTY_PILL);
      }
      setContainerEl(node);
    },
    [],
  );

  const setItemRef = useCallback<SetItemRef>(
    (key) => {
      const cache = refCallbacksRef.current;
      const cached = cache.get(key);
      if (cached) return cached;

      const callback = (node: HTMLElement | null) => {
        const items = itemsRef.current;
        const previous = items.get(key);
        if (previous && previous !== node) observerRef.current?.unobserve(previous);

        if (node) {
          items.set(key, node);
          observerRef.current?.observe(node);
        } else {
          items.delete(key);
        }
        scheduleMeasure();
      };

      cache.set(key, callback);
      return callback;
    },
    [scheduleMeasure],
  );

  useLayoutEffect(() => {
    activeKeyRef.current = activeKey;
    measure();
  }, [activeKey, containerEl, measure]);

  useLayoutEffect(() => {
    if (!containerEl) return;

    const observer = typeof ResizeObserver !== "undefined"
      ? new ResizeObserver(() => scheduleMeasure())
      : null;
    observerRef.current = observer;
    observer?.observe(containerEl);
    itemsRef.current.forEach((node) => observer?.observe(node));
    window.addEventListener("resize", scheduleMeasure);
    measure();

    return () => {
      window.removeEventListener("resize", scheduleMeasure);
      observer?.disconnect();
      observerRef.current = null;
    };
  }, [containerEl, measure, scheduleMeasure]);

  useEffect(
    () => () => {
      if (frameRef.current !== null) {
        cancelAnimationFrame(frameRef.current);
        frameRef.current = null;
      }
      if (unlockTimerRef.current !== null) {
        cancelAnimationFrame(unlockTimerRef.current);
        unlockTimerRef.current = null;
      }
    },
    [],
  );

  const pillStyle = useMemo<CSSProperties>(
    () => ({
      transform: `translate3d(${pill.x}px, ${pill.y}px, 0)`,
      width: pill.width,
      height: pill.height,
      opacity: pill.visible ? 1 : 0,
      ...(pill.instant ? { transition: "opacity var(--m-in) ease" } : {}),
    }),
    [pill],
  );

  return { containerRef, setItemRef, pillStyle };
}

/* -------------------------------------------------------------------------- */
/* SlidingTabList                                                             */
/* -------------------------------------------------------------------------- */

export interface SlidingTabItem {
  key: string;
  label: ReactNode;
  icon?: ReactNode;
  badge?: ReactNode;
  title?: string;
  disabled?: boolean;
}

export interface SlidingTabListProps {
  items: readonly SlidingTabItem[];
  activeKey: string | undefined;
  onChange: (key: string) => void;
  ariaLabel?: string;
  className?: string;
  tabClassName?: string;
  indicatorClassName?: string;
  role?: "tablist" | "group";
}

/** Segmented tab strip with a single sliding pill indicator behind the active item. */
export function SlidingTabList({
  items,
  activeKey,
  onChange,
  ariaLabel,
  className,
  tabClassName,
  indicatorClassName,
  role = "tablist",
}: SlidingTabListProps) {
  const { containerRef, setItemRef, pillStyle } = useSlidingPill(activeKey);
  const buttonRefs = useRef(new Map<string, HTMLButtonElement>());
  const isTablist = role === "tablist";

  return (
    <div
      ref={containerRef}
      className={classNames("sliding-tabs", className)}
      role={role}
      aria-label={ariaLabel}
    >
      <span
        className={classNames("sliding-pill-indicator", indicatorClassName)}
        style={pillStyle}
        aria-hidden="true"
      />
      {items.map((item, idx) => {
        const active = item.key === activeKey;
        return (
          <button
            key={item.key}
            ref={(node) => {
              setItemRef(item.key)(node);
              if (node) buttonRefs.current.set(item.key, node);
              else buttonRefs.current.delete(item.key);
            }}
            type="button"
            role={isTablist ? "tab" : undefined}
            className={classNames("sliding-tab", tabClassName, active && "active")}
            aria-selected={isTablist ? active : undefined}
            aria-pressed={!isTablist ? active : undefined}
            tabIndex={isTablist && !active ? -1 : 0}
            title={item.title}
            disabled={item.disabled}
            onClick={() => {
              if (!active) onChange(item.key);
            }}
            onKeyDown={(event) => {
              if (!isTablist || items.length < 2) return;
              const enabled = items.filter((entry) => !entry.disabled);
              const pos = enabled.findIndex((entry) => entry.key === item.key);
              if (pos < 0) return;
              const nextKey = event.key === "ArrowRight"
                ? enabled[(pos + 1) % enabled.length]?.key
                : event.key === "ArrowLeft"
                  ? enabled[(pos - 1 + enabled.length) % enabled.length]?.key
                  : event.key === "Home"
                    ? enabled[0]?.key
                    : event.key === "End"
                      ? enabled[enabled.length - 1]?.key
                      : undefined;
              if (!nextKey || nextKey === activeKey) return;
              event.preventDefault();
              onChange(nextKey);
              buttonRefs.current.get(nextKey)?.focus();
            }}
          >
            {item.icon}
            <span>{item.label}</span>
            {item.badge}
          </button>
        );
      })}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* AnimatedView                                                               */
/* -------------------------------------------------------------------------- */

export interface AnimatedViewProps {
  /** Changing this remounts the subtree and replays the `.morph-enter` transition. */
  viewKey: string;
  children?: ReactNode;
  className?: string;
}

/** Wrapper that softly morphs content in whenever `viewKey` changes. */
export function AnimatedView({ viewKey, children, className }: AnimatedViewProps) {
  return (
    <div key={viewKey} className={classNames("morph-enter", className)}>
      {children}
    </div>
  );
}
