import { Link } from "react-router-dom";
import { ArrowDown, ArrowRight, ArrowUpRight, Check, ClipboardList, Columns2, GitBranch, Layers, PanelTop, Route, ShieldCheck } from "lucide-react";
import { BenchmarkSection, MemoryChart } from "../components/BenchmarkSection";
import { ContributeSection } from "../components/ContributeSection";
import { ProviderLogo } from "../components/ProviderLogo";
import { REPOSITORY_URL } from "../data/github";
import { useI18n } from "../i18n/I18n";
import "./product.css";

const providers = [
  ["claude", "Claude"], ["openai", "OpenAI"], ["gemini", "Gemini"],
  ["deepseek", "DeepSeek"], ["opencode", "OpenCode Go"], ["ollama", "Ollama"],
];

const COPY = {
  ru: {
    title: "От задачи до", titleEnd: "проверенного кода.",
    sub: "Chorux — десктопный харнес со своим движком. Он ведёт план, распределяет работу между моделями и показывает, чем проверена каждая правка.",
    install: "Установить Chorux", source: "Смотреть исходники", benchmarks: "Перейти к замерам",
    heroAlt: "Рабочее окно Chorux с планом, результатом проверки и маршрутом модели",
    proofLabel: "Интерфейс Chorux · тестовый проект",
    models: "Твои модели. Один рабочий процесс.",
    modelNote: "Подключай привычного провайдера или локальный Ollama. Набор моделей и инструментов зависит от подключения.",
    swarm: "Ultracode", swarmTitle: "Большая задача. Независимая проверка.",
    swarmText: "Ultracode разбивает задачу на части, запускает агентов параллельно и передаёт результат отдельному проверяющему. Изменения в рабочих ветках можно посмотреть до объединения.",
    swarmAlt: "Экран Ultracode с несколькими агентами и отдельным проверяющим",
    swarmLink: "Как работает Ultracode", standalone: "Изоляция в worktrees", checks: "Отдельный проверяющий",
    routing: "Маршрутизация", routingTitle: "Модель под каждую роль.",
    routingText: "Укажи модели для планирования, реализации и проверки. В чате видно, какая модель взяла конкретный этап и с каким уровнем рассуждений.",
    roles: ["Архитектор", "Исполнитель", "Проверяющий"], roleNotes: ["Составляет план", "Пишет и проверяет код", "Проверяет итоговый diff"],
    light: "Рантайм", lightTitle: "Лёгкий рантайм на Bun.",
    lightText: "Bun запускает агентный движок отдельным процессом, а Tauri использует системный WebKit. Замерили физическую память окна и рантайма по отдельности на Apple M5.",
    evidence: "Рабочее пространство", evidenceTitle: "План, diff и превью рядом с чатом.",
    evidenceText: "Открывай вывод проверок и просматривай правки в Canvas. После новой правки прежняя проверка помечается устаревшей. Отслеженные изменения можно восстановить из контрольной точки.",
    evidenceLink: "Проверки и контрольные точки", workspaceTools: ["План задач", "Проверки", "Diff", "Превью"],
  },
  en: {
    title: "From prompt to", titleEnd: "verified code.",
    sub: "Chorux is a desktop coding harness with its own engine. It tracks the plan, routes work across models, and shows the checks behind each change.",
    install: "Install Chorux", source: "View source", benchmarks: "See benchmarks",
    heroAlt: "Chorux workspace showing a plan, a check result, and the model route",
    proofLabel: "Chorux workspace · test project",
    models: "Your models. One workflow.",
    modelNote: "Connect your preferred provider or run a model locally through Ollama. Available models and tools depend on the connection.",
    swarm: "Ultracode", swarmTitle: "Parallel work. Independent review.",
    swarmText: "Ultracode splits a task, runs agents in parallel, and hands the result to a separate verifier. Review worktree changes before integration.",
    swarmAlt: "Ultracode panel showing multiple workers and their verifier",
    swarmLink: "How Ultracode works", standalone: "Isolated worktrees", checks: "Separate verifier",
    routing: "Model routing", routingTitle: "Choose a model for each role.",
    routingText: "Set the models for planning, implementation, and review. The chat shows which model handled each stage and which reasoning level it used.",
    roles: ["Architect", "Worker", "Verifier"], roleNotes: ["Plans the change", "Implements and tests", "Reviews the final diff"],
    light: "Runtime", lightTitle: "A lightweight desktop runtime.",
    lightText: "Bun runs the agent engine in its own process and Tauri uses the system WebKit. We measured the window and the runtime separately on an Apple M5.",
    evidence: "Workspace", evidenceTitle: "Plans, diffs, and preview beside the chat.",
    evidenceText: "Open check output and inspect changes in Canvas. A new edit marks earlier evidence as stale. Use checkpoints to restore tracked changes.",
    evidenceLink: "Checks and checkpoints", workspaceTools: ["Task plan", "Checks", "Diff", "Preview"],
  },
  zh: {
    title: "从任务描述到", titleEnd: "可验证的代码。",
    sub: "Chorux 是自带执行引擎的桌面编程框架。它追踪计划、按角色分配模型，并展示每项改动的验证结果。",
    install: "安装 Chorux", source: "查看源码", benchmarks: "查看基准测试",
    heroAlt: "Chorux 界面展示任务计划、检查结果与模型路由",
    proofLabel: "Chorux 工作台 · 测试项目",
    models: "你的模型，同一套工作流程。",
    modelNote: "连接常用的服务商或使用本地 Ollama。可用模型和工具取决于连接。",
    swarm: "Ultracode", swarmTitle: "并行执行，独立验证。",
    swarmText: "Ultracode 拆分任务，并行运行智能体，并交由独立验证者审查结果。合并前可以查看各工作树的变更。",
    swarmAlt: "Ultracode 面板展示多个工作智能体及独立验证者",
    swarmLink: "了解 Ultracode", standalone: "独立工作树", checks: "独立验证者",
    routing: "模型路由", routingTitle: "为每个角色选择模型。",
    routingText: "为规划、实现和审查指定模型。聊天中可查看各阶段实际使用的模型及推理级别。",
    roles: ["规划", "实现", "验证"], roleNotes: ["制定变更计划", "编写并测试代码", "审查最终差异"],
    light: "运行时", lightTitle: "轻量的桌面运行时。",
    lightText: "Bun 独立运行智能体引擎，Tauri 使用系统 WebKit。我们在 Apple M5 上分别测量了窗口与运行时的物理内存。",
    evidence: "工作台", evidenceTitle: "在聊天旁查看计划、差异和预览。",
    evidenceText: "在画布中展开检查输出、审查改动。编辑后，先前的验证结果会标记为过期。可以通过检查点恢复已跟踪的变更。",
    evidenceLink: "检查与检查点", workspaceTools: ["任务计划", "检查", "差异", "预览"],
  },
};

