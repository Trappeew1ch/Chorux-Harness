import { useState } from "react";
import { Link } from "react-router-dom";
import { ArrowDown, ArrowRight, ArrowUpRight, Check, ClipboardList, Cpu, Download, GitBranch, ShieldCheck } from "lucide-react";
import { BenchmarkSection, MemoryChart } from "../components/BenchmarkSection";
import { ContributeSection } from "../components/ContributeSection";
import { AgentToolbox, WorkflowCommands } from "../components/HarnessSections";
import { useInstallerRelease } from "../components/ReleaseDownloads";
import { ProviderLogo } from "../components/ProviderLogo";
import { REPOSITORY_URL } from "../data/github";
import { comparisonDocs, landing } from "../data/landing";
import { useI18n } from "../i18n/I18n";
import { HTML_LANGUAGE } from "../i18n/locale";
import memory from "../data/measurements/desktop-memory.json";
import chat from "../data/measurements/chat-switch.json";
import invoice from "../data/measurements/chorux-go-invoice.json";
import "./product.css";

const providers = [
  ["claude", "Claude"], ["openai", "OpenAI"], ["gemini", "Gemini"],
  ["deepseek", "DeepSeek"], ["opencode", "OpenCode Go"], ["ollama", "Ollama"],
];
const roleModels = [["claude", "Claude"], ["deepseek", "DeepSeek V4.1 Flash"], ["openai", "OpenAI"]];
const roleNotes = ["Anthropic", "OpenCode Go", "OpenAI"];
const comparisonLogos = [undefined, "claude", "openai", "opencode"];
const phaseIcons = [ClipboardList, GitBranch, ShieldCheck];
const shots = [
  { file: "chorux-ultracode.png", width: 1400, height: 900 },
  { file: "chorux-workspace.png", width: 1360, height: 890 },
];

const initialWindowsUrl = `${REPOSITORY_URL}/releases/download/windows-preview-0.1.1/Chorux_0.1.1_x64-setup.exe`;

