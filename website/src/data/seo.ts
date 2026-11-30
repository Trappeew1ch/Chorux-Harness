import { DOCS } from "./docs";
import { DOCS_RU } from "./docs.ru";
import { DOCS_ZH } from "./docs.zh";
import { SITE_URL } from "./github";
import { HTML_LANGUAGE, localePath, pathLanguage, stripLang } from "../i18n/locale";
import { LANGS, type Lang } from "../i18n/strings";

const DOCUMENTATION = { en: DOCS, ru: DOCS_RU, zh: DOCS_ZH };
const SECTIONS = {
  "/": {
    en: ["Chorux — Desktop coding agent with independent review", "Plan, implement, and review a change with models from different providers. Download the Windows preview or build Chorux for macOS."],
    ru: ["Chorux — Агент для разработки с независимым ревью", "Планируй, реализуй и проверяй изменения с моделями разных провайдеров. Скачай Chorux для Windows или собери для macOS."],
    zh: ["Chorux — 支持独立审查的桌面编程智能体", "用不同服务商的模型规划、实现和审查代码变更。下载 Windows 预览版，或为 macOS 从源码构建。"],
  },
  "/providers": { en: ["Model providers", "Connect cloud and local models to Chorux."], ru: ["Провайдеры моделей", "Подключение облачных и локальных моделей в Chorux."], zh: ["模型服务", "在 Chorux 中连接云端模型与本地模型。"] },
  "/ultracode": { en: ["Ultracode", "Coordinate planning, parallel implementation and verification."], ru: ["Ultracode", "Планирование, параллельная работа и проверка результата."], zh: ["Ultracode", "协调规划、并行实现和验证。"] },
  "/roadmap": { en: ["Roadmap", "Global roadmap for Chorux, Bots Beta, local connectors, and desktop platforms."], ru: ["Планы проекта", "Глобальный роудмап Chorux: Боты Beta, локальные коннекторы и десктопные сборки."], zh: ["路线图", "Chorux 全球路线图：Bots Beta、本地连接器与多平台安装包。"] },
  "/changelog": { en: ["Changelog", "Chorux changes, Bots Beta updates, and published releases."], ru: ["История изменений", "Изменения Chorux, обновления Боты Beta и опубликованные релизы."], zh: ["更新记录", "Chorux 更新日志、Bots Beta 与公开发布记录。"] },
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
