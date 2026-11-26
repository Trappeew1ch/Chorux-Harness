import { Link } from "react-router-dom";
import { ArrowRight } from "lucide-react";
import { Mark } from "../components/Mark";
import { ProviderLogo } from "../components/ProviderLogo";
import { LINEAGE } from "../data/site";
import { LINEAGE_RU } from "../data/site.ru";
import { useI18n } from "../i18n/I18n";

/* LobeHub icon ids for the donor projects. */
const LINEAGE_LOGO: Record<string, string> = {
  "Claude Code": "claudecode",
  OpenCode: "opencode",
  Codex: "codex",
  Pi: "pi",
};

const PRINCIPLES = [
  {
    en: {
      t: "The harness is the product",
      d: "A model in a bad harness looks mediocre. Context assembly, file safety, verification and checkpointing are the work — the model is a dependency.",
    },
    ru: {
      t: "Продукт — это harness",
      d: "Модель в плохом harness выглядит посредственно. Сборка контекста, безопасность файлов, проверки и checkpoint'ы — это и есть работа, а модель лишь зависимость.",
    },
  },
  {
    en: {
      t: "Silence is a bug",
      d: "Nothing is truncated silently, no write happens without a read, and a run never claims success it did not verify.",
    },
    ru: {
      t: "Молчание — это баг",
      d: "Ничего не обрезается молча, ни одна запись не происходит без чтения, и прогон никогда не заявляет успех, который не проверен.",
    },
  },
  {
    en: {
      t: "Small enough to read",
      d: "One person should be able to read the loop in an afternoon. Features that make that impossible get refused, even when they are impressive.",
    },
    ru: {
      t: "Достаточно мал, чтобы прочитать",
      d: "Один человек должен прочитать цикл за один вечер. От фич, которые делают это невозможным, мы отказываемся, даже если они впечатляют.",
    },
  },
  {
    en: {
      t: "Undo beats confirmation",
      d: "A dialog asking permission is worse than a checkpoint you can restore. Approvals are for irreversible things; everything else is recoverable.",
    },
    ru: {
      t: "Откат лучше подтверждения",
      d: "Диалог с запросом разрешения хуже, чем checkpoint, который можно восстановить. Подтверждения — для необратимого, остальное восстановимо.",
    },
  },
  {
    en: {
      t: "No account, no telemetry",
      d: "The server binds to loopback. Your code goes to your provider and nowhere else. There is no Chorux service in the middle.",
    },
    ru: {
      t: "Без аккаунта и телеметрии",
      d: "Сервер слушает loopback. Ваш код уходит вашему провайдеру и никуда больше. Между вами и моделью нет сервиса Chorux.",
    },
  },
  {
    en: {
      t: "Say what is missing",
      d: "A gap on the docs site is cheaper than a gap discovered in production. The known-gaps page is a feature.",
    },
    ru: {
      t: "Говорить, чего не хватает",
      d: "Пробел на сайте документации дешевле пробела, найденного в проде. Страница известных пробелов — это фича.",
    },
  },
];

const COPY = {
  en: {
    eyebrow: "Lineage & principles",
    a: "Built by someone who ",
    b: "lived",
    c: " in these tools",
    p1: "The best agents were excellent at the work and clumsy around it. Sessions lost their thread, output vanished into a truncation marker, and every shell was heavier than the job.",
    p2: "So we kept the model that worked — read, edit, verify — and rebuilt the engine under it in Bun. Same feel, a fraction of the weight.",
    lineageEyebrow: "Lineage",
    lineageTitle: "Take the idea, leave the code",
    kept: "kept",
    left: "Left behind:",
    princEyebrow: "Principles",
    princTitle: "Six rules the code is held to",
    arch: "Read the architecture",
    gaps: "See the known gaps",
  },
  ru: {
    eyebrow: "Наследие и принципы",
    a: "Сделано тем, кто ",
    b: "жил",
    c: " в этих инструментах",
    p1: "Лучшие агенты отлично делали работу и неуклюже обращались со всем вокруг. Сессии теряли нить, вывод исчезал в маркере обрезки, а оболочка была тяжелее задачи.",
    p2: "Поэтому мы сохранили рабочую модель — прочитать, править, проверить — и пересобрали движок под ней на Bun. Тот же опыт, доля веса.",
    lineageEyebrow: "Наследие",
    lineageTitle: "Взять идею, оставить код",
    kept: "взято",
    left: "Оставили:",
    princEyebrow: "Принципы",
    princTitle: "Шесть правил, по которым живёт код",
    arch: "Читать архитектуру",
    gaps: "Известные пробелы",
  },
};

export function About() {
  const { ru, href } = useI18n();
  const c = COPY[ru ? "ru" : "en"];
  const lineage = ru ? LINEAGE_RU : LINEAGE;
  const principles = PRINCIPLES.map((p) => (ru ? p.ru : p.en));

  return (
    <>
      <section className="section tight">
        <div className="wrap">
          <div className="hero-inner" style={{ alignItems: "flex-start", textAlign: "left" }}>
            <span style={{ color: "var(--ink)" }}>
              <Mark size={34} />
            </span>
            <span className="eyebrow">{c.eyebrow}</span>
            <h1 className="display" style={{ fontSize: "clamp(2.2rem, 5vw, 3.4rem)", maxWidth: "18ch" }}>
              {c.a}
              <span className="serif">{c.b}</span>
              {c.c}
            </h1>
            <p className="lede">{c.p1}</p>
            <p className="lede">{c.p2}</p>
          </div>
        </div>
      </section>

      <section className="section tight">
        <div className="wrap">
          <div className="sec-head">
            <span className="eyebrow">{c.lineageEyebrow}</span>
            <h2 className="display" style={{ fontSize: "1.9rem" }}>
              {c.lineageTitle}
            </h2>
          </div>
          <div className="lineage">
            {lineage.map((entry) => (
              <div key={entry.from} className="lineage-card">
                <div className="lineage-head">
                  <ProviderLogo id={LINEAGE_LOGO[entry.from] ?? "github"} size={16} />
                  <b>{entry.from}</b>
                  <span>{c.kept}</span>
                </div>
                <ul>
                  {entry.took.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
                <p className="skip">
                  <b>{c.left}</b> {entry.skipped}
                </p>
              </div>
            ))}
          </div>
        </div>
      </section>

      <section className="section tight">
        <div className="wrap">
          <div className="sec-head">
            <span className="eyebrow">{c.princEyebrow}</span>
            <h2 className="display" style={{ fontSize: "1.9rem" }}>
              {c.princTitle}
            </h2>
          </div>
          <div className="grid g3">
            {principles.map((p) => (
              <div className="card" key={p.t}>
                <h3>{p.t}</h3>
                <p>{p.d}</p>
              </div>
            ))}
          </div>
          <div style={{ marginTop: 26, display: "flex", gap: 16, flexWrap: "wrap" }}>
            <Link className="link-arrow" to={href("/docs/architecture")}>
              {c.arch} <ArrowRight size={13} />
            </Link>
            <Link className="link-arrow" to={href("/docs/gaps")}>
              {c.gaps} <ArrowRight size={13} />
            </Link>
          </div>
        </div>
      </section>
    </>
  );
}