const roleIcons = [Layers, GitBranch, ShieldCheck];
const workspaceIcons = [ClipboardList, ShieldCheck, Columns2, PanelTop];

export function Home() {
  const { lang, href } = useI18n();
  const t = COPY[lang];
  const base = import.meta.env.BASE_URL;
  return (
    <div className="product-home">
      <section className="product-hero">
        <div className="wrap product-hero-content">
          <div className="product-intro">
            <h1>{t.title}<br/>{t.titleEnd}</h1>
            <div className="product-actions">
              <p>{t.sub}</p>
              <div>
                <Link className="btn product-install" to={href("/docs/install")}>{t.install}<ArrowRight size={16}/></Link>
                <a className="btn product-source" href={REPOSITORY_URL}>{t.source}<ArrowUpRight size={15}/></a>
              </div>
              <Link className="product-metrics-link" to={href("/#benchmarks")}>{t.benchmarks}<ArrowDown size={14}/></Link>
            </div>
          </div>
        </div>
        <figure className="wrap product-shot hero-shot">
          <div className="shot-frame"><img src={base + "chorux-workspace.png"} width="1340" height="920" alt={t.heroAlt} fetchPriority="high"/></div>
          <figcaption>{t.proofLabel}</figcaption>
        </figure>
      </section>

      <section className="product-compatibility">
        <div className="wrap">
          <div><h2>{t.models}</h2><p>{t.modelNote}</p></div>
          <ul>{providers.map(([id, name]) => <li key={id}><ProviderLogo id={id} size={23}/><span>{name}</span></li>)}</ul>
        </div>
      </section>

      <section className="wrap feature-split swarm-feature" aria-labelledby="swarm-heading">
        <div className="feature-copy">
          <div className="feature-name"><Layers size={18}/>{t.swarm}</div>
          <h2 id="swarm-heading">{t.swarmTitle}</h2>
          <p>{t.swarmText}</p>
          <div className="feature-points"><span><Check size={14}/>{t.standalone}</span><span><Check size={14}/>{t.checks}</span></div>
          <Link className="product-feature-link" to={href("/ultracode")}>{t.swarmLink}<ArrowUpRight size={15}/></Link>
        </div>
        <figure className="product-shot feature-shot">
          <div className="shot-frame"><img src={base + "chorux-ultracode.png"} width="1400" height="900" alt={t.swarmAlt} loading="lazy"/></div>
          <figcaption>{t.proofLabel}</figcaption>
        </figure>
      </section>

      <section className="routing-background">
        <div className="wrap feature-split">
          <div className="feature-copy">
            <div className="feature-name"><Route size={18}/>{t.routing}</div>
            <h2>{t.routingTitle}</h2>
            <p>{t.routingText}</p>
            <Link className="product-feature-link" to={href("/providers")}>{t.models}<ArrowUpRight size={15}/></Link>
          </div>
          <ol className="routing-roles">
            {t.roles.map((role, i) => {
              const Icon = roleIcons[i];
              return <li key={role}><div className="role-icon"><Icon size={21}/></div><div><strong>{role}</strong><span>{t.roleNotes[i]}</span></div></li>;
            })}
          </ol>
        </div>
      </section>

      <section className="wrap feature-split memory-feature">
        <div className="feature-copy">
          <div className="feature-name">{t.light}</div>
          <h2>{t.lightTitle}</h2>
          <p>{t.lightText}</p>
        </div>
        <MemoryChart/>
      </section>

      <BenchmarkSection />

      <section className="wrap feature-split evidence-feature">
        <div className="feature-copy">
          <div className="feature-name">{t.evidence}</div>
          <h2>{t.evidenceTitle}</h2>
          <p>{t.evidenceText}</p>
          <Link className="product-feature-link" to={href("/docs/checkpoints")}>{t.evidenceLink}<ArrowUpRight size={15}/></Link>
        </div>
        <ul className="workspace-tools">
          {t.workspaceTools.map((tool, index) => {
            const Icon = workspaceIcons[index];
            return <li key={tool}><Icon size={22}/>{tool}</li>;
          })}
        </ul>
      </section>
      <ContributeSection />
    </div>
  );
}
