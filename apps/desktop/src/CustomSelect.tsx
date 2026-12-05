import { Check, ChevronDown } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { classNames } from "./util";

export interface CustomSelectOption {
  value: string;
  label: string;
  description?: string;
  disabled?: boolean;
}

interface CustomSelectProps {
  value: string;
  options: CustomSelectOption[];
  onChange: (value: string) => void;
  disabled?: boolean;
  placeholder?: string;
  ariaLabel?: string;
  className?: string;
  size?: "sm" | "md";
}

export function CustomSelect({
  value,
  options,
  onChange,
  disabled = false,
  placeholder = "Choose…",
  ariaLabel,
  className,
  size = "md",
}: CustomSelectProps) {
  const [open, setOpen] = useState(false);
  const [highlightIndex, setHighlightIndex] = useState(-1);
  const [coords, setCoords] = useState<{ left: number; top: number; width: number; placeAbove: boolean }>({
    left: 0,
    top: 0,
    width: 180,
    placeAbove: false,
  });
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const selected = options.find((opt) => opt.value === value);

  const updatePosition = () => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const menuMaxH = Math.min(264, options.length * 34 + 12);
    const spaceBelow = window.innerHeight - rect.bottom - 8;
    const spaceAbove = rect.top - 8;
    const placeAbove = spaceBelow < menuMaxH && spaceAbove > spaceBelow;
    const width = Math.max(rect.width, 160);
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
    const top = placeAbove ? Math.max(8, rect.top - 4) : Math.min(window.innerHeight - 8, rect.bottom + 4);
    setCoords({ left, top, width, placeAbove });
  };

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
    const idx = options.findIndex((o) => o.value === value && !o.disabled);
    setHighlightIndex(idx >= 0 ? idx : options.findIndex((o) => !o.disabled));
  }, [open, value, options.length]);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const handleScrollOrResize = () => updatePosition();
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
      } else if (event.key === "ArrowDown") {
        event.preventDefault();
        setHighlightIndex((prev) => {
          for (let offset = 1; offset <= options.length; offset++) {
            const candidate = (Math.max(-1, prev) + offset) % options.length;
            if (!options[candidate]?.disabled) return candidate;
          }
          return prev;
        });
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        setHighlightIndex((prev) => {
          for (let offset = 1; offset <= options.length; offset++) {
            const candidate = ((prev < 0 ? 0 : prev) - offset + options.length) % options.length;
            if (!options[candidate]?.disabled) return candidate;
          }
          return prev;
        });
      } else if (event.key === "Enter" && highlightIndex >= 0) {
        const opt = options[highlightIndex];
        if (opt && !opt.disabled) {
          event.preventDefault();
          onChange(opt.value);
          setOpen(false);
          triggerRef.current?.focus();
        }
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKey);
    window.addEventListener("resize", handleScrollOrResize);
    window.addEventListener("scroll", handleScrollOrResize, true);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKey);
      window.removeEventListener("resize", handleScrollOrResize);
      window.removeEventListener("scroll", handleScrollOrResize, true);
    };
  }, [open, options, highlightIndex, onChange]);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        aria-expanded={open}
        aria-label={ariaLabel}
        disabled={disabled}
        className={classNames("custom-select-trigger", size === "sm" && "sm", open && "open", className)}
        onClick={() => { if (!disabled) setOpen((v) => !v); }}
      >
        <span className={classNames("custom-select-value", !selected && "placeholder")}>
          {selected ? selected.label : placeholder}
        </span>
        <ChevronDown size={size === "sm" ? 12 : 13} className="custom-select-chev" aria-hidden="true" />
      </button>
      {open && createPortal(
        <div
          ref={menuRef}
          role="listbox"
          data-custom-select-menu="true"
          aria-label={ariaLabel}
          className={classNames("custom-select-menu", coords.placeAbove && "above")}
          style={{
            left: coords.left,
            top: coords.top,
            minWidth: coords.width,
            maxWidth: Math.min(360, window.innerWidth - 16),
          }}
        >
          {options.map((opt, idx) => {
            const isSelected = opt.value === value;
            const isHighlighted = idx === highlightIndex;
            return (
              <button
                key={`${opt.value}-${idx}`}
                type="button"
                role="option"
                aria-selected={isSelected}
                disabled={opt.disabled}
                className={classNames("custom-select-option", isSelected && "selected", isHighlighted && "highlighted")}
                onMouseEnter={() => { if (!opt.disabled) setHighlightIndex(idx); }}
                onClick={() => {
                  if (opt.disabled) return;
                  onChange(opt.value);
                  setOpen(false);
                }}
              >
                <span className="custom-select-option-main">
                  <span className="custom-select-option-label">{opt.label}</span>
                  {opt.description && <span className="custom-select-option-desc">{opt.description}</span>}
                </span>
                {isSelected && <Check size={12} className="custom-select-check" aria-hidden="true" />}
              </button>
            );
          })}
          {options.length === 0 && <div className="custom-select-empty">No options</div>}
        </div>,
        document.body,
      )}
    </>
  );
}
