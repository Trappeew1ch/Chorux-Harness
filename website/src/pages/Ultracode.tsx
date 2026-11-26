import { Link } from "react-router-dom";
import { ArrowRight, Check, GitBranch, Printer, ShieldAlert, Sparkles, Workflow } from "lucide-react";
import { CodeBlock } from "../components/CodeBlock";
import { useI18n } from "../i18n/I18n";

const PHASES = [
  {
    en: {
      t: "One turn becomes a script",
      d: "The strongest reasoning stop rewrites your request as an orchestration script. It runs in a capability-limited node:vm context — no process, no require, no fetch, no timers.",
    },
    ru: {
      t: "Один ход становится скриптом",
      d: "Самая сильная ступень reasoning переписывает запрос в оркестрационный скрипт. Он исполняется в ограниченном контексте node:vm — без process, require, fetch и таймеров.",
    },
  },
  {
    en: {
      t: "Roles get models",
      d: "Architect, worker, verifier, evaluator and advisor each have their own provider and model slot. A strong planner can drive cheap, fast executors.",
    },
    ru: {
      t: "Роли получают модели",
      d: "У архитектора, воркера, верификатора, оценщика и advisor'а свои слоты провайдера и модели. Сильный планировщик может вести дешёвых и быстрых исполнителей.",
    },
  },
  {
    en: {
      t: "Scopes serialise",
      d: "A worker declares the files it may write. Overlapping scopes queue; disjoint ones run at the same time. Nobody races on the same file.",
    },
    ru: {
      t: "Scope выстраиваются в очередь",
      d: "Воркер объявляет файлы, которые может писать. Пересекающиеся scope встают в очередь, непересекающиеся идут параллельно. Никто не гоняется за один файл.",
    },
  },
  {
    en: {
      t: "Worktrees isolate",
      d: "Risky work happens in an isolated git worktree and merges back only after it passes.",
    },
    ru: {
      t: "Worktree изолируют",
      d: "Рискованная работа идёт в изолированном git worktree и вливается назад только после прохождения проверки.",
    },
  },
  {
    en: {
      t: "The verifier decides",
      d: "A verifier reviews the actual diff with a stated focus. A run cannot report done without one, and the verdict is rendered in the transcript.",
    },
    ru: {
      t: "Верификатор решает",
      d: "Верификатор смотрит настоящий diff с заданным фокусом. Прогон не может отчитаться о завершении без него, а вердикт рендерится в транскрипте.",
    },
  },
];

const COPY = {
  en: {
    eyebrow: "Ultracode",
    a: "A swarm with a ",
    b: "verdict",
    c: ", not a spinner",
    lede: "One turn becomes a team. Roles, models and write scopes are declared, and nothing ships until a verifier reads the diff.",
    cards: [
      { t: "16 workers, 1,000 max", d: "Pool size lives in Settings. A hard cap stops a runaway script." },
      { t: "Isolated worktrees", d: "A failed attempt never touches your tree." },
      { t: "Verifier required", d: "No verdict, no done. Enforced in the engine." },
    ],
    lifecycle: "Lifecycle",
    lifecycleTitle: "What happens after you press enter",
    script: "Script",
    scriptTitle: "Small API, real control",
    scriptLede: "Five functions: spawnAgent, runTeam, verifyDiff, sendMessage, log.",
    trust: "the VM limits capability, it does not harden. A saved script is trusted local code.",
    trustB: "Trust boundary:",
    goals: "Goals",
    goalsTitle: "Autonomy you can bound",
    goalsLede: "An end state, a command that proves it, a turn budget and a cost ceiling. No modal.",
    detFirst: "Deterministic first",
    detFirstD: "The verify command runs before any model gives an opinion.",
    eval: "Independent evaluator",
    evalD: "A separate model accepts or rejects, with a reason in the transcript.",
    link: "Read the full Ultracode reference",
  },
  ru: {
    eyebrow: "Ultracode",
    a: "Рой с ",
    b: "вердиктом",
    c: ", а не со спиннером",
    lede: "Один ход превращается в команду. Роли, модели и write scope объявлены, и ничего не выходит без вердикта верификатора.",
    cards: [
      { t: "16 воркеров, до 1 000", d: "Размер пула в настройках. Жёсткий предел на случай разноса." },
      { t: "Изолированные worktree", d: "Неудачная попытка не тронет ваше дерево." },
      { t: "Нужен верификатор", d: "Нет вердикта — нет «готово». Закреплено в движке." },
    ],
    lifecycle: "Жизненный цикл",
    lifecycleTitle: "Что происходит после Enter",
    script: "Скрипт",
    scriptTitle: "Маленький API, настоящий контроль",
    scriptLede: "Пять функций: spawnAgent, runTeam, verifyDiff, sendMessage, log.",
    trust: "VM ограничивает возможности, но не усиливает защиту. Сохранённый скрипт — доверенный локальный код.",
    trustB: "Граница доверия:",
    goals: "Цели",
    goalsTitle: "Автономность, у которой есть рамки",
    goalsLede: "Конечное состояние, команда-доказательство, бюджет ходов и потолок стоимости. Без модалок.",
    detFirst: "Сначала детерминированное",
    detFirstD: "Команда проверки идёт раньше любого мнения модели.",
    eval: "Независимый оценщик",
    evalD: "Отдельная модель принимает или отклоняет — с причиной в транскрипте.",
    link: "Полный справочник по Ultracode",
  },
};

