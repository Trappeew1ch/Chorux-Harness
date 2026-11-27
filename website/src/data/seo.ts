import { DOCS } from "./docs";
import { DOCS_RU } from "./docs.ru";
import { DOCS_ZH } from "./docs.zh";
import { SITE_URL } from "./github";
import { HTML_LANGUAGE, localePath, pathLanguage, stripLang } from "../i18n/locale";
import { LANGS, type Lang } from "../i18n/strings";

const DOCUMENTATION = { en: DOCS, ru: DOCS_RU, zh: DOCS_ZH };
const SECTIONS = {
  "/": {
    en: ["Chorux — Desktop harness for coding agents", "An open-source desktop coding harness with Ultracode, model routing, and independent verification. See measured speed, tokens, and memory."],
    ru: ["Chorux — Десктопный харнес для разработки", "Открытый харнес с Ultracode, маршрутизацией моделей и независимой проверкой. Реальные замеры скорости, токенов и памяти."],
    zh: ["Chorux — 编程智能体桌面工作台", "开源桌面编程框架，支持 Ultracode、模型路由和独立验证。查看耗时、令牌和内存的实测数据。"],
  },
  "/providers": { en: ["Model providers", "Connect cloud and local models to Chorux."], ru: ["Провайдеры моделей", "Подключение облачных и локальных моделей в Chorux."], zh: ["模型服务", "在 Chorux 中连接云端模型与本地模型。"] },
  "/ultracode": { en: ["Ultracode", "Coordinate planning, parallel implementation and verification."], ru: ["Ultracode", "Планирование, параллельная работа и проверка результата."], zh: ["Ultracode", "协调规划、并行实现和验证。"] },
  "/roadmap": { en: ["Roadmap", "Upcoming work for the Chorux open-source beta."], ru: ["Планы проекта", "Предстоящая работа над открытой бетой Chorux."], zh: ["路线图", "Chorux 开源测试版的后续工作。"] },
  "/changelog": { en: ["Changelog", "Chorux changes and published releases."], ru: ["История изменений", "Изменения Chorux и опубликованные релизы."], zh: ["更新记录", "Chorux 的变更与发布记录。"] },
  "/about": { en: ["About Chorux", "Project principles and architecture."], ru: ["О проекте", "Принципы и устройство Chorux."], zh: ["关于 Chorux", "项目原则和架构。"] },
};

export const SITE_PATHS = [
  ...Object.keys(SECTIONS), "/docs", ...DOCS.map(({ slug }) => `/docs/${slug}`),
];

export function pageMetadata(pathname: string) {
  const language = pathLanguage(pathname) ?? "en";
  const bare = stripLang(pathname).replace(/\/$/, "") || "/";
  const path = bare === "/docs" ? "/docs/quickstart" : bare;
  const section = SECTIONS[path as keyof typeof SECTIONS]?.[language];
  const doc = DOCUMENTATION[language].find(({ slug }) => path === `/docs/${slug}`);
  const title = path === "/" ? SECTIONS["/"][language][0] : `${doc?.title ?? section?.[0] ?? "Chorux"} | Chorux`;
  const description = doc?.description ?? section?.[1] ?? SECTIONS["/"][language][1];
  const localizedUrl = (lang: Lang) => new URL(localePath(lang, path).slice(1), SITE_URL).href;
  const url = pathname === "/" ? SITE_URL : localizedUrl(language);
  const alternates = LANGS.map(({ id }) => ({ lang: HTML_LANGUAGE[id], url: localizedUrl(id) }));
  alternates.push({ lang: "x-default", url: path === "/" ? SITE_URL : localizedUrl("en") });
  return { language: HTML_LANGUAGE[language], title, description, url, alternates };
}
