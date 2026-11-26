# Chorux website

The public site for [Chorux](https://github.com/Trappeew1ch/Chorux-Harness). Run these commands from this directory with Bun 1.4.4+ and Node.js 22+.

```sh
bun install --frozen-lockfile
bun run dev:hmr
```

`bun run build` prerenders localized HTML with canonical and alternate URLs and generates a sitemap. `VITE_BASE_PATH=/Chorux-Harness/ bun run build` uses the GitHub Pages project prefix. Published URLs are declared in `src/data/github.ts`.

The landing page uses the explicit language parameter, a saved choice, available search referrer information, and browser languages in that order. The URLs under `en/`, `ru/`, and `zh/` always open in their specified language. The GitHub star counter reads public repository data, retains the last valid count in the browser, and links directly to the repository.

The Pages workflow builds this directory and deploys `dist/`. Its publishing source is **Settings → Pages → GitHub Actions**.
