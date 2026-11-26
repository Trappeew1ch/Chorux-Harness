// Vite inlines these as raw markup; every icon is a 24×24 SVG using currentColor
// unless its name ends in -color (brand colours baked in).
const modules = import.meta.glob("../assets/icons/*.svg", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

const RAW: Record<string, string> = {};
for (const [path, svg] of Object.entries(modules)) {
  const key = path.split("/").pop()!.replace(/\.svg$/, "");
  RAW[key] = svg;
}

export interface BrandIcon {
  /** Mono variants (currentColor) can be tinted; colour variants cannot. */
  mono: boolean;
  markup: string;
}

const cache = new Map<string, BrandIcon | null>();

/** Returns the icon for a provider id, or null when we have no logo for it. */
export function brandIcon(id: string): BrandIcon | null {
  if (cache.has(id)) return cache.get(id)!;

  const candidates = [`${id}-color`, id];
  let result: BrandIcon | null = null;
  for (const name of candidates) {
    const markup = RAW[name];
    if (markup) {
      result = { mono: name.endsWith("-color") === false, markup };
      break;
    }
  }
  cache.set(id, result);
  return result;
}

/** Normalises the raw SVG: fixed size, no title noise, currentColor when mono. */
export function svgMarkup(markup: string, size: number): string {
  return markup
    .replace(/<title>[\s\S]*?<\/title>/g, "")
    .replace(/width="1em"/g, `width="${size}"`)
    .replace(/height="1em"/g, `height="${size}"`)
    .replace(/style="[^"]*"/g, "")
    .replace(/<svg /, `<svg aria-hidden="true" focusable="false" `);
}
