import { useEffect, useState } from "react";
import { ArrowLeft, ArrowRight, Expand, ImageOff, X } from "lucide-react";
import { fileRawUrl } from "./api";

/** One image to inspect in the lightbox. */
export interface LightboxImage {
  src: string;
  label?: string;
  /** Absolute file path when the src is served by Chorux (used by "Open in Canvas"). */
  path?: string;
  /** Fallback URL (e.g. `/api/file/raw?path=...&session=...`) when the primary attachment URL returns 404. */
  fallbackSrc?: string;
  mediaType?: string;
}

/** Resolves a safe local fallback URL for a lightbox image without rewriting remote/data URLs. */
export function resolveLightboxFallback(
  image: Pick<LightboxImage, "src" | "fallbackSrc" | "path"> | undefined,
  sessionId?: string,
): string | undefined {
  if (!image) return undefined;
  if (image.fallbackSrc) return image.fallbackSrc;
  const candidate = image.path;
  if (!candidate || /^https?:\/\//i.test(candidate) || candidate.startsWith("data:")) return undefined;
  return fileRawUrl(candidate, sessionId);
}

/**
 * Fullscreen image viewer with a dimmed backdrop. Rendered as a sibling of the
 * app root so it covers the window instead of opening inside the Canvas pane.
 */
export function ImageLightbox(props: {
  images: LightboxImage[];
  index: number;
  sessionId?: string;
  onClose: () => void;
  onOpenFile?: (path: string) => void;
}) {
  const [index, setIndex] = useState(Math.min(Math.max(props.index, 0), Math.max(0, props.images.length - 1)));
  const [triedFallback, setTriedFallback] = useState(false);
  const [failed, setFailed] = useState(false);
  const total = props.images.length;
  const image = props.images[index];
  const fallbackSrc = resolveLightboxFallback(image, props.sessionId);

  useEffect(() => {
    setIndex(Math.min(Math.max(props.index, 0), Math.max(0, total - 1)));
  }, [props.index, total]);

  useEffect(() => {
    setTriedFallback(false);
    setFailed(false);
  }, [index, image?.src, fallbackSrc]);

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
  const activeSrc = triedFallback && fallbackSrc ? fallbackSrc : image.src;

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
      {failed ? (
        <div className="lightbox-missing" onClick={(e) => e.stopPropagation()}>
          <ImageOff size={28} />
          <span>Image unavailable</span>
          {image.label && <small>{image.label}</small>}
        </div>
      ) : (
        <img
          key={`${index}:${activeSrc}`}
          className="lightbox-image"
          src={activeSrc}
          alt={image.label ?? "Screenshot"}
          onClick={(e) => e.stopPropagation()}
          onError={() => {
            if (!triedFallback && fallbackSrc && fallbackSrc !== activeSrc) {
              setTriedFallback(true);
            } else {
              setFailed(true);
            }
          }}
        />
      )}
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
