type CommandExample = { title: string; description: string; example: string };
type Topic = readonly [title: string, description: string];

type HarnessCopy = {
  commands: string;
  commandsIntro: string;
  examples: [CommandExample, CommandExample];
  workflows: [Topic, Topic, Topic, Topic, Topic, Topic];
  goalsLink: string;
  tools: string;
  toolsIntro: string;
  toolTopics: [Topic, Topic, Topic, Topic, Topic, Topic];
  toolsLink: string;
  architectureLink: string;
};

export const harnessHome = {
  ru: {
    commands: "Поставь цель. Повтори проверку. Подготовь релиз.",
    commandsIntro: "Команды запускают разные сценарии прямо в чате. Поставь условие готовности, попроси повторить проверку по таймеру или дай агенту разобрать локальные изменения перед релизом.",
    examples: [
      {
        title: "Работай до проверяемого результата",
        description: "Задай итог, команду проверки и лимит ходов. Если проверка проходит, отдельный оценщик решает, достигнута ли цель. Цель можно поставить на паузу, продолжить или остановить.",
        example: '/goal Исправь расчёт скидки --verify "bun test checkout" --turns 12',
      },
      {
        title: "Возвращайся к задаче по таймеру",
        description: "Chorux повторяет запрос в этом чате с заданным интервалом и числом запусков. Цикл ждёт, пока чат освободится, и работает, пока запущен локальный движок.",
        example: "/loop 5m --runs 3 Проверь, закончилась ли локальная сборка",
      },
    ],
    workflows: [
      ["План согласован до правок", "Агент исследует проект в режиме чтения и предлагает план. После твоего подтверждения шаги можно отслеживать в чате."],
      ["Свои проверки для релиза", "Отдельный проверяющий читает локальный diff. /ship пытается исправить блокирующие замечания и повторить проверки."],
      ["Проверка на реальном проекте", "Запусти существующий тест или проверь наблюдаемое поведение в локальном превью и получи результат рядом с изменениями."],
      ["Готовые сценарии для команды", "Сценарии QA, миграции, ревью и подготовки релиза требуют сохранить конкретное подтверждение результата."],
      ["Вернись к контрольной точке", "Восстанови отслеженные изменения в файлах, историю чата или и то и другое."],
      ["Узнай, где агент застревает", "Локальный аудит показывает незавершённые задачи, повторяющиеся сбои проверок и замеры задержек."],
    ],
    goalsLink: "Как работают цели и циклы",
    tools: "Всё, что нужно агенту по ходу работы",
    toolsIntro: "У движка семь базовых инструментов для файлов, поиска, команд и субагентов. Через ToolSearch модель получает полные схемы дополнительных инструментов и подключённых MCP-серверов по мере необходимости.",
    toolTopics: [
      ["Разобраться в незнакомом репозитории", "RepoMap находит точки входа и связи между файлами. Подключённый LSP даёт определения, ссылки и диагностику после правок."],
      ["Пощупать результат в браузере и на экране", "Открой локальную страницу, заполни форму, проверь селектор, посмотри консоль или сними скриншот. На macOS работает Chorux Glide — нативный AX-контроллер с плавным курсором и HUD-оверлеем."],
      ["Запустить тесты и следить за процессами", "Фоновый dev-сервер, вывод сборки и ввод в интерактивный терминал доступны агенту через инструменты процесса."],
      ["Попросить помощи по делу", "Отдельный агент может исследовать часть задачи, советник ответит на узкий вопрос, а агент предложит тебе варианты в чате, когда без решения работа остановится."],
      ["Подключить инструменты проекта", "Дай агенту ссылку на репозиторий со скиллом. Примеры и вспомогательные файлы сохраняются, скилл доступен без перезапуска. Расширяй набор плагинами и MCP или подключи fal и Supabase из чата."],
      ["Показать то, что нужно проверить", "Агент может открыть локальное превью или HTML в Canvas. Diff и вывод проверок остаются в задаче, а новые правки помечают прежнее подтверждение устаревшим."],
    ],
    toolsLink: "Справочник инструментов",
    architectureLink: "Как устроено ядро",
  },
  en: {
    commands: "Set a goal. Repeat a check. Get ready to ship.",
    commandsIntro: "Start a workflow right in the chat. Define an acceptance condition, run a recurring check, or have the agent review your working tree before release.",
    examples: [
      {
        title: "Work toward a verifiable outcome",
        description: "Set an outcome, verification command, and turn limit. When the command passes, a separate evaluator judges whether the goal is met. Pause, resume, or stop a goal from the chat.",
        example: '/goal Fix discount calculation --verify "bun test checkout" --turns 12',
      },
      {
        title: "Check back on a timer",
        description: "Chorux repeats the request in this chat at the interval and run count you specify. It waits for a busy chat to free up and runs while the local engine is active.",
        example: "/loop 5m --runs 3 Check whether the local build finished",
      },
    ],
    workflows: [
      ["Approve the plan before edits", "The agent explores in read-only mode and proposes a plan. Once you approve it, follow the steps in chat."],
      ["Review and fix blockers", "A separate verifier reads the local diff. /ship attempts to fix blocking findings and rerun the checks."],
      ["Check the actual project", "Run an existing test or check observable behavior in the local preview, with the result saved alongside the change."],
      ["Run a team workflow", "Use versioned QA, migration, review, and release-readiness workflows that require concrete evidence."],
      ["Return to a checkpoint", "Restore tracked file changes, chat history, or both."],
      ["See where work gets stuck", "The local audit shows unfinished tasks, recurring check failures, and latency measurements."],
    ],
    goalsLink: "How goals and loops work",
    tools: "Tools for the work beyond the prompt",
    toolsIntro: "The engine has seven core tools for files, search, commands, and subagents. ToolSearch gives the model full schemas for extra tools and connected MCP servers as it needs them.",
    toolTopics: [
      ["Find your way around a repo", "RepoMap surfaces entry points and file relationships. A connected language server provides definitions, references, and diagnostics after edits."],
      ["Try it in a browser and on desktop", "Open a local page, fill a form, check a selector, read the console, or capture a screenshot. On macOS, Chorux Glide drives native apps via Accessibility with a smooth cursor and floating HUD overlay."],
      ["Run tests and watch processes", "The agent can start a development server in the background, read build output, and send input to an interactive terminal."],
      ["Bring in help on a specific question", "Delegate research to a subagent, consult an advisor on a narrow issue, or get a structured question in chat when a decision blocks progress."],
      ["Connect tools for your project", "Give the agent a skill repository. Examples and supporting files are preserved, and the skill is callable without restarting. Extend the workspace with plugins and MCP, or connect fal and Supabase in chat."],
      ["Bring the result into view", "The agent can open a local preview or HTML in Canvas. Diffs and checks stay with the task, and new edits mark earlier verification as stale."],
    ],
    toolsLink: "Tool reference",
    architectureLink: "Explore the engine",
  },
  zh: {
    commands: "设定目标、定时检查、准备发布",
    commandsIntro: "在对话中启动工作流程。定义验收条件、按时重复检查，或在发布前让智能体审查本地改动。",
    examples: [
      {
        title: "推进可验证的目标",
        description: "指定目标、验证命令与轮数上限。命令通过后，由独立评估者判断目标是否达成。可以在对话中暂停、恢复或停止目标。",
        example: '/goal 修复折扣计算 --verify "bun test checkout" --turns 12',
      },
      {
        title: "按设定间隔重复检查",
        description: "Chorux 在当前对话中按指定的间隔和次数重复任务。如果对话正忙，就等待对话空闲。循环需要本地引擎持续运行。",
        example: "/loop 5m --runs 3 检查本地构建是否结束",
      },
    ],
    workflows: [
      ["修改之前先确认计划", "智能体以只读模式探索项目并提出计划。确认后，可在对话中查看各步骤的进度。"],
      ["审查并修复阻塞问题", "独立验证者检查本地差异。/ship 会尝试修复阻塞问题并重新运行检查。"],
      ["验证真实项目", "运行项目已有测试，或在本地预览中检查可观察到的行为。结果与改动一起保留。"],
      ["使用团队工作流程", "运行带版本的 QA、迁移、审查和发布准备流程，每项流程都要求提供具体证据。"],
      ["回到检查点", "恢复追踪到的文件改动、聊天记录，或同时恢复两者。"],
      ["找出工作卡住的地方", "本地审计会展示未完成的任务、反复失败的检查和延迟实测数据。"],
    ],
    goalsLink: "了解目标和循环",
    tools: "让智能体动手的工具",
    toolsIntro: "引擎有七种用于文件、搜索、命令和子智能体的核心工具。ToolSearch 按需提供其他工具和已连接 MCP 服务的完整调用定义。",
    toolTopics: [
      ["快速理解陌生代码库", "RepoMap 查找入口和文件之间的关系。连接语言服务器后，可查看定义、引用和修改后的诊断。"],
      ["在浏览器和桌面端验证结果", "打开本地页面、填写表单、检查选择器、读取控制台或截图。在 macOS 上可通过 Chorux Glide 原生辅助功能控制器驱动桌面应用，并配有平滑光标与 HUD 浮层。"],
      ["运行测试并跟踪进程", "在后台启动开发服务器、查看构建输出，并向交互式终端发送输入。"],
      ["就具体问题请其他人协助", "把研究任务交给子智能体，向顾问询问具体问题，或在需要你做决定时在对话中展示选项。"],
      ["连接项目需要的工具", "把技能仓库交给智能体。示例和辅助文件会保留，安装后可直接使用。用插件和 MCP 扩展工作台，也能在对话中连接 fal 和 Supabase。"],
      ["把结果放在眼前", "智能体可在 Canvas 打开本地预览或 HTML。差异和检查随任务保留，新改动会将旧验证标记为过期。"],
    ],
    toolsLink: "工具参考",
    architectureLink: "了解引擎架构",
  },
} satisfies Record<"ru" | "en" | "zh", HarnessCopy>;
