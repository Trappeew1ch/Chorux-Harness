import { UpdatePlanTool } from "./work";
import { FindSymbolTool, RepoMapTool } from "./repo-map";
import { ToolRegistry } from "./index";
import { ReadTool, EditTool, WriteTool, GlobTool, GrepTool, NotebookEditTool } from "./files";
import { BashTool, TaskOutputTool } from "./shell";
import { TaskTool, TaskCreateTool, TaskGetTool, TaskListTool, TaskUpdateTool, TaskStopTool } from "./tasks";
import { EnterPlanModeTool, ExitPlanModeTool } from "./plan";
import { TeamCreateTool, TeamDeleteTool, SendMessageTool, AskUserQuestionTool, AdvisorTool, WorkflowTool } from "./collab";
import { WebSearchTool, WebFetchTool } from "./search";
import { InstallSkillTool, SkillTool, ToolSearchTool } from "./skills";
import { InspectVideoFramesTool } from "./frames";
import { BrowserTool } from "./browser";
import { ConnectorTool } from "./connectors";
import { ConnectIntegrationTool } from "./integrations";
import { ScreenshotTool } from "./screenshots";
import { ShowInCanvasTool } from "./canvas";
import { MacAutomationTool } from "./mac-automation";
import { DesktopControlTool } from "./desktop-control";
import { SuperComputerTool } from "./computer/super-computer-tool";
import { ClipboardTool } from "./clipboard";
import { NotifyTool } from "./notify";
import { FileOpsTool, SpotlightTool } from "./file-ops";
import { LspTool } from "./lsp-tool";
import { TaskInputTool } from "./pty-tool";
import { AutomationsTool } from "./automations";
import { WaitTool } from "./wait";
import { DS_BOT_TOOLS } from "./bot-tools";
import { WatchersTool } from "./watchers";
import { DeliverableTool } from "./deliverables";

/**
 * Core tools and capabilities available through ToolSearch.
 * The golden seven carry `core: true`; the rest can be withheld from the
 * prompt and discovered through ToolSearch.
 */
export function createToolRegistry(): ToolRegistry {
  return new ToolRegistry().registerAll([
    // Golden seven
    ReadTool, EditTool, WriteTool, GlobTool, GrepTool, BashTool, TaskTool,
    // Task & plan management
    TaskCreateTool, TaskGetTool, TaskListTool, TaskUpdateTool, TaskStopTool,
    EnterPlanModeTool, ExitPlanModeTool, UpdatePlanTool,
    // Collaboration & interaction
    TaskOutputTool, TaskInputTool, TeamCreateTool, TeamDeleteTool, SendMessageTool, AskUserQuestionTool,
    WebSearchTool, WebFetchTool, RepoMapTool, FindSymbolTool, NotebookEditTool, SkillTool, InstallSkillTool, ToolSearchTool,
    AdvisorTool, WorkflowTool,
    // OS, desktop, productivity & LSP
    MacAutomationTool, DesktopControlTool, SuperComputerTool, ClipboardTool, NotifyTool, FileOpsTool, SpotlightTool, LspTool,
    // Multimodal
    InspectVideoFramesTool, ScreenshotTool, BrowserTool, ConnectorTool, ConnectIntegrationTool, ShowInCanvasTool,
    // Scheduled automations, zero-token waiting, Watchers, Deliverable artifacts, and DS-Bot team runtime
    AutomationsTool, WaitTool, WatchersTool, DeliverableTool, ...DS_BOT_TOOLS,
  ]);
}

export const CORE_TOOL_NAMES = ["Read", "Edit", "Write", "Glob", "Grep", "Bash", "Task"];
