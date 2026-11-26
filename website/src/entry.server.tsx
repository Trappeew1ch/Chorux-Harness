import { renderToString } from "react-dom/server";
import { StaticRouter } from "react-router-dom";
import { App } from "./App";

export { pageMetadata, SITE_PATHS } from "./data/seo";
export { LANGS } from "./i18n/strings";
export { localePath } from "./i18n/locale";
export { SITE_URL } from "./data/github";

export function render(path: string) {
  const base = import.meta.env.BASE_URL.replace(/\/$/, "");
  return renderToString(<StaticRouter basename={base} location={base + path}><App /></StaticRouter>);
}
