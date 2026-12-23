import type { SVGProps } from "react";

export interface ChoruxIconProps extends Omit<SVGProps<SVGSVGElement>, "width" | "height"> {
  size?: number;
  strokeWidth?: number;
}

function baseProps(size: number, strokeWidth: number, className?: string): SVGProps<SVGSVGElement> {
  return {
    width: size,
    height: size,
    viewBox: "0 0 18 18",
    fill: "none",
    xmlns: "http://www.w3.org/2000/svg",
    className,
    stroke: "currentColor",
    strokeWidth,
    strokeLinecap: "round",
    strokeLinejoin: "round",
    "aria-hidden": true,
  };
}

/** Minimalist OpenAI-style Dot orb: smooth circle with two balanced vertical eyes. */
export function IconDotMark({ size = 14, strokeWidth = 1.5, className, ...rest }: ChoruxIconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, className)} {...rest}>
      <circle cx="9" cy="9" r="6.15" fill="currentColor" fillOpacity="0.1" />
      <line x1="7.15" y1="7.7" x2="7.15" y2="10.1" strokeWidth="1.65" />
      <line x1="10.85" y1="7.7" x2="10.85" y2="10.1" strokeWidth="1.65" />
    </svg>
  );
}

/** Single razor-clean 4-point diamond star (zero clutter dust or secondary stars). */
export function IconCleanStar({ size = 14, strokeWidth = 1.35, className, ...rest }: ChoruxIconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, className)} {...rest}>
      <path
        d="M9 2.2C9.45 6.05 11.95 8.55 15.8 9C11.95 9.45 9.45 11.95 9 15.8C8.55 11.95 6.05 9.45 2.2 9C6.05 8.55 8.55 6.05 9 2.2Z"
        fill="currentColor"
        fillOpacity="0.22"
      />
    </svg>
  );
}

/** Three sleek vertical live-voice waveform bars (replaces phone handset). */
export function IconVoiceBars({ size = 15, strokeWidth = 1.9, className, ...rest }: ChoruxIconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, className)} {...rest}>
      <line x1="4.5" y1="6.1" x2="4.5" y2="11.9" />
      <line x1="9" y1="3.3" x2="9" y2="14.7" />
      <line x1="13.5" y1="6.1" x2="13.5" y2="11.9" />
    </svg>
  );
}

/** Symmetrically centered orbital pulse mark (balanced at 9,9). */
export function IconActivityPulse({ size = 16, strokeWidth = 1.5, className, ...rest }: ChoruxIconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, className)} {...rest}>
      <circle cx="9" cy="9" r="6.1" strokeOpacity="0.72" strokeDasharray="6.8 3.2" strokeDashoffset="1.7" />
      <circle cx="9" cy="9" r="2.2" fill="currentColor" stroke="none" />
    </svg>
  );
}

/** Minimal geometric `>_` prompt mark for Chorux tab. */
export function IconChorux({ size = 14, strokeWidth = 1.65, className, ...rest }: ChoruxIconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, className)} {...rest}>
      <path d="M4.2 5.6L7.6 9L4.2 12.4" />
      <line x1="9.6" y1="12.4" x2="13.8" y2="12.4" />
    </svg>
  );
}

/** Sleek dual-companion mark for Bots crew tab & menu option. */
export function IconBotsCrew({ size = 14, strokeWidth = 1.5, className, ...rest }: ChoruxIconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, className)} {...rest}>
      <rect x="2.6" y="4.2" width="8.6" height="8.2" rx="3.2" fill="currentColor" fillOpacity="0.14" />
      <circle cx="5.5" cy="8.3" r="0.9" fill="currentColor" stroke="none" />
      <circle cx="8.3" cy="8.3" r="0.9" fill="currentColor" stroke="none" />
      <path d="M11.8 6.4a2.7 2.7 0 0 1 3.6 2.55v1.35a2.7 2.7 0 0 1-2.7 2.7h-1.2" strokeOpacity="0.72" />
    </svg>
  );
}

/** Clean rounded globe/viewport mark for live browser button. */
export function IconBrowserGlobe({ size = 15, strokeWidth = 1.5, className, ...rest }: ChoruxIconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, className)} {...rest}>
      <circle cx="9" cy="9" r="6.35" fill="currentColor" fillOpacity="0.08" />
      <ellipse cx="9" cy="9" rx="2.9" ry="6.35" strokeOpacity="0.78" />
      <line x1="3.1" y1="9" x2="14.9" y2="9" strokeOpacity="0.72" />
    </svg>
  );
}

