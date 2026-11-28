import type { DocPage } from "./docs";
import { QUICKSTART_COMMANDS } from "./github";

export const DOCS_ZH: DocPage[] = [
  {
    slug: "quickstart", group: "Start", title: "快速开始", description: "从源码运行 Chorux，使用离线演示完成第一个任务。",
    blocks: [
      { t: "h2", id: "requirements", text: "运行环境" },
      { t: "p", text: "安装 Git 与 Bun 1.4.4 或更高版本。离线演示无需 API 密钥。" },
      { t: "h2", id: "run", text: "启动本地工作台" },
      { t: "code", lang: "bash", lines: QUICKSTART_COMMANDS },
      { t: "p", text: "访问 [http://127.0.0.1:4317](http://127.0.0.1:4317)。请用测试目录试运行，或用 `CHORUX_CWD` 指定工作区。" },
      { t: "h2", id: "provider", text: "连接模型" },
      { t: "p", text: "打开设置中的模型服务，选择预设、兼容端点或 ChatGPT 登录。保存连接后，在聊天输入区选择模型与可用的推理级别。" },
    ],
  },
  {
    slug: "install", group: "Start", title: "安装与更新", description: "从 GitHub 下载桌面安装包，或从源码构建 Chorux。",
    blocks: [
      { t: "h2", id: "source", text: "从源码运行" },
      { t: "code", lang: "bash", lines: QUICKSTART_COMMANDS },
      { t: "p", text: "服务启动后打开 [http://127.0.0.1:4317](http://127.0.0.1:4317)。实际使用时，在设置中连接模型服务。" },
      { t: "h2", id: "desktop", text: "macOS 桌面版" },
      { t: "p", text: "安装 Rust（通过 rustup）和 Xcode 命令行工具。完成上述依赖安装后，在仓库根目录执行：" },
      { t: "code", lang: "bash", lines: ["bun run dev:desktop", "bun run build:desktop:debug"] },
      { t: "p", text: "调试构建的应用位于 `apps/desktop/src-tauri/target/debug/bundle/macos/`。公开的签名安装包发布时会列在 GitHub Releases。" },
      { t: "h2", id: "update", text: "更新与本地数据" },
      { t: "p", text: "更新源码后重新安装依赖并构建界面。默认数据目录为 `~/.chorux`。数据目录可能包含会话与连接配置，请将备份保存在本地安全位置。" },
    ],
  },
  {
    slug: "architecture", group: "Engine", title: "架构", description: "Bun 本地服务、React 工作台与 Tauri 桌面外壳。",
    blocks: [
      { t: "h2", id: "packages", text: "仓库结构" },
      { t: "ul", items: ["`apps/server` 负责 HTTP、事件流与本地预览。", "`apps/desktop` 包含工作台界面与 Tauri 外壳。", "`packages/engine`、`packages/llm` 和 `packages/tools` 提供任务循环、模型连接和工具。", "`packages/storage` 保存会话、设置和检查结果。"] },
    ],
  },
  {
    slug: "harness", group: "Engine", title: "任务运行框架", description: "任务从模型请求流转到工具执行、检查和本地记录。",
    blocks: [
      { t: "h2", id: "turn-loop", text: "任务循环" },
      { t: "p", text: "框架为模型组装项目上下文，执行允许的工具调用，并将事件流发送给工作台。复杂任务可使用计划和结果检查，用户可以在聊天或画布中追踪进度。" },
      { t: "h2", id: "context", text: "上下文与模型" },
      { t: "p", text: "输入区显示当前模型，工作区提供上下文用量。模型、推理级别和工具能力取决于所选连接。" },
    ],
  },
  {
    slug: "tools", group: "Engine", title: "工具、技能与插件", description: "使用项目工具，并按需添加带资源的技能包。",
    blocks: [
      { t: "h2", id: "registry", text: "工具调用" },
      { t: "p", text: "代理可以读取与修改允许范围内的文件、搜索项目、运行命令和记录检查结果。工具调用受当前会话的权限设置约束。" },
      { t: "h2", id: "project-tools", text: "项目工具" },
      { t: "p", text: "RepoMap 查找入口和文件关系，已连接的语言服务器提供定义和诊断。Browser 可检查页面并截图，可用 /doctor browser 检查浏览器是否可用。ToolSearch 按需加载内置工具和 MCP 工具的定义。" },
      { t: "h2", id: "skills", text: "技能与插件" },
      { t: "p", text: "可通过聊天命令或设置管理技能和插件。技能可以包含 `SKILL.md`、示例和辅助文件。安装后可在应用中调用技能，无需重启整个应用。" },
    ],
  },
  {
    slug: "ultracode", group: "Engine", title: "Ultracode", description: "分配实现任务，用独立工作区和验证步骤协调改动。",
    blocks: [
      { t: "h2", id: "phases", text: "规划、实现与验证" },
      { t: "p", text: "Ultracode 可为不同角色选择兼容模型，将实现拆分为带范围的任务，并在汇总前记录验证结果。在聊天和画布中查看可用的模型路由与任务状态。" },
    ],
  },
  {
    slug: "preview", group: "Workflows", title: "本地预览画布", description: "在对话旁查看本地应用并检查页面。",
    blocks: [
      { t: "h2", id: "open", text: "打开预览" },
      { t: "p", text: "在项目中启动开发服务，使用画布打开预览。可以在预览和运行记录之间切换。浏览器检查和截图取决于运行环境以及授予的权限。" },
    ],
  },
  {
    slug: "checkpoints", group: "Workflows", title: "检查点与变更审查", description: "审查代理的文件改动并恢复受支持的变更。",
    blocks: [
      { t: "h2", id: "restore", text: "恢复改动" },
      { t: "p", text: "先打开差异查看改动，再选择检查点恢复。检查点针对受跟踪的文件，数据库写入和外部服务操作需要另外处理。" },
    ],
  },
  {
    slug: "goals", group: "Workflows", title: "目标与任务计划", description: "保存完成条件并查看每个步骤的进度。",
    blocks: [
      { t: "h2", id: "goal", text: "定义完成条件" },
      { t: "p", text: "用 /goal 指定任务成果、验证命令和最大轮数。命令通过后由独立评估者判断是否达成。使用 /goal pause、/goal resume 或 /goal stop 管理目标。" },
      { t: "h2", id: "periodic", text: "在对话中重复检查" },
      { t: "p", text: "本地引擎运行时，/loop 可按 15 秒到 1 小时的间隔运行同一任务 1 到 10 次。如果对话正忙，检查会推迟。" },
      { t: "code", lang: "text", lines: ["/loop 5m --runs 3 检查本地构建是否结束", "/loop status", "/loop stop"] },
      { t: "p", text: "/ship 审查本地 Git 改动、尝试修复阻塞问题并重新检查。/verify 验证项目行为。/recipe 列出 QA、迁移、审查和发布准备流程。" },
    ],
  },
  {
    slug: "memory", group: "Workflows", title: "本地记忆与项目上下文", description: "让代理在任务之间复用项目中已保存的信息。",
    blocks: [
      { t: "h2", id: "data", text: "保存位置" },
      { t: "p", text: "会话数据默认保存在本机 SQLite 中。工作区可另有项目指令、技能及检查点。连接远程模型时，选定上下文会随请求发送给模型服务。" },
    ],
  },
  {
    slug: "security", group: "Reference", title: "权限与安全", description: "为每个工作区选择合适的工具权限。",
    blocks: [
      { t: "h2", id: "permissions", text: "工具权限" },
      { t: "p", text: "审批策略限制命令和写入操作，可用的操作系统隔离取决于平台。仅对信任的项目和插件授予权限，保持服务绑定到本机回环地址。" },
    ],
  },
  {
    slug: "gaps", group: "Reference", title: "已知限制", description: "开源测试版的发布范围和兼容性边界。",
    blocks: [
      { t: "h2", id: "platforms", text: "平台和连接" },
      { t: "p", text: "桌面调试包已在 macOS arm64 上验证。Windows 和 Linux 桌面安装包尚未发布。模型推理级别和工具支持因服务而异。" },
    ],
  },
  {
    slug: "faq", group: "Reference", title: "常见问题", description: "密钥、星标和安装常见问题。",
    blocks: [
      { t: "h2", id: "key", text: "需要模型密钥吗？" },
      { t: "p", text: "离线演示不需要密钥。实际任务可使用已有的模型账户、API 密钥或本地模型。" },
      { t: "h2", id: "stars", text: "星标数从哪里来？" },
      { t: "p", text: "网站通过 GitHub API 读取当前仓库的星标数。只显示 GitHub 链接时，可以直接打开仓库查看。" },
    ],
  },
  {
    slug: "privacy", group: "Reference", title: "隐私和数据", description: "区分本地保存的数据与模型和插件请求。",
    blocks: [
      { t: "h2", id: "local", text: "本地与远端" },
      { t: "p", text: "任务记录和设置存放在本机。使用远程模型或外部集成时，相应请求数据会发给所选服务。公开网站的星标计数由浏览器请求 GitHub API。" },
    ],
  },
];
