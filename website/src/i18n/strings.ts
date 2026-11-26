export type Lang = "en" | "ru" | "zh";

export const LANGS: { id: Lang; label: string; short: string }[] = [
  { id: "en", label: "English", short: "EN" },
  { id: "ru", label: "Русский", short: "RU" },
  { id: "zh", label: "简体中文", short: "中文" },
];

interface Strings {
  nav: { docs: string; providers: string; ultracode: string; roadmap: string; changelog: string; download: string; about: string };
  stars: { label: string; unavailable: string; cached: string };
  common: { copy: string; copied: string; readDocs: string; download: string; onThisPage: string; previous: string; next: string; beta: string };
  footer: {
    blurb: string;
    product: string;
    project: string;
    elsewhere: string;
    docs: string;
    providers: string;
    ultracode: string;
    changelog: string;
    download: string;
    roadmap: string;
    lineage: string;
    security: string;
    gaps: string;
    faq: string;
    github: string;
    discord: string;
    x: string;
    privacy: string;
    copyright: string;
    loopback: string;
  };
}

export const STRINGS: Record<Lang, Strings> = {
  en: {
    nav: {
      docs: "Docs",
      providers: "Providers",
      ultracode: "Ultracode",
      roadmap: "Roadmap",
      changelog: "Changelog",
      download: "Install",
      about: "About",
    },
    stars: {
      label: "Stars on GitHub",
      unavailable: "Open the repository on GitHub",
      cached: "Stars on GitHub (cached)",
    },
    common: {
      copy: "copy",
      copied: "copied",
      readDocs: "Read the docs",
      download: "Install",
      onThisPage: "On this page",
      previous: "previous",
      next: "next",
      beta: "beta",
    },
    footer: {
      blurb:
        "An open-source desktop harness for coding agents.",
      product: "Product",
      project: "Project",
      elsewhere: "Elsewhere",
      docs: "Documentation",
      providers: "Providers",
      ultracode: "Ultracode",
      changelog: "Changelog",
      download: "Install",
      roadmap: "Roadmap",
      lineage: "Lineage & principles",
      security: "Security",
      gaps: "Known gaps",
      faq: "FAQ",
      github: "GitHub",
      discord: "Discord",
      x: "X",
      privacy: "Privacy",
      copyright: "© 2026 Chorux contributors · MIT",
      loopback: "loopback only · no telemetry",
    },
  },
  ru: {
    nav: {
      docs: "Документация",
      providers: "Провайдеры",
      ultracode: "Ultracode",
      roadmap: "Планы",
      changelog: "Изменения",
      download: "Установить",
      about: "О проекте",
    },
    stars: {
      label: "Звёзды на GitHub",
      unavailable: "Открыть репозиторий на GitHub",
      cached: "Звёзды на GitHub (из кеша)",
    },
    common: {
      copy: "копировать",
      copied: "скопировано",
      readDocs: "Читать документацию",
      download: "Установить",
      onThisPage: "На этой странице",
      previous: "назад",
      next: "далее",
      beta: "бета",
    },
    footer: {
      blurb:
        "Десктопная среда для агентов разработки с открытым кодом.",
      product: "Продукт",
      project: "Проект",
      elsewhere: "Ссылки",
      docs: "Документация",
      providers: "Провайдеры",
      ultracode: "Ultracode",
      changelog: "Изменения",
      download: "Установить",
      roadmap: "Планы",
      lineage: "Наследие и принципы",
      security: "Безопасность",
      gaps: "Известные пробелы",
      faq: "Вопросы",
      github: "GitHub",
      discord: "Discord",
      x: "X",
      privacy: "Приватность",
      copyright: "© 2026 Участники Chorux · MIT",
      loopback: "только loopback · без телеметрии",
    },
  },
  zh: {
    nav: { docs: "文档", providers: "模型服务", ultracode: "Ultracode", roadmap: "路线图", changelog: "更新记录", download: "安装", about: "关于" },
    stars: { label: "GitHub 星标", unavailable: "在 GitHub 上打开仓库", cached: "GitHub 星标（缓存）" },
    common: { copy: "复制", copied: "已复制", readDocs: "阅读文档", download: "安装", onThisPage: "本页目录", previous: "上一篇", next: "下一篇", beta: "测试版" },
    footer: {
      blurb: "面向编程智能体的开源桌面工作台。",
      product: "产品", project: "项目", elsewhere: "社区", docs: "文档", providers: "模型服务",
      ultracode: "Ultracode", changelog: "更新记录", download: "安装", roadmap: "路线图", lineage: "关于项目",
      security: "安全", gaps: "已知限制", faq: "常见问题", github: "GitHub", discord: "Discord", x: "X",
      privacy: "隐私", copyright: "© 2026 Chorux 贡献者 · MIT", loopback: "仅本机访问 · 无遥测",
    },
  },
};
