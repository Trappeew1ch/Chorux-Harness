import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createServer } from "vite";

const vite = await createServer({ server: { middlewareMode: true, watch: null, ws: false }, appType: "custom" });
try {
  const { render, pageMetadata, SITE_PATHS, LANGS, localePath, SITE_URL } = await vite.ssrLoadModule("/src/entry.server.tsx");
  const template = await readFile("dist/index.html", "utf8");
  const localizedPaths = LANGS.flatMap(({ id }) => SITE_PATHS.map((path) => localePath(id, path)));
  const paths = new Set(["/", ...localizedPaths, ...SITE_PATHS.slice(1)]);
  const canonical = new Set(["/", ...localizedPaths.filter((path) => !path.endsWith("/docs/"))]);
  const escape = (value) => value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  for (const path of paths) {
    const { language, title, description, url, alternates } = pageMetadata(path);
    const head = [
      `<title>${escape(title)}</title>`,
      `<meta name="description" content="${escape(description)}">`,
      `<meta property="og:title" content="${escape(title)}">`,
      `<meta property="og:description" content="${escape(description)}">`,
      `<meta property="og:url" content="${escape(url)}">`,
      `<meta property="og:image" content="${new URL("chorux-workspace.png", SITE_URL).href}">`,
      `<link rel="canonical" href="${escape(url)}">`,
      ...alternates.map(({ lang, url }) => `<link rel="alternate" hreflang="${lang}" href="${escape(url)}">`),
    ].join("\n    ");
    const html = template
      .replace('<html lang="en">', `<html lang="${language}">`)
      .replace("<title>Chorux</title>", head)
      .replace('<div id="root"></div>', () => `<div id="root" data-prerendered="true">${render(path)}</div>`);
    const file = join("dist", path, "index.html");
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, html);
  }

  const sitemap = [...canonical].map((path) => `  <url><loc>${escape(pageMetadata(path).url)}</loc></url>`).join("\n");
  await writeFile("dist/sitemap.xml", `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${sitemap}\n</urlset>\n`);
  await writeFile("dist/robots.txt", `User-agent: *\nAllow: /\nSitemap: ${new URL("sitemap.xml", SITE_URL).href}\n`);
  await writeFile("dist/404.html", template.replace('<title>Chorux</title>', '<title>Chorux</title><meta name="robots" content="noindex">'));
  await cp("src/data/measurements", "dist/benchmarks", { recursive: true });
  console.log(`Prerendered ${paths.size} pages, ${canonical.size} sitemap URLs.`);
} finally {
  await vite.close();
}