/** Two ultra-clean minimal horizontal slider rails with solid circular thumbs. */
export function IconSlidersMinimal({ size = 15, strokeWidth = 1.5, className, ...rest }: ChoruxIconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, className)} {...rest}>
      <line x1="3.2" y1="6.3" x2="14.8" y2="6.3" strokeOpacity="0.65" />
      <circle cx="11.1" cy="6.3" r="2.05" fill="currentColor" />
      <line x1="3.2" y1="11.7" x2="14.8" y2="11.7" strokeOpacity="0.65" />
      <circle cx="6.9" cy="11.7" r="2.05" fill="currentColor" />
    </svg>
  );
}

/** Minimal left-sidebar split pane with soft duotone fill. */
export function IconSidebarPane({ size = 15, strokeWidth = 1.45, className, ...rest }: ChoruxIconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, className)} {...rest}>
      <rect x="2.6" y="3.2" width="12.8" height="11.6" rx="2.8" />
      <rect x="3.3" y="3.9" width="3.7" height="10.2" rx="1.8" fill="currentColor" fillOpacity="0.18" stroke="none" />
      <line x1="7.2" y1="3.5" x2="7.2" y2="14.5" strokeOpacity="0.75" />
    </svg>
  );
}

/** Minimal right-canvas split pane with soft duotone fill. */
export function IconCanvasSplit({ size = 15, strokeWidth = 1.45, className, ...rest }: ChoruxIconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, className)} {...rest}>
      <rect x="2.6" y="3.2" width="12.8" height="11.6" rx="2.8" />
      <rect x="11" y="3.9" width="3.7" height="10.2" rx="1.8" fill="currentColor" fillOpacity="0.18" stroke="none" />
      <line x1="10.8" y1="3.5" x2="10.8" y2="14.5" strokeOpacity="0.75" />
    </svg>
  );
}

/** Clean minimal almond eye. */
export function IconVisibilityEye({ size = 14, strokeWidth = 1.5, className, ...rest }: ChoruxIconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, className)} {...rest}>
      <path d="M2.4 9C3.9 5.95 6.3 4.6 9 4.6C11.7 4.6 14.1 5.95 15.6 9C14.1 12.05 11.7 13.4 9 13.4C6.3 13.4 3.9 12.05 2.4 9Z" fill="currentColor" fillOpacity="0.08" />
      <circle cx="9" cy="9" r="2.15" fill="currentColor" stroke="none" />
    </svg>
  );
}

/** Clean minimal slashed eye. */
export function IconVisibilityEyeOff({ size = 14, strokeWidth = 1.5, className, ...rest }: ChoruxIconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, className)} {...rest}>
      <path d="M2.4 9C3.9 5.95 6.3 4.6 9 4.6C11.7 4.6 14.1 5.95 15.6 9C14.95 10.35 14.05 11.4 13 12.1" strokeOpacity="0.78" />
      <path d="M10.4 13.2A6.6 6.6 0 0 1 9 13.4C6.3 13.4 3.9 12.05 2.4 9" strokeOpacity="0.78" />
      <circle cx="9" cy="9" r="1.9" strokeOpacity="0.5" />
      <line x1="3.4" y1="3.4" x2="14.6" y2="14.6" />
    </svg>
  );
}

/** Sleek minimal command/keycap `⌘` icon for keyboard shortcuts. */
export function IconShortcutsKey({ size = 14, strokeWidth = 1.5, className, ...rest }: ChoruxIconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, className)} {...rest}>
      <path d="M6.8 6.8V4.95a1.85 1.85 0 1 0-1.85 1.85H6.8Z" />
      <path d="M11.2 6.8h1.85a1.85 1.85 0 1 0-1.85-1.85V6.8Z" />
      <path d="M6.8 11.2H4.95a1.85 1.85 0 1 0 1.85 1.85V11.2Z" />
      <path d="M11.2 11.2v1.85a1.85 1.85 0 1 0 1.85-1.85H11.2Z" />
      <rect x="6.8" y="6.8" width="4.4" height="4.4" rx="0.5" fill="currentColor" fillOpacity="0.14" />
    </svg>
  );
}

/** Minimalist compose squircle with diagonal pen stroke. */
export function IconNewChat({ size = 14, strokeWidth = 1.5, className, ...rest }: ChoruxIconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, className)} {...rest}>
      <path d="M8.6 3.4H5.4a2.4 2.4 0 0 0-2.4 2.4v6.8a2.4 2.4 0 0 0 2.4 2.4h6.8a2.4 2.4 0 0 0 2.4-2.4V9.4" />
      <path d="M7.6 10.4L13.7 4.3a1.45 1.45 0 0 0-2.05-2.05L5.55 8.35L5.1 10.9Z" fill="currentColor" fillOpacity="0.16" />
    </svg>
  );
}

