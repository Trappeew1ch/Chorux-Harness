import { Link } from "react-router-dom";
import { SITE } from "../data/site";
import { useI18n } from "../i18n/I18n";

const PAGES = {
  providers: {
    title: "连接适合任务的模型",
    description: "在设置中添加云端模型、本地模型或兼容服务，并在聊天输入区切换。",
    sections: [
      ["ChatGPT 登录", "适用时可通过受支持的账户登录流程连接 ChatGPT。可见模型和推理级别以账户返回的目录为准。"],
      ["API 服务", "使用 Anthropic、OpenAI 或兼容服务的 API 密钥。按需配置端点；连接成功后可刷新模型目录。"],
      ["本地与离线", "可以配置 Ollama 或 LM Studio。安装指南中的离线演示无需连接模型。"],
    ],
  },
  ultracode: {
    title: "用 Ultracode 协调复杂任务",
    description: "让主代理分配范围明确的工作，在汇总前查看实现与验证结果。",
    sections: [
      ["规划", "把任务拆成可以验证的工作项，为实现和评审角色选择兼容模型。"],
      ["实现", "开发代理在各自的工作范围内处理任务，降低并行修改相同文件的概率。"],
      ["验证", "展开聊天和画布中的计划、模型路由与检查输出，审查交付证据。"],
    ],
  },
  roadmap: {
    title: "Chorux 全球路线图",
    description: "Bots Beta 之后的长期规划。欢迎在 GitHub 提交问题和建议。",
    sections: [
      ["多智能体与本地连接器", "支持多机器人协同分工，扩展本地日历、Notion、Linear、Slack 与收件箱零订阅工作流。"],
      ["跨平台与系统沙箱", "提供 Apple Silicon (M1–M5)、Intel Mac、Windows 与 Linux 安装包，以及更细粒度的系统级权限隔离。"],
      ["开放生态与便携快照", "推出开放的连接器 SDK、插件 API 与加密本地配置/记忆迁移快照。"],
    ],
  },
  changelog: {
    title: "更新记录",
    description: "当前源码版本及 Bots Beta 公开发布记录。",
    sections: [
      ["0.6.1 · 修复报告被折叠进 Thinking 的问题与预览优化", "提取 `chat-grouping.ts` 并在 `Chat.tsx` 与 `BotsShell.tsx` 中将语音报告、通话摘要、主动更新、审批记录、隐藏后台触发器及已完成的最终回复独立渲染，避免被折叠进 Thinking / `Note`；修复 Summary 模式下纯附件消息不可见的问题，并清理 Dot/Bots 折叠报告预览中的原始 markdown 标记（`**` / `__` / `` ` ``）。"],
      ["0.6.0 · Dot 个人总控、统一实时语音与 MacBook 刘海灵动岛、Glide v5 与快速引导", "新增单线程个人总控 Dot（统一管理专家 Bot、预算、Telegram 双向同步、文件夹交付包与 Activity 抽屉）；为 Dot、Chorux Harness 与任意 Bot 接入统一实时语音（Gemini Live / OpenAI Realtime / 可选 Local Live），液体玻璃波浪胶囊悬浮在聊天上方且不挤压布局；原生 MacBook 刘海灵动岛显示 Glide 与多任务状态，支持静音离席语音提醒及语音处理权限确认与提问（`ResolveApproval` / `AnswerAgentQuestion`）；macOS DMG 内置 `chorux-ax-helper`，Glide v5 支持 120 步自主任务与 Unicode 粘贴；新增首次启动模型引导弹窗并整合顶部运行与用量指示器。"],
      ["0.2.6 · Bot 执行过程全透明、子智能体追踪与群聊界面升级", "修复 Bot 对话中 `tool_results` 中间步骤合并展示问题并接入 `tool.start`/`tool.end` 实时流式展示，提供可展开查看完整入参、输出与报错的 `ToolCard` 进度条；为 `#W` 委派任务、子智能体与群聊发言/跳过（`[-] Skipped`）持久化 `workerSessionId` 与耗时统计，并新增 `WorkerTraceInspector` 逐步追溯内部工具调用；同步升级顶部头像快捷切换栏与高对比度消息气泡。"],
      ["0.2.5 · DS-Bot 团队协作、群聊、结构化记忆与双向 Telegram 桥接", "集成 Fei-Craft/DS-Bot（Apache-2.0）核心团队编排架构到 `@chorux/bots`，新增 Chief 主管机器人与 `#W` SQLite Call & Return 任务委派（含循环等待检测与 `request_id` 幂等）；推出多机器人群聊室（`Team Room`、管理员分诊 / 全员讨论与 `[PASS]` 跳过、多语言 `@提及` 与共享待办）；内置基于 `MEMORY.md` 与 `[[topics]]` 的结构化 Markdown 记忆及 BM25 检索、对话工具归档查询，并支持将 Telegram 双向绑定至任意机器人或群聊。"],
      ["0.2.4 · 真 24/7 运行、零 Token 等待与实时费用明细", "移除 `QueryEngine` 500 步硬上限以及 Bot/定时任务的 24/40 步限制，并新增支持重启恢复的 `/loop --forever` 模式；新增零 Token 智能 `Wait` 工具用于本地等待文件、URL、Shell 条件或倒计时并响应用户即时唤醒；扩展 DeepSeek、Kimi、Claude、OpenAI、Gemini、Qwen 实时计费并在对话与 Bots 界面实时展示本轮与会话 Token/费用明细。"],
      ["0.2.3 · Bots 完结保障、Kimi Schema 兼容与新建文件", "为受限步数的 Bot 与团队研究增加 `finalizeOnBudget` 末步无工具总结阶段及 `extractWorkerSummary` 证据兜底，消除达到 `max_turns` 后丢失已检索资料导致的失败；将 `oneOf` 联合工具参数统一归一化为顶层 `type: \"object\"`，修复 Kimi 等 OpenAI 兼容接口的 HTTP 400 报错；在工作区文件浏览器中新增直接创建文件与文件夹功能。"],
      ["0.2.2 · 稳定性、夜间韧性与重启恢复", "修复 `TimeoutError` 与网络中断不重试的问题，支持按限流重置头耐心等待（最长 4 小时）与上下文超限自动压缩；将 Bots 子任务与团队研究超时延长至 10m / 25m 并消除无工具时的 `<｜DSML｜>` 幻觉；桌面端改用优雅 `SIGTERM` 停止并自动拉起异常退出的后台，服务端在重启后自动恢复运行中的对话、Bot、Swarm、Goal 与 `/loop` 任务。"],
      ["0.2.1 · Chat / Build 与通用智能体", "新增 Chat / Build 双模式（⌘.、/chat、/build），问题与规划无需等待重度推理即可结合工作区上下文快速回复；支持动效视频、营销策略等非代码交付物免误报测试阻断，并新增原生 Automations 定时任务工具。"],
      ["0.2.0 · Bots Beta", "推出独立的 Chorux | Bots 工作台（Auto / Crew / Agent 模式）、零费用本地连接器、LobeHub 品牌图标、多格式附件、Canvas 内置实时浏览器，以及 Apple Silicon (M1–M5)、Intel Mac 与 Windows x64 安装包。"],
      ["0.1.1 · 桌面预览版", "修复了 Windows 与 Linux 上的聊天内终端命令，并在 Windows 安装测试中验证命令执行。"],
      ["0.1.0 · 开源测试版", "桌面界面与 Bun 执行引擎一起打包。支持模型路由、任务进度、独立验证、检查点回退，以及 Canvas 中的文件预览和终端。"],
    ],
  },
  about: {
    title: "关于 Chorux",
    description: "Chorux 是基于 Bun、React 和 Tauri 的开源编程智能体工作台。",
    sections: [
      ["可查看的工作过程", "工作台向用户展示任务计划、模型选择、文件改动和验证结果。"],
      ["本地项目", "代理在用户选择的工作区中运行。外部模型和集成会收到完成请求所需的数据。"],
      ["开源协作", "代码采用 MIT 许可。欢迎通过 GitHub 报告问题或参与开发。"],
    ],
  },
};

export function ProjectZh({ page }: { page: keyof typeof PAGES }) {
  const { href } = useI18n();
  const content = PAGES[page];
  return (
    <section className="section">
      <div className="wrap">
        <h1 className="display">{content.title}</h1>
        <p className="lede" style={{ marginTop: 14 }}>{content.description}</p>
        <div className="grid g3" style={{ margin: "32px 0" }}>
          {content.sections.map(([title, text]) => <article className="card" key={title}><h2>{title}</h2><p>{text}</p></article>)}
        </div>
        <div className="hero-actions">
          <Link className="btn btn-primary" to={href(page === "ultracode" ? "/docs/ultracode" : "/docs/install")}>阅读文档</Link>
          <a className="btn btn-alt" href={page === "changelog" ? SITE.releasesUrl : page === "roadmap" ? SITE.issuesUrl : SITE.repoUrl}>GitHub</a>
        </div>
      </div>
    </section>
  );
}
