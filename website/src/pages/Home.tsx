import { Link } from "react-router-dom";
import { ArrowRight, ArrowUpRight, CheckCircle2, GitBranch, PanelRight, Workflow } from "lucide-react";
import { BenchmarkSection } from "../components/BenchmarkSection";
import { ContributeSection } from "../components/ContributeSection";
import { CodeBlock } from "../components/CodeBlock";
import { QUICKSTART_COMMANDS, REPOSITORY_URL } from "../data/github";
import { useI18n } from "../i18n/I18n";

const COPY = {
  en: {
    title: "Give your coding agents a workspace.",
    text: "Chorux connects models, tools, and project context in a local desktop app. See the plan, inspect the diff, and verify the result as the agent works.",
    install: "Install from source", source: "View on GitHub", metrics: "See measured results", license: "Open source · MIT", platform: "Desktop build for macOS",
    shot: "Chorux workspace showing a completed plan, test result, and model route", caption: "Chorux running the offline verification demo",
    flow: "Follow a task from prompt to proof",
    features: [
      ["Keep checks current", "See what passed, what failed, and which checks need to run again after an edit."],
      ["Route by role", "Use compatible models for planning, implementation, and verification in Ultracode."],
      ["Review changes", "Inspect file diffs and restore supported changes from checkpoints."],
      ["Open the Canvas", "View a local preview, the current run, and related artifacts beside the chat."],
    ],
    quick: "Run the offline demo", requirements: "Git and Bun 1.4.4 or newer. Open http://127.0.0.1:4317 after the server starts.",
    native: "macOS build and provider setup", terminal: "Terminal",
  },
  ru: {
    title: "Рабочее пространство для coding-агентов.",
    text: "Chorux объединяет модели, инструменты и контекст проекта в десктопном приложении. Следите за планом, смотрите изменения и проверяйте результат прямо по ходу работы.",
    install: "Собрать из исходников", source: "Открыть GitHub", metrics: "Смотреть замеры", license: "Открытый код · MIT", platform: "Десктопная сборка для macOS",
    shot: "Рабочее окно Chorux с выполненным планом, результатом проверки и маршрутом модели", caption: "Chorux в офлайн-демо с проверкой результата",
    flow: "От запроса до проверенного результата",
    features: [
      ["План и проверяемый результат", "Смотрите, что прошло, что упало и какие проверки нужно повторить после правки."],
      ["Модели по ролям", "Настройте совместимые модели для планирования, реализации и проверки в Ultracode."],
      ["Просмотр изменений", "Смотрите diff и восстанавливайте поддерживаемые изменения из контрольных точек."],
      ["Canvas рядом с чатом", "Открывайте локальное превью, ход текущей задачи и артефакты."],
    ],
    quick: "Запустите офлайн-демо", requirements: "Понадобятся Git и Bun 1.4.4 или новее. Адрес запущенного интерфейса — http://127.0.0.1:4317.",
    native: "Сборка для macOS и подключение моделей", terminal: "Терминал",
  },
  zh: {
    title: "为编程智能体打造的工作台。",
    text: "Chorux 在本地桌面应用中汇集模型、工具和项目上下文。智能体工作时，你可以查看计划、审查代码差异并验证结果。",
    install: "从源码安装", source: "查看 GitHub 仓库", metrics: "查看实测数据", license: "MIT 开源许可", platform: "可在 macOS 上构建桌面版",
    shot: "Chorux 工作台显示已完成的计划、检查结果与模型路由", caption: "Chorux 离线验证演示",
    flow: "从任务描述到可验证的结果",
    features: [
      ["跟踪计划与验证", "查看已通过与失败的检查，以及编辑后需要重新运行的检查。"],
      ["按角色选择模型", "在 Ultracode 中为规划、实现和验证指定兼容模型。"],
      ["审查代码变更", "查看文件差异，并通过检查点恢复受支持的改动。"],
      ["在聊天旁打开画布", "并排查看本地预览、当前运行和相关产物。"],
    ],
    quick: "运行离线演示", requirements: "需要 Git 和 Bun 1.4.4 或更高版本。服务启动后访问 http://127.0.0.1:4317。",
    native: "macOS 构建与模型配置", terminal: "终端",
  },
};

const FEATURE_ICONS = [CheckCircle2, Workflow, GitBranch, PanelRight];

export function Home() {
  const { lang, href } = useI18n();
  const c = COPY[lang];
  const base = import.meta.env.BASE_URL;
  return (
    <>
      <section className="launch-hero">
        <div className="wrap launch-hero-copy">
          <p className="launch-platform">{c.license}<span aria-hidden="true">/</span>{c.platform}</p>
          <h1>{c.title}</h1>
          <p className="launch-lede">{c.text}</p>
          <div className="hero-actions">
            <Link className="btn btn-primary" to={href("/docs/install")}>{c.install}<ArrowRight size={15} /></Link>
            <a className="btn btn-alt" href={REPOSITORY_URL}>{c.source}<ArrowUpRight size={14} /></a>
          </div>
          <Link className="launch-metrics-link" to={href("/#benchmarks")}>{c.metrics}<ArrowRight size={14} aria-hidden="true" /></Link>
        </div>

        <figure className="wrap launch-shot">
          <div className="launch-shot-frame">
            <img src={`${base}chorux-workspace.png`} width={1340} height={920} alt={c.shot} fetchPriority="high" />
          </div>
          <figcaption>{c.caption}</figcaption>
        </figure>
      </section>
      <section className="section launch-features">
        <div className="wrap">
          <h2 className="display">{c.flow}</h2>
          <div className="launch-feature-grid">
            {c.features.map(([title, description], index) => {
              const Icon = FEATURE_ICONS[index];
              return <article key={title}><Icon size={22} strokeWidth={1.5} aria-hidden="true" /><h3>{title}</h3><p>{description}</p></article>;
            })}
          </div>
        </div>
      </section>
      <BenchmarkSection />
      <section className="section launch-install" id="install">
        <div className="wrap split">
          <div className="split-copy">
            <h2 className="display">{c.quick}</h2>
            <p className="lede">{c.requirements}</p>
            <Link className="launch-text-link" to={href("/docs/install")}>{c.native}<ArrowRight size={15} /></Link>
          </div>
          <div className="split-body"><CodeBlock title={c.terminal} lines={QUICKSTART_COMMANDS} /></div>
        </div>
      </section>
      <ContributeSection />
    </>
  );
}
