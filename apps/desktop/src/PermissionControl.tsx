import { useEffect, useRef, useState } from "react";
import { Check, Eye, Flame, ShieldCheck, ShieldQuestion } from "lucide-react";
import type { PermissionMode } from "./types";
import { classNames } from "./util";

const LEVELS: Array<{
  value: PermissionMode;
  label: string;
  hint: string;
  Icon: typeof Eye;
  danger?: boolean;
}> = [
  { value: "readonly", label: "Read only", hint: "Inspect files, no writes, commands or internet.", Icon: Eye },
  { value: "ask", label: "Confirm edits", hint: "Ask before every file change, command and web request.", Icon: ShieldQuestion },
  { value: "auto", label: "Confirm risky", hint: "Confirm dangerous commands and writes outside the workspace.", Icon: ShieldCheck },
  { value: "yolo", label: "Full access", hint: "Any command, any file, full internet. No confirmations.", Icon: Flame, danger: true },
];

export function modeLabel(mode: PermissionMode): string {
  return LEVELS.find((l) => l.value === mode)?.label ?? "Confirm risky";
}

export function PermissionControl(props: { mode: PermissionMode; onChange: (mode: PermissionMode) => void }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const current = LEVELS.find((l) => l.value === props.mode) ?? LEVELS[2];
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
    <div className="permission-wrap" ref={rootRef}>
      <button
        className={classNames("permission-trigger", open && "active", current.danger && "full")}
        onClick={() => setOpen((v) => !v)}
        title="Agent permissions"
      >
        <Icon size={13} />
        <span>{current.label}</span>
      </button>

      {open && (
        <div className="permission-menu">
          <div className="permission-menu-head">Agent permissions</div>
          {LEVELS.map(({ value, label, hint, Icon: LevelIcon, danger }) => (
            <button
              key={value}
              className={classNames("permission-item", props.mode === value && "active", danger && "danger")}
              onClick={() => { setOpen(false); props.onChange(value); }}
            >
              <LevelIcon size={15} className={classNames("permission-bare", danger && "danger")} />
              <span className="permission-text">
                <b>{label}</b>
                <span>{hint}</span>
              </span>
              {props.mode === value && <Check size={13} className="permission-check" />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
