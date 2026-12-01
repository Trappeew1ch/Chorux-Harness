import { useEffect, useRef, useState } from "react";
import { Check, Hammer, MessagesSquare } from "lucide-react";
import type { SessionMode } from "./types";
import { classNames } from "./util";

const MODES: Array<{
  value: SessionMode;
  label: string;
  hint: string;
  Icon: typeof Hammer;
}> = [
  { value: "chat", label: "Chat", hint: "Talk, plan, research & quick answers. Reads context, never edits files.", Icon: MessagesSquare },
  { value: "build", label: "Build", hint: "Full agent: code, motion videos, strategies, automations, browser & commands.", Icon: Hammer },
];

export function ModeControl(props: { mode: SessionMode; onChange: (mode: SessionMode) => void }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const current = MODES.find((m) => m.value === props.mode) ?? MODES[0];
  const Icon = current.Icon;

  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const timer = setTimeout(() => document.addEventListener("mousedown", close), 0);
    return () => { clearTimeout(timer); document.removeEventListener("mousedown", close); };
  }, [open]);

  return (
    <div className="mode-wrap" ref={rootRef}>
      <button
        className={classNames("mode-trigger", open && "active", current.value === "chat" && "chat")}
        onClick={() => setOpen((v) => !v)}
        title="Chat or Build (⌘.)"
        aria-label={`Mode: ${current.label}`}
      >
        <Icon size={13} />
        <span>{current.label}</span>
      </button>

      {open && (
        <div className="mode-menu">
          <div className="mode-menu-head">How Chorux should respond</div>
          {MODES.map(({ value, label, hint, Icon: ModeIcon }) => (
            <button
              key={value}
              className={classNames("mode-item", props.mode === value && "active")}
              onClick={() => { setOpen(false); props.onChange(value); }}
            >
              <ModeIcon size={15} className="mode-bare" />
              <span className="mode-text">
                <b>{label}</b>
                <span>{hint}</span>
              </span>
              {props.mode === value && <Check size={13} className="mode-check" />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
