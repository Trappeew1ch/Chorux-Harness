import { useEffect, useState } from "react";
import { ArrowLeft, ArrowRight, Expand, X } from "lucide-react";

/** One image to inspect in the lightbox. */
export interface LightboxImage {
  src: string;
  label?: string;
  /** Absolute file path when the src is served by Chorux (used by "Open in Canvas"). */
  path?: string;
}

/**
 * Fullscreen image viewer with a dimmed backdrop. Rendered as a sibling of the
 * app root so it covers the window instead of opening inside the Canvas pane.
 */
export function ImageLightbox(props: {
  images: LightboxImage[];
  index: number;
  onClose: () => void;
  onOpenFile?: (path: string) => void;
}) {
  const [index, setIndex] = useState(Math.min(Math.max(props.index, 0), props.images.length - 1));
  const total = props.images.length;
  const image = props.images[index];

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") props.onClose();
      if (total < 2) return;
      if (event.key === "ArrowLeft") setIndex((i) => (i - 1 + total) % total);
      if (event.key === "ArrowRight") setIndex((i) => (i + 1) % total);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [props.onClose, total]);

  if (!image) return null;

  return (
    <div className="lightbox-backdrop" role="dialog" aria-modal="true" aria-label="Image preview"
      onClick={(event) => { if (event.target === event.currentTarget) props.onClose(); }}>
      <div className="lightbox-topbar" onClick={(e) => e.stopPropagation()}>
        <span className="lightbox-title">{image.label ?? "Screenshot"}</span>
        {total > 1 && <span className="lightbox-count">{index + 1}/{total}</span>}
        <span className="lightbox-actions">
          {props.onOpenFile && image.path && (
            <button className="icon-btn" title="Open in Canvas" aria-label="Open in Canvas"
              onClick={() => props.onOpenFile!(image.path!)}>
              <Expand size={14} />
            </button>
          )}
          <button className="icon-btn" title="Close (Esc)" aria-label="Close" onClick={props.onClose}>
            <X size={16} />
          </button>
        </span>
      </div>
      <img className="lightbox-image" src={image.src} alt={image.label ?? "Screenshot"} onClick={(e) => e.stopPropagation()} />
      {total > 1 && (
        <>
          <button className="lightbox-nav prev" aria-label="Previous image" onClick={(e) => { e.stopPropagation(); setIndex((i) => (i - 1 + total) % total); }}>
            <ArrowLeft size={18} />
          </button>
          <button className="lightbox-nav next" aria-label="Next image" onClick={(e) => { e.stopPropagation(); setIndex((i) => (i + 1) % total); }}>
            <ArrowRight size={18} />
          </button>
        </>
      )}
    </div>
  );
}