export function Ultracode() {
  const { ru, href } = useI18n();
  const c = COPY[ru ? "ru" : "en"];
  const phases = PHASES.map((p) => (ru ? p.ru : p.en));
  const icons = [Workflow, GitBranch, Check];

  return (
    <>
      <section className="section tight">
        <div className="wrap">
          <span className="eyebrow">{c.eyebrow}</span>
          <h1 className="display" style={{ fontSize: "clamp(2.2rem, 5vw, 3.4rem)", marginTop: 14, maxWidth: "18ch" }}>
            {c.a}
            <span className="serif">{c.b}</span>
            {c.c}
          </h1>
          <p className="lede" style={{ marginTop: 18 }}>
            {c.lede}
          </p>

          <div className="grid g3" style={{ marginTop: 34 }}>
            {c.cards.map((card, i) => {
              const Icon = icons[i];
              return (
                <div className="card" key={card.t}>
                  <span className="ico hi">
                    <Icon size={14} strokeWidth={i === 2 ? 2.2 : 1.7} />
                  </span>
                  <h3>{card.t}</h3>
                  <p>{card.d}</p>
                </div>
              );
            })}
          </div>
        </div>
      </section>

      <section className="section tight">
        <div className="wrap">
          <div className="sec-head">
            <span className="eyebrow">{c.lifecycle}</span>
            <h2 className="display" style={{ fontSize: "1.9rem" }}>
              {c.lifecycleTitle}
            </h2>
          </div>

          <div className="road" style={{ gridTemplateColumns: "1fr" }}>
            {phases.map((p, i) => (
              <div
                key={p.t}
                className="card"
                style={{ flexDirection: "row", gap: 18, alignItems: "flex-start", padding: "20px 22px" }}
              >
                <span style={{ fontFamily: "var(--mono)", fontSize: 11, color: "var(--accent)", flex: "0 0 24px", paddingTop: 2 }}>
                  0{i + 1}
                </span>
                <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                  <b style={{ fontSize: 14, fontWeight: 500 }}>{p.t}</b>
                  <p>{p.d}</p>
                </div>
              </div>
            ))}
          </div>
        </div>
      </section>

      <section className="section tight">
        <div className="wrap">
          <div className="split">
            <div className="split-copy">
              <span className="eyebrow">{c.script}</span>
              <h2 className="display" style={{ fontSize: "1.9rem" }}>
                {c.scriptTitle}
              </h2>
              <p className="lede">{c.scriptLede}</p>
              <div className="notice">
                <ShieldAlert size={13} strokeWidth={1.7} />
                <span>
                  <b>{c.trustB}</b> {c.trust}
                </span>
              </div>
            </div>
            <div className="split-body">
              <CodeBlock
                title="orchestration.js"
                lines={[
                  "const plan = await spawnAgent({",
                  "  role: 'architect',",
                  '  prompt: "Find every place postcodes are parsed. Return files only.",',
                  "})",
                  "",
                  "const team = await runTeam(",
                  "  plan.files.map((file) => ({",
                  "    role: 'worker',",
                  "    scope: [file],",
                  "    prompt: `Fix postcode parsing in ${file}. Add a test that fails first.`,",
                  "  })),",
                  ")",
                  "",
                  "const verdict = await verifyDiff({",
                  '  focus: "CA, IE and NL postcodes still parse",',
                  "})",
                  "",
                  "if (!verdict.pass) {",
                  "  log(`rejected: ${verdict.reason}`)",
                  "  throw new Error('verification failed')",
                  "}",
                ]}
              />
            </div>
          </div>
        </div>
      </section>

      <section className="section tight">
        <div className="wrap">
          <div className="sec-head">
            <span className="eyebrow">{c.goals}</span>
            <h2 className="display" style={{ fontSize: "1.9rem" }}>
              {c.goalsTitle}
            </h2>
            <p className="lede">{c.goalsLede}</p>
          </div>
          <CodeBlock
            title="goal in chat"
            lines={[
              '/goal "bun test checkout is green" --verify "bun test checkout" --turns 30 --budget 5',
              "",
              "/goal pause   ·   /goal resume   ·   /goal stop",
            ]}
          />
          <div className="grid g2" style={{ marginTop: 14 }}>
            <div className="card">
              <span className="ico">
                <Printer size={14} strokeWidth={1.7} />
              </span>
              <h3>{c.detFirst}</h3>
              <p>{c.detFirstD}</p>
            </div>
            <div className="card">
              <span className="ico">
                <Sparkles size={14} strokeWidth={1.7} />
              </span>
              <h3>{c.eval}</h3>
              <p>{c.evalD}</p>
            </div>
          </div>
          <div style={{ marginTop: 22 }}>
            <Link className="link-arrow" to={href("/docs/ultracode")}>
              {c.link} <ArrowRight size={13} />
            </Link>
          </div>
        </div>
      </section>
    </>
  );
}