/** Minimalist dual-circle group mark. */
export function IconGroupCrew({ size = 14, strokeWidth = 1.5, className, ...rest }: ChoruxIconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, className)} {...rest}>
      <circle cx="6.8" cy="6.6" r="2.25" fill="currentColor" fillOpacity="0.14" />
      <path d="M3 13.7a3.8 3.8 0 0 1 7.6 0" />
      <circle cx="11.9" cy="6.9" r="1.75" strokeOpacity="0.72" />
      <path d="M11.8 10.9a3.1 3.1 0 0 1 3.2 2.8" strokeOpacity="0.72" />
    </svg>
  );
}

/** Clean geometric search lens. */
export function IconSearchLens({ size = 14, strokeWidth = 1.55, className, ...rest }: ChoruxIconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, className)} {...rest}>
      <circle cx="8.1" cy="8.1" r="4.85" fill="currentColor" fillOpacity="0.08" />
      <line x1="11.65" y1="11.65" x2="14.7" y2="14.7" />
    </svg>
  );
}

/** Clean geometric minimal settings ring. */
export function IconSettingsGear({ size = 14, strokeWidth = 1.45, className, ...rest }: ChoruxIconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, className)} {...rest}>
      <circle cx="9" cy="9" r="5.1" fill="currentColor" fillOpacity="0.08" />
      <circle cx="9" cy="9" r="2.05" />
      <line x1="9" y1="2.2" x2="9" y2="3.7" />
      <line x1="9" y1="14.3" x2="9" y2="15.8" />
      <line x1="3.1" y1="5.6" x2="4.4" y2="6.35" />
      <line x1="13.6" y1="11.65" x2="14.9" y2="12.4" />
      <line x1="14.9" y1="5.6" x2="13.6" y2="6.35" />
      <line x1="4.4" y1="11.65" x2="3.1" y2="12.4" />
    </svg>
  );
}

/** Minimalist sun with soft filled core and short ticks. */
export function IconThemeSun({ size = 15, strokeWidth = 1.5, className, ...rest }: ChoruxIconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, className)} {...rest}>
      <circle cx="9" cy="9" r="3.1" fill="currentColor" fillOpacity="0.22" />
      <line x1="9" y1="2.3" x2="9" y2="3.5" />
      <line x1="9" y1="14.5" x2="9" y2="15.7" />
      <line x1="2.3" y1="9" x2="3.5" y2="9" />
      <line x1="14.5" y1="9" x2="15.7" y2="9" />
      <line x1="4.25" y1="4.25" x2="5.1" y2="5.1" />
      <line x1="12.9" y1="12.9" x2="13.75" y2="13.75" />
      <line x1="13.75" y1="4.25" x2="12.9" y2="5.1" />
      <line x1="5.1" y1="12.9" x2="4.25" y2="13.75" />
    </svg>
  );
}

/** Sleek crescent moon with soft duotone fill. */
export function IconThemeMoon({ size = 14, strokeWidth = 1.5, className, ...rest }: ChoruxIconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, className)} {...rest}>
      <path
        d="M14.3 10.65A5.85 5.85 0 0 1 7.35 3.7a5.9 5.9 0 1 0 6.95 6.95Z"
        fill="currentColor"
        fillOpacity="0.2"
      />
    </svg>
  );
}

/** Minimal rounded 2x2 grid for Tasks Board. */
export function IconTasksBoard({ size = 14, strokeWidth = 1.45, className, ...rest }: ChoruxIconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, className)} {...rest}>
      <rect x="2.9" y="2.9" width="4.9" height="4.9" rx="1.6" fill="currentColor" fillOpacity="0.14" />
      <rect x="10.2" y="2.9" width="4.9" height="4.9" rx="1.6" />
      <rect x="2.9" y="10.2" width="4.9" height="4.9" rx="1.6" />
      <rect x="10.2" y="10.2" width="4.9" height="4.9" rx="1.6" fill="currentColor" fillOpacity="0.14" />
    </svg>
  );
}

/** Minimal clock ring for Routines. */
export function IconRoutinesClock({ size = 14, strokeWidth = 1.5, className, ...rest }: ChoruxIconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, className)} {...rest}>
      <circle cx="9" cy="9" r="6.1" fill="currentColor" fillOpacity="0.08" />
      <path d="M9 5.4V9l2.4 1.65" />
    </svg>
  );
}

/** Minimal stacked layers for Made. */
export function IconMadeLayers({ size = 14, strokeWidth = 1.5, className, ...rest }: ChoruxIconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, className)} {...rest}>
      <path d="M9 3.2L15 6.5L9 9.8L3 6.5Z" fill="currentColor" fillOpacity="0.16" />
      <path d="M3.2 9.8L9 13.1L14.8 9.8" strokeOpacity="0.82" />
      <path d="M3.2 12.6L9 15.8L14.8 12.6" strokeOpacity="0.48" />
    </svg>
  );
}

