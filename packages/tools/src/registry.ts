import { UpdatePlanTool } from "./work";
import { RepoMapTool } from "./repo-map";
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
import { ConnectIntegrationTool } from "./integrations";
import { ScreenshotTool } from "./screenshots";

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
    TaskOutputTool, TeamCreateTool, TeamDeleteTool, SendMessageTool, AskUserQuestionTool,
    WebSearchTool, WebFetchTool, RepoMapTool, NotebookEditTool, SkillTool, InstallSkillTool, ToolSearchTool,
    AdvisorTool, WorkflowTool,
    // Multimodal
    InspectVideoFramesTool, ScreenshotTool, BrowserTool, ConnectIntegrationTool,
  ]);
}

export const CORE_TOOL_NAMES = ["Read", "Edit", "Write", "Glob", "Grep", "Bash", "Task"];
