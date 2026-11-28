import { Link } from "react-router-dom";
import {
  ArrowRight, Braces, CodeXml, Globe2, PanelsTopLeft, Plug, Search, SquareTerminal, UsersRound,
} from "lucide-react";
import { CodeBlock } from "./CodeBlock";
import { harnessHome } from "../data/harness-home";
import { useI18n } from "../i18n/I18n";

const primaryCommands = ["/goal", "/loop"];
const workflows = ["/plan", "/review · /ship", "/verify · /diagnose", "/recipe", "/rewind", "/harness"];
const toolGroups = [
  { Icon: CodeXml, tools: ["Read", "Edit", "RepoMap", "Lsp"] },
  { Icon: Globe2, tools: ["Browser", "WebSearch", "WebFetch", "DesktopControl"] },
  { Icon: SquareTerminal, tools: ["Bash", "TaskOutput", "TaskInput"] },
  { Icon: UsersRound, tools: ["Task", "UpdatePlan", "AskUserQuestion", "Advisor"] },
  { Icon: Plug, tools: ["InstallSkill", "Skill", "MCP", "/connect"] },
  { Icon: PanelsTopLeft, tools: ["ShowInCanvas", "Workflow", "/rewind"] },
];

export function WorkflowCommands() {
  const { lang, href } = useI18n();
  const t = harnessHome[lang];

  return (
    <section className="commands-section" id="commands">
      <div className="wrap">
        <header className="landing-heading">
          <h2>{t.commands}</h2>
          <p>{t.commandsIntro}</p>
        </header>
        <div className="command-examples">
          {t.examples.map(({ title, description, example }, index) => (
            <article key={title}>
              <h3>{title}</h3>
              <p>{description}</p>
              <CodeBlock title={primaryCommands[index]} lines={[example]}/>
            </article>
          ))}
        </div>
        <ul className="workflow-directory">
          {t.workflows.map(([title, description], index) => (
            <li key={title}>
              <code>{workflows[index]}</code>
              <h3>{title}</h3>
              <p>{description}</p>
            </li>
          ))}
        </ul>
        <Link className="product-feature-link section-link" to={href("/docs/goals")}>{t.goalsLink}<ArrowRight size={15} aria-hidden="true"/></Link>
      </div>
    </section>
  );
}

export function AgentToolbox() {
  const { lang, href } = useI18n();
  const t = harnessHome[lang];

  return (
    <section className="wrap tools-section" id="tools">
      <header className="landing-heading">
        <h2>{t.tools}</h2>
        <p>{t.toolsIntro}</p>
      </header>
      <div className="tool-search" aria-hidden="true">
        <span><Search size={18}/>ToolSearch</span>
        <span className="tool-search-line"/>
        <span><Braces size={18}/>Browser · Lsp · MCP</span>
      </div>
      <ul className="tool-directory">
        {t.toolTopics.map(([title, description], index) => {
          const { Icon, tools } = toolGroups[index];
          return (
            <li key={title}>
              <Icon className="tool-icon" size={22} aria-hidden="true"/>
              <div>
                <h3>{title}</h3>
                <p>{description}</p>
                <ul className="tool-names">
                  {tools.map((tool) => <li key={tool}><code>{tool}</code></li>)}
                </ul>
              </div>
            </li>
          );
        })}
      </ul>
      <div className="tool-reference-links">
        <Link className="product-feature-link" to={href("/docs/tools")}>{t.toolsLink}<ArrowRight size={15} aria-hidden="true"/></Link>
        <Link className="product-feature-link" to={href("/docs/architecture")}>{t.architectureLink}<ArrowRight size={15} aria-hidden="true"/></Link>
      </div>
    </section>
  );
}