/** Minimal three-bar chart for Usage. */
export function IconUsageBars({ size = 14, strokeWidth = 1.75, className, ...rest }: ChoruxIconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, className)} {...rest}>
      <line x1="4.5" y1="14.2" x2="4.5" y2="9.6" />
      <line x1="9" y1="14.2" x2="9" y2="4.2" />
      <line x1="13.5" y1="14.2" x2="13.5" y2="7.5" />
    </svg>
  );
}

/** Clean geometric plus glyph. */
export function IconPlusClean({ size = 15, strokeWidth = 1.75, className, ...rest }: ChoruxIconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, className)} {...rest}>
      <line x1="9" y1="3.6" x2="9" y2="14.4" />
      <line x1="3.6" y1="9" x2="14.4" y2="9" />
    </svg>
  );
}

/** Clean minimal paperclip glyph. */
export function IconPaperclipClean({ size = 14, strokeWidth = 1.5, className, ...rest }: ChoruxIconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, className)} {...rest}>
      <path d="M12.9 7.8L8.15 12.55a3.1 3.1 0 0 1-4.38-4.38L9.1 2.84a2.1 2.1 0 0 1 2.97 2.97L6.75 11.13a1.05 1.05 0 0 1-1.48-1.48l4.5-4.5" />
    </svg>
  );
}

/** Minimal Apple-style pill microphone glyph. */
export function IconMicClean({ size = 14, strokeWidth = 1.5, className, ...rest }: ChoruxIconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, className)} {...rest}>
      <rect x="6.55" y="2.6" width="4.9" height="8" rx="2.45" fill="currentColor" fillOpacity="0.16" />
      <path d="M4.2 8.7a4.8 4.8 0 0 0 9.6 0" />
      <line x1="9" y1="13.5" x2="9" y2="15.6" />
    </svg>
  );
}

/** Minimal muted microphone glyph. */
export function IconMicMuted({ size = 14, strokeWidth = 1.5, className, ...rest }: ChoruxIconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, className)} {...rest}>
      <path d="M6.6 5.2v2.9a2.4 2.4 0 0 0 3.7 2" strokeOpacity="0.8" />
      <path d="M11.4 8.2V5.05a2.45 2.45 0 0 0-4.3-1.6" strokeOpacity="0.8" />
      <path d="M4.2 8.7a4.8 4.8 0 0 0 7.6 3.9" strokeOpacity="0.72" />
      <line x1="9" y1="13.5" x2="9" y2="15.6" strokeOpacity="0.72" />
      <line x1="3.1" y1="3.1" x2="14.9" y2="14.9" />
    </svg>
  );
}

/** Sleek geometric upward send arrow. */
export function IconArrowSend({ size = 15, strokeWidth = 1.9, className, ...rest }: ChoruxIconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, className)} {...rest}>
      <line x1="9" y1="14.2" x2="9" y2="4.2" />
      <path d="M4.6 8.3L9 3.9l4.4 4.4" />
    </svg>
  );
}

/** Clean minimal close X mark. */
export function IconCloseClean({ size = 14, strokeWidth = 1.65, className, ...rest }: ChoruxIconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, className)} {...rest}>
      <line x1="4.7" y1="4.7" x2="13.3" y2="13.3" />
      <line x1="13.3" y1="4.7" x2="4.7" y2="13.3" />
    </svg>
  );
}

/** Minimal geometric SkyDive mark: rounded screen frame with live pointer arrow. */
export function IconSkyDive({ size = 15, strokeWidth = 1.5, className, ...rest }: ChoruxIconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, className)} {...rest}>
      <path d="M8.6 13.8H4.6a2.1 2.1 0 0 1-2.1-2.1V5.3a2.1 2.1 0 0 1 2.1-2.1h8.8a2.1 2.1 0 0 1 2.1 2.1v3.3" />
      <path
        d="M10.1 8.5L15.4 10.65L12.75 11.75L11.65 14.4L10.1 8.5Z"
        fill="currentColor"
        fillOpacity="0.22"
      />
    </svg>
  );
}

/** Clean geometric download arrow into minimalist rounded bottom tray. */
export function IconDownloadUpdate({ size = 14, strokeWidth = 1.65, className, ...rest }: ChoruxIconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, className)} {...rest}>
      <line x1="9" y1="3.1" x2="9" y2="10.9" />
      <path d="M5.75 7.95L9 11.2l3.25-3.25" />
      <path d="M3.4 12.1v1.1a1.7 1.7 0 0 0 1.7 1.7h7.8a1.7 1.7 0 0 0 1.7-1.7v-1.1" />
    </svg>
  );
}
