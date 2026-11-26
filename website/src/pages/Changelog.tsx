import { CHANGELOG, SITE } from "../data/site";
import { CHANGELOG_RU } from "../data/site.ru";
import { useI18n } from "../i18n/I18n";

const COPY = {
  en: { title: "Changelog", lede: "Changes in the current source version and links to tagged releases.", releases: "GitHub Releases" },
  ru: { title: "История изменений", lede: "Изменения в текущей версии исходников и ссылка на опубликованные релизы.", releases: "GitHub Releases" },
};

export function Changelog() {
  const { ru } = useI18n();
  const c = COPY[ru ? "ru" : "en"];
  const entries = ru ? CHANGELOG_RU : CHANGELOG;

  return (
    <>
      <section className="section tight">
        <div className="wrap">
          <h1 className="display">{c.title}</h1>
          <p className="lede" style={{ marginTop: 14 }}>{c.lede}</p>
          <a className="launch-text-link" href={SITE.releasesUrl}>{c.releases}</a>
        </div>
      </section>

      <section className="section tight">
        <div className="wrap">
          <div className="log">
            {entries.map((entry) => (
              <div className="log-entry" key={entry.version}>
                <div className="log-side">
                  <span className="log-ver">v{entry.version}</span>
                  <span className="log-date">{entry.date}</span>
                  <span className="road-badge next" style={{ width: "fit-content", marginTop: 2 }}>
                    {entry.tag}
                  </span>
                </div>
                <div className="log-body">
                  <ul>
                    {entry.items.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                </div>
              </div>
            ))}

          </div>
        </div>
      </section>
    </>
  );
}