export function Home() {
  const { lang, href } = useI18n();
  const t = landing[lang];
  const release = useInstallerRelease("windows");
  const windowsUrl = release?.assets.find(({ id }) => id === "windows")?.url ?? initialWindowsUrl;
  const [active, setActive] = useState(0);
  const shot = shots[active];
  const shotUrl = import.meta.env.BASE_URL + shot.file;
  const number = new Intl.NumberFormat(HTML_LANGUAGE[lang], { maximumFractionDigits: 1 });
  const metricValues = [
    `${number.format(memory.samples.find(({ id }) => id === "desktop")!.mib)} MiB`,
    `${number.format(chat.metrics.find(({ metric }) => metric === "chat_first_content_cached")!.p50Ms)} ${t.milliseconds}`,
    `${invoice.results.filter(({ outcome }) => outcome === "pass").length}/${invoice.results.length}`,
  ];
  const metricLinks = ["#runtime", "#benchmarks", "#benchmarks"];

  return (
    <div className="product-home">
      <section className="product-hero">
        <div className="wrap hero-layout">
          <div className="hero-copy">
            <p className="hero-category">{t.category}</p>
            <h1>{t.title[0]}{" "}<span>{t.title[1]}</span></h1>
            <p className="hero-intro">{t.intro}</p>
            <div className="hero-actions">
              <a className="btn product-install" href={windowsUrl}><Download size={16} aria-hidden="true"/>{t.download}</a>
              <a className="btn product-source" href="#commands">{t.capabilities}<ArrowDown size={15} aria-hidden="true"/></a>
            </div>
            <div className="hero-platforms">
              <Link to={href("/docs/install#desktop")}>{t.mac}<ArrowUpRight size={13} aria-hidden="true"/></Link>
              <a href={REPOSITORY_URL}>{t.source}<ArrowUpRight size={13} aria-hidden="true"/></a>
            </div>
          </div>

          <figure className="hero-demo">
            <div className="demo-chrome">
              <div role="group" aria-label={t.walkthroughLabel} className="demo-switch">
                {t.tabs.map((label, index) => (
                  <button type="button" aria-pressed={active === index} key={label} onClick={() => setActive(index)}>{label}</button>
                ))}
              </div>
              <a href={shotUrl} target="_blank" rel="noreferrer" title={t.screenshotOpen} aria-label={t.screenshotOpen}>
                <ArrowUpRight size={17} aria-hidden="true"/>
              </a>
            </div>
            <img src={shotUrl} width={shot.width} height={shot.height} fetchPriority="high" alt={t.screenshotAlt[active]}/>
            <figcaption>{t.screenshotLabel}</figcaption>
          </figure>
        </div>

        <div className="wrap hero-proof" role="group" aria-label={t.proofTitle}>
          {metricValues.map((value, index) => (
            <a key={t.proof[index]} href={metricLinks[index]}>
              <strong>{value}</strong>
              <span>{t.proof[index]}</span>
              <small>{t.proofDetails[index]}</small>
              <ArrowUpRight size={14} aria-hidden="true"/>
            </a>
          ))}
        </div>
      </section>

      <section id="workflow" className="wrap landing-section">
        <header className="landing-heading">
          <h2>{t.workflow}</h2>
          <p>{t.workflowIntro}</p>
        </header>
        <ol className="landing-phases">
          {t.phases.map(([title, text], index) => {
            const Icon = phaseIcons[index];
            return (
              <li key={title}>
                <div className="phase-marker"><Icon size={21} aria-hidden="true"/></div>
                <h3>{title}</h3>
                <p>{text}</p>
              </li>
            );
          })}
        </ol>
        <div className="section-link tool-reference-links">
          <Link className="product-feature-link" to={href("/ultracode")}>{t.ultracode}<ArrowRight size={15} aria-hidden="true"/></Link>
          <a className="product-feature-link" href="#commands">{t.jumpCommands}<ArrowDown size={14} aria-hidden="true"/></a>
          <a className="product-feature-link" href="#tools">{t.jumpTools}<ArrowDown size={14} aria-hidden="true"/></a>
        </div>
      </section>

      <WorkflowCommands />
      <AgentToolbox />

      <section className="routing-background">
        <div className="wrap feature-split routing-feature">
          <div className="feature-copy">
            <h2>{t.routing}</h2>
            <p>{t.routingIntro}</p>
            <Link className="product-feature-link" to={href("/providers")}>{t.providerLink}<ArrowRight size={15} aria-hidden="true"/></Link>
          </div>
          <div className="routing-example">
            <p>{t.example}</p>
            <ol>{roleModels.map(([id, model], index) => (
              <li key={id}>
                <span className="route-role">{t.roles[index]}</span>
                <ProviderLogo id={id} size={21}/>
                <span><strong>{model}</strong><small>{roleNotes[index]}</small></span>
              </li>
            ))}</ol>
          </div>
          <ul className="provider-strip" aria-label={t.providers}>
            {providers.map(([id, name]) => <li key={id}><ProviderLogo id={id} size={20}/>{name}</li>)}
          </ul>
        </div>
      </section>

      <section className="wrap feature-split canvas-feature">
        <figure className="product-shot">
          <div className="shot-frame">
            <img src={import.meta.env.BASE_URL + shots[1].file} width={shots[1].width} height={shots[1].height} loading="lazy" alt={t.screenshotAlt[1]}/>
          </div>
          <figcaption>{t.screenshotLabel}</figcaption>
        </figure>
        <div className="feature-copy">
          <h2>{t.canvas}</h2>
          <p>{t.canvasIntro}</p>
          <Link className="product-feature-link" to={href("/docs/checkpoints")}>{t.canvasLink}<ArrowRight size={15} aria-hidden="true"/></Link>
        </div>
      </section>

      <section className="comparison-section" id="lineage">
        <div className="wrap landing-section">
          <header className="landing-heading"><h2>{t.compare}</h2><p>{t.compareIntro}</p></header>
          <div className="comparison-grid">
            {t.comparison.map(([name, familiar, chorux], index) => (
              <article key={name}>
                <div className="comparison-peer">
                  <h3>{comparisonLogos[index] ? <ProviderLogo id={comparisonLogos[index]} size={21}/> : <Cpu size={21} aria-hidden="true"/>}{name}</h3>
                  <p>{familiar}</p>
                  <a href={comparisonDocs[index]} className="comparison-doc">{t.docs}<ArrowUpRight size={13} aria-hidden="true"/></a>
                </div>
                <p className="comparison-result"><Check size={17} aria-hidden="true"/><span>{chorux}</span></p>
              </article>
            ))}
          </div>
        </div>
      </section>

      <section id="runtime" className="wrap feature-split memory-feature">
        <div className="feature-copy"><h2>{t.runtime}</h2><p>{t.runtimeIntro}</p></div>
        <MemoryChart/>
      </section>
      <BenchmarkSection />

      <section className="wrap landing-section install-section">
        <div className="install-card">
          <div><h2>{t.installTitle}</h2><p>{t.installIntro}</p></div>
          <div className="install-options">
            <div><a className="btn product-install" href={windowsUrl}><Download size={16} aria-hidden="true"/>{t.download}</a><small>{t.windowsNote}</small></div>
            <div><Link className="btn product-source" to={href("/docs/install#desktop")}>{t.mac}<ArrowUpRight size={15} aria-hidden="true"/></Link><small>{t.macNote}</small></div>
          </div>
        </div>
        <div className="landing-faq">
          <h2>{t.faq}</h2>
          <div>{t.questions.map(([question, answer]) => <details key={question}><summary>{question}</summary><p>{answer}</p></details>)}</div>
        </div>
      </section>
      <ContributeSection />
    </div>
  );
}
