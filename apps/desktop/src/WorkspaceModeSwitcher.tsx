import { useEffect, useRef, useState } from "react";
import { Check, ChevronDown } from "lucide-react";
import { IconBotsCrew, IconChorux, IconDotMark } from "./ChoruxIcons";
import { useSlidingPill } from "./MotionPrimitives";
import { classNames } from "./util";

export type WorkspaceMode = "harness" | "bots" | "dot";
export type BotsSubMode = "dot" | "bots";

interface Props {
  mode: WorkspaceMode;
  preferredBotMode: BotsSubMode;
  activeJobsCount?: number;
  compact?: boolean;
  onChange: (mode: WorkspaceMode) => void;
}

export function WorkspaceModeSwitcher({
  mode,
  preferredBotMode,
  activeJobsCount = 0,
  compact = false,
  onChange,
}: Props) {
  const [menuOpen, setMenuOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const pillKey = mode === "harness" ? "harness" : "agent";
  const pill = useSlidingPill(pillKey);

  const inAgent = mode === "dot" || mode === "bots";
  const shownSubMode: BotsSubMode = inAgent ? mode : preferredBotMode;

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenuOpen(false);
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [menuOpen]);

  function selectSubMode(next: BotsSubMode) {
    setMenuOpen(false);
    onChange(next);
  }

  return (
    <div className={classNames("workspace-mode-wrap", compact && "is-compact")} ref={rootRef}>
      <div className="workspace-mode" role="group" aria-label="Workspace mode" ref={pill.containerRef}>
        <button
          type="button"
          ref={pill.setItemRef("harness")}
          className={classNames("workspace-mode-btn", mode === "harness" && "active")}
          onClick={() => {
            setMenuOpen(false);
            onChange("harness");
          }}
          aria-pressed={mode === "harness"}
          title="Chorux: ordinary coding chats & Canvas"
        >
          <IconChorux size={compact ? 14 : 15} />
          <span>Chorux</span>
        </button>

        <div
          ref={pill.setItemRef("agent")}
          className={classNames("workspace-mode-split", inAgent && "active", menuOpen && "menu-open")}
        >
          <button
            type="button"
            className={classNames("workspace-mode-btn workspace-mode-split-main", inAgent && "active")}
            onClick={() => {
              if (inAgent) {
                setMenuOpen((v) => !v);
              } else {
                setMenuOpen(false);
                onChange(preferredBotMode);
              }
            }}
            aria-pressed={inAgent}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            title={
              shownSubMode === "dot"
                ? "Dot: single personal orchestrator chat · click again to switch to Bots"
                : "Bots: full crew & boards · click again to switch to Dot"
            }
          >
            {shownSubMode === "dot"
              ? <IconDotMark size={compact ? 14 : 15} />
              : <IconBotsCrew size={compact ? 14 : 15} />}
            <span>{shownSubMode === "dot" ? "Dot" : "Bots"}</span>
            {activeJobsCount > 0 && (
              <span
                className="workspace-mode-live-dot"
                aria-label={`${activeJobsCount} background tasks running`}
              />
            )}
          </button>
          <button
            type="button"
            className={classNames("workspace-mode-chevron", inAgent && "active")}
            onClick={(e) => {
              e.stopPropagation();
              setMenuOpen((v) => !v);
            }}
            aria-label="Choose Dot or Bots mode"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
          >
            <ChevronDown size={11} />
          </button>
        </div>

        <span
          className="sliding-pill-indicator workspace-mode-indicator"
          style={pill.pillStyle}
          aria-hidden="true"
        />
      </div>

      {menuOpen && (
        <div className="workspace-mode-popover morph-enter" role="menu" aria-label="Agent view mode">
          <button
            type="button"
            role="menuitemradio"
            aria-checked={mode === "dot"}
            className={classNames("workspace-mode-option", mode === "dot" && "selected")}
            onClick={() => selectSubMode("dot")}
          >
            <span className="workspace-mode-option-icon dot">
              <IconDotMark size={15} />
            </span>
            <span className="workspace-mode-option-text">
              <strong>Dot</strong>
              <small>Личный оркестратор · один диалог</small>
            </span>
            {mode === "dot" && <Check size={13} className="workspace-mode-option-check" />}
          </button>

          <button
            type="button"
            role="menuitemradio"
            aria-checked={mode === "bots"}
            className={classNames("workspace-mode-option", mode === "bots" && "selected")}
            onClick={() => selectSubMode("bots")}
          >
            <span className="workspace-mode-option-icon bots">
              <IconBotsCrew size={15} />
            </span>
            <span className="workspace-mode-option-text">
              <strong>Bots</strong>
              <small>Команда ботов · комнаты и доски</small>
            </span>
            {mode === "bots" && <Check size={13} className="workspace-mode-option-check" />}
          </button>
        </div>
      )}
    </div>
  );
}
