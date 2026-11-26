import { Check, X } from "lucide-react";
import { ROADMAP, SITE } from "../data/site";
import { ROADMAP_RU } from "../data/site.ru";
import { useI18n } from "../i18n/I18n";

const COPY = {
  en: {
    eyebrow: "Roadmap",
    a: "What ships, what is ",
    b: "next",
    c: ", and what never will",
    lede: "The last column matters as much as the first two. A short list of things we are not building keeps the engine small enough to read.",
    shipped: "shipped",
    next: "next",
    never: "not building",
    note: "Follow changes and propose improvements.",
    noteB: "GitHub Issues",
  },
  ru: {
    eyebrow: "Планы",
    a: "Что уже есть, что ",
    b: "дальше",
    c: " и чего не будет никогда",
    lede: "Последняя колонка важна не меньше первых двух. Короткий список того, что мы не делаем, держит движок достаточно маленьким, чтобы его можно было прочитать.",
    shipped: "готово",
    next: "дальше",
    never: "не делаем",
    note: "Следите за изменениями и предлагайте улучшения.",
    noteB: "GitHub Issues",
  },
};

export function Roadmap() {
  const { ru } = useI18n();
  const c = COPY[ru ? "ru" : "en"];
  const groups = ru ? ROADMAP_RU : ROADMAP;

  return (
    <>
      <section className="section tight">
        <div className="wrap">
          <span className="eyebrow">{c.eyebrow}</span>
          <h1
            className="display"
            style={{ fontSize: "clamp(2.2rem, 5vw, 3.4rem)", marginTop: 14, maxWidth: "20ch" }}
          >
            {c.a}
            <span className="serif">{c.b}</span>
            {c.c}
          </h1>
          <p className="lede" style={{ marginTop: 18 }}>
            {c.lede}
          </p>
        </div>
      </section>

      <section className="section tight">
        <div className="wrap">
          <div className="road">
            {groups.map((group) => (
              <div className="road-card" key={group.title}>
                <h3>
                  {group.title}
                  <span className={`road-badge ${group.state}`}>
                    {group.state === "shipped" ? c.shipped : group.state === "next" ? c.next : c.never}
                  </span>
                </h3>
                <ul>
                  {group.items.map((item) => (
                    <li key={item}>
                      <span
                        className={`box${group.state === "shipped" ? " on" : group.state === "never" ? " no" : ""}`}
                      >
                        {group.state === "shipped" ? (
                          <Check size={8} strokeWidth={3} />
                        ) : group.state === "never" ? (
                          <X size={8} strokeWidth={3} />
                        ) : null}
                      </span>
                      <span>{item}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>

          <div className="notice" style={{ marginTop: 22 }}>
            <Check size={13} strokeWidth={2.2} />
            <span>
              <b><a href={SITE.issuesUrl}>{c.noteB}</a></b> {c.note}
            </span>
          </div>
        </div>
      </section>
    </>
  );
}
