import { brandIcon, svgMarkup } from "./brandIcons";

interface Props {
  id: string;
  size?: number;
  /** Dims mono marks so a grid of logos reads as one set. */
  muted?: boolean;
}

/**
 * A provider logo from @lobehub/icons-static-svg (MIT). Colour variants keep
 * their brand colours; mono variants inherit currentColor.
 */
export function ProviderLogo({ id, size = 18, muted = false }: Props) {
  const icon = brandIcon(id);
  if (!icon) return null;

  return (
    <span
      className="brand-logo"
      style={{
        width: size,
        height: size,
        color: muted ? "var(--ink-2)" : undefined,
        opacity: muted && icon.mono ? 0.82 : 1,
      }}
      dangerouslySetInnerHTML={{ __html: svgMarkup(icon.markup, size) }}
    />
  );
}

export function hasLogo(id: string): boolean {
  return brandIcon(id) !== null;
}
