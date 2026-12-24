import type { PROVIDERS, LINEAGE, FAQ, HONEST, ChangelogEntry, CHANGELOG, ROADMAP } from "./site";

export const PROVIDERS_RU = [
  {
    label: "OpenCode Zen",
    protocol: "OpenAI-compatible",
    baseUrl: "https://opencode.ai/zen/v1",
    defaultModel: "deepseek-v4.1-flash",
    env: "OPENCODE_API_KEY",
    note: "Пресет из коробки. Auth импортируется из локальной установки OpenCode.",
  },
  {
    label: "Anthropic",
    protocol: "Messages API",
    baseUrl: "api.anthropic.com",
    defaultModel: "claude-sonnet-5",
    env: "ANTHROPIC_API_KEY",
    note: "Нативный streaming, thinking-блоки, две точки prompt-кэша.",
  },
  {
    label: "OpenAI",
    protocol: "Chat Completions",
    baseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-5.4",
    env: "OPENAI_API_KEY",
    note: "Модели из Responses API пока не подключены.",
  },
  {
    label: "OpenRouter",
    protocol: "OpenAI-compatible",
    baseUrl: "https://openrouter.ai/api/v1",
    defaultModel: "openai/gpt-5.4-mini",
    env: "OPENROUTER_API_KEY",
    note: "Один ключ — почти весь каталог.",
  },
  {
    label: "DeepSeek",
    protocol: "OpenAI-compatible",
    baseUrl: "https://api.deepseek.com",
    defaultModel: "deepseek-v4-flash",
    env: "DEEPSEEK_API_KEY",
    note: "Дешёвый worker для swarm.",
  },
  {
    label: "Google Gemini",
    protocol: "Gemini API",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    defaultModel: "gemini-4-hydrogen",
    env: "GEMINI_API_KEY",
    note: "Нативный Gemini v1beta streaming, thinking, мультимодальные tool-вызовы и 1M контекст.",
  },
  {
    label: "xAI",
    protocol: "OpenAI-compatible",
    baseUrl: "https://api.x.ai/v1",
    defaultModel: "grok-4.5",
    env: "XAI_API_KEY",
    note: "",
  },
  {
    label: "Groq",
    protocol: "OpenAI-compatible",
    baseUrl: "https://api.groq.com/openai/v1",
    defaultModel: "openai/gpt-oss-120b",
    env: "GROQ_API_KEY",
    note: "Быстрые worker'ы с открытыми весами.",
  },
  {
    label: "Mistral",
    protocol: "OpenAI-compatible",
    baseUrl: "https://api.mistral.ai/v1",
    defaultModel: "mistral-large-latest",
    env: "MISTRAL_API_KEY",
    note: "",
  },
  {
    label: "Together AI",
    protocol: "OpenAI-compatible",
    baseUrl: "https://api.together.xyz/v1",
    defaultModel: "deepseek-ai/DeepSeek-V4.1-Flash",
    env: "TOGETHER_API_KEY",
    note: "",
  },
  {
    label: "Fireworks AI",
    protocol: "OpenAI-compatible",
    baseUrl: "https://api.fireworks.ai/inference/v1",
    defaultModel: "deepseek-v4p1-flash",
    env: "FIREWORKS_API_KEY",
    note: "",
  },
  {
    label: "Cerebras",
    protocol: "OpenAI-compatible",
    baseUrl: "https://api.cerebras.ai/v1",
    defaultModel: "gpt-oss-120b",
    env: "CEREBRAS_API_KEY",
    note: "",
  },
  {
    label: "NVIDIA NIM",
    protocol: "OpenAI-compatible",
    baseUrl: "https://integrate.api.nvidia.com/v1",
    defaultModel: "deepseek-v4.1-flash",
    env: "NVIDIA_API_KEY",
    note: "",
  },
  {
    label: "Ollama",
    protocol: "OpenAI-compatible",
    baseUrl: "http://localhost:11434/v1",
    defaultModel: "qwen3-coder:30b",
    env: "OLLAMA_API_KEY",
    note: "Локально. Ключ не нужен.",
    local: true,
  },
  {
    label: "LM Studio",
    protocol: "OpenAI-compatible",
    baseUrl: "http://127.0.0.1:1234/v1",
    defaultModel: "qwen/qwen3-coder-30b",
    env: "LMSTUDIO_API_KEY",
    note: "Локально. Ключ не нужен.",
    local: true,
  },
  {
    label: "Custom endpoint",
    protocol: "OpenAI-compatible",
    baseUrl: "any base URL",
    defaultModel: "any model id",
    env: "CUSTOM_API_KEY",
    note: "Всё, что говорит на /chat/completions.",
  },
  {
    label: "Offline demo",
    protocol: "mock",
    baseUrl: "in-process",
    defaultModel: "mock-chorux-1",
    env: "—",
    note: "Детерминированный провайдер для работы над UI и e2e.",
    local: true,
  },
] satisfies typeof PROVIDERS;

export const LINEAGE_RU = [
  {
    from: "Claude Code",
    took: [
      "Поверхность из 24 tool'ов и правило golden-seven",
      "Кэширование prompt'а двумя блоками с неизменяемым префиксом",
      "Read-before-Edit на content hash",
      "Spill-to-file вместо обрезки по head/tail",
      "Трёхуровневая компакция с дайджестом из девяти секций",
    ],
    skipped:
      "Закрытый harness. Проприетарный код не копировался: реализация clean-room и проверена тестами против wire-протокола.",
  },
  {
    from: "OpenCode",
    took: [
      "Bun + TypeScript монорепозиторий с разделением на локальный сервер и клиент",
      "SQLite для сессий и сырой истории",
      "Tauri как десктопная оболочка",
      "Форма конфигурации провайдеров и импорт auth из существующей установки",
    ],
    skipped: "TUI и системный prompt, который отправляет все tool-схемы на каждом ходу.",
  },
  {
    from: "Codex",
    took: [
      "Stateful-сервер, чтобы запуск переживал закрытое окно",
      "State machine цели с ограниченными автономными циклами",
      "Независимый verifier, который может отклонить работу",
    ],
    skipped:
      "Обрезка длинного вывода tool'ов по head/tail. Мы сбрасываем его в файл и отдаём head, tail и карту структуры.",
  },
  {
    from: "Pi",
    took: [
      "Маленький, читаемый цикл, который можно понять за один присест",
      "Минимальный prompt для worker'а, чтобы флот стартовал мгновенно",
    ],
    skipped:
      "Его сознательные пропуски. Checkpoint'ы, права, компакция и оркестрация — это и есть работа здесь.",
  },
] satisfies typeof LINEAGE;

export const FAQ_RU = [
  {
    q: "Chorux — это форк Claude Code?",
    a: "Нет. Это независимая реализация, написанная по публичному поведению и наблюдаемым wire-форматам. То, что делает Claude Code приятным, — имена tool'ов, закон read-before-edit, стратегия компакции — реализовано заново и покрыто нашими тестами. Проприетарный код не используется.",
  },
  {
    q: "Нужна подписка на Claude?",
    a: "Нет. Chorux работает с любым провайдером, которого вы принесёте: Anthropic, OpenAI, OpenRouter, DeepSeek, Gemini, xAI, Groq, Mistral, Together, Fireworks, Cerebras, NVIDIA NIM или локальный Ollama либо LM Studio. Если вы уже пользуетесь OpenCode, его сохранённые креды импортируются из «Settings».",
  },
  {
    q: "Что такое Ultracode?",
    a: "Режим оркестрации. Ваш ход превращается в небольшой JavaScript-скрипт, который выполняется в VM с урезанными возможностями и запускает worker'ов через spawnAgent, runTeam и verifyDiff. Worker'ы идут параллельно за write-scope-локами, изолированные worktree сливаются обратно, а verifier обязателен, прежде чем запуск сообщит об успехе.",
  },
  {
    q: "Почему Tauri, а не Electron?",
    a: "Оболочке нужно только запустить процесс и показать web view. Tauri 2 компилируется в небольшой нативный бинарник, который поднимает встроенный Bun-сервер, ждёт health check и грузит UI с того же origin. Закрытие приложения останавливает sidecar.",
  },
  {
    q: "Работает ли это офлайн?",
    a: "С Ollama или LM Studio — да. Есть и детерминированный mock-провайдер (CHORUX_MOCK=1): он пишет небольшой dashboard, отдаёт его и открывает canvas — на нём же крутится e2e-набор.",
  },
  {
    q: "Код уходит куда-то, кроме моего провайдера?",
    a: "Нет. Сервер слушает loopback, телеметрии и аккаунта нет. Ключи лежат в локальной SQLite внутри директории с правами 0700, а API возвращает только hasKey, никогда сам ключ.",
  },
  {
    q: "Windows и Linux?",
    a: "Установщики для macOS Apple Silicon (M1–M5), Intel Mac и Windows x64 публикуются в GitHub Releases. Сборки под Linux в глобальном плане развития; сейчас Linux запускается из исходников через bun run dev.",
  },
  {
    q: "Когда открывается исходный код?",
    a: "Исходный код открыт под MIT. Сайт получает счётчик звёзд из GitHub.",
  },
] satisfies typeof FAQ;

export const HONEST_RU = [
  {
    area: "Параллельные worker'ы",
    chorux: "Пул Ultracode, 16 по умолчанию, жёсткий предел 1 000",
    other: "Попросить, или два терминала",
  },
  {
    area: "Проверка",
    chorux: "Обязательный verifier на каждый запуск, review diff в пределах скоупа",
    other: "Редко, если вообще",
  },
  {
    area: "Checkpoint'ы",
    chorux: "Снимок shadow-git перед каждой записью, откат в один клик",
    other: "Руками через git или никак",
  },
  {
    area: "Длинный вывод",
    chorux: "Сбрасывается на диск вместе с head, tail и картой структуры",
    other: "Обрезается посередине",
  },
  {
    area: "Давление на контекст",
    chorux: "Микро-, авто- и полная компакция с circuit breaker",
    other: "Предупреждение, потом ошибка",
  },
  {
    area: "Десктопная оболочка",
    chorux: "Tauri 2, нативный бинарник, встроенный Bun-sidecar",
    other: "Electron или окно терминала",
  },
  {
    area: "Привязка к вендору",
    chorux: "17 пресетов провайдеров, свой base URL, локальные модели",
    other: "Один вендор",
  },
  {
    area: "OS-песочница",
    chorux: "Пока нет — опасные команды спрашивают подтверждение",
    other: "По-разному; часто тот же пробел",
  },
] satisfies typeof HONEST;

export const CHANGELOG_RU: ChangelogEntry[] = [
  {
    version: "0.6.1",
    date: "2026-12-24",
    tag: "патч",
    title: "Исправление скрытых отчётов в Summary и Dot + чистые превью",
    highlights: ["Отчёты всегда видны", "Фикс голосовых сводок", "Превью без **", "Юнит-тесты"],
    items: [
      "Исправлено пропадание отчётов внутрь «Thinking» (`chat-grouping.ts`, `Chat.tsx`, `BotsShell.tsx`): самостоятельные сообщения (`dot_voice_note`, `dot_call_summary`, `proactive_update`, `worker_routine_report`, `routine_attention`, `approval-decision`), скрытые фоновые триггеры и завершённые ответы без `tool_call` теперь всегда остаются видны прямо в ленте чата вместо сворачивания в шаг `Note`.",
      "Сообщения только с вложениями в режиме Summary: ответы со скриншотами или файлами без текста (например, `GlideSendScreenshot`) больше не скрываются.",
      "Чистые превью свёрнутых отчётов в Dot и Bots: из `.bot-archived-report-text` убраны сырые маркеры markdown (`**`, `__`, `` ` ``).",
    ],
  },
  {
    version: "0.6.0",
    date: "2026-12-23",
    tag: "крупный релиз",
    title: "Dot, единый Live-голос и Dynamic Island в чёлке MacBook, Glide v5 и быстрый старт",
    highlights: ["Dot-оркестратор", "Live-голос + Dynamic Island", "Glide v5 (120 шагов)", "Голосовые аппрувы", "Мастер первого запуска", "Редизайн UI"],
    items: [
      "Dot — личный постоянный оркестратор: плавное переключение между Chorux, Bots и единым диалогом с Dot, который сам управляет ботами, следит за бюджетом, синхронизируется с Telegram, присылает папки с отчётами и держит задачи в раскрываемой панели Activity.",
      "Единый Live-голос и MacBook Notch Dynamic Island: звонки с Dot, Chorux Harness и любым ботом через Gemini Live, OpenAI Realtime или опциональный Local Live Voice Pack. Капсула с жидкими волнами Apple Liquid Glass плавает поверх чата без сдвига интерфейса; нативный Dynamic Island в чёлке MacBook показывает статус Glide и фоновых задач, зовёт голосом при блокерах или завершении миссий в муте и даёт подтверждать разрешения (`ResolveApproval`) и отвечать на вопросы (`AnswerAgentQuestion`) голосом.",
      "Chorux Glide v5 (автономные миссии до 120 шагов): нативный `chorux-ax-helper` теперь встроен прямо в macOS DMG (Apple Silicon и Intel). Добавлен ввод Unicode через `paste`, приоритетный Accessibility-поиск по контенту (Gmail, Chrome, поиск), надёжное переключение Telegram и других приложений, реальные скриншоты `GlideSendScreenshot`, антилуп-защита и глубокая связка со всеми разделами Chorux.",
      "Мастер первого запуска (`WelcomeSetupModal`): сразу при первом входе предлагает подключить Google Gemini (быстро + открывает Gemini Live и Glide), OpenCode / OpenCode Go (все модели одним ключом + импорт в 1 клик), подписку ChatGPT (OAuth), Anthropic, OpenAI, OpenRouter или локальный Ollama.",
      "Флагманская полировка UI и встроенная телеметрия: статус выполнения и кликабельные токены/стоимость перенесены прямо в верхнюю шапку `.chat-head` без лишней полосы; единый стиль объёмных пилюль в тёмной и светлой (Paper Light) темах; встроенная зелёная кнопка обновлений с GitHub Releases.",
    ],
  },
  {
    version: "0.5.1",
    date: "2026-12-17",
    tag: "релиз",
    title: "Единый Work + Code контур, проверенные кириллические PDF и графики, карточки результатов и надёжность ботов",
    highlights: ["Work + Code без сброса", "Кириллические PDF и графики", "Проверка XLSX/CSV", "Карточки артефактов", "Восстановление ботов"],
    items: [
      "Единая маршрутизация в одной сессии (`classifyTurnOutcome`): различает рабочие задачи, правки кода, смешанные запросы и read-only ревью на русском и английском с учётом вложений и предыдущих артефактов — без переключения режимов, потери контекста и расширения `permissions`.",
      "Инструмент `Deliverable` (`inspect_table`, `write_table`, `render_chart`, `render_pdf`): программно считает метрики (защита от нулевого знаменателя, пропусков и дублей), собирает PNG/SVG-графики и версионные (`v1`, `v2`, ...) PDF в каталоге сессии без засорения репозитория, повторно открывает XLSX/CSV со сверкой итогов, проверяет встроенные кириллические шрифты, извлечение текста и рендер всех страниц без обрезки полей, изолирует CSV/PDF как недоверенные данные и убивает дочерние процессы при отмене.",
      "Карточки результатов в Desktop-чате: превью графиков и первой страницы PDF, бейджи формата/версии/проверки, краткий вывод, источник, путь и кнопки «Открыть» и «Показать в папке» — сохраняются после перезапуска сервера и приложения.",
      "Восстановление делегаций и расписаний ботов: корректное восстановление прерванных запусков после рестарта и защита от гонок общих сессий через `activePins`.",
    ],
  },
  {
    version: "0.5.0",
    date: "2026-12-17",
    tag: "крупный релиз",
    title: "Chorux Glide, Chief of Staff, доски задач, миссии ботов, мультимодельный роутинг и живые ответы",
    highlights: ["Chorux Glide (macOS AX)", "Chief of Staff", "Tasks / Made / Usage", "Миссии ботов", "Тирный роутинг", "CLI-оркестраторы"],
    items: [
      "Chorux Glide (`SuperComputer` + `chorux-ax-helper`): нативный контроллер macOS через Accessibility и ScreenCaptureKit с плавным курсором и плавающим HUD-оверлеем (`drive`, `guide`, `background`, `dry-run`), мгновенными EN/RU-командами без LLM, настраиваемой Decision Model (`Settings → Chorux Glide`), экстренной остановкой по `Esc`, жёсткой защитой от доступа к менеджерам паролей и терминалам, DAG-верификацией `VerifiedPlanExecutor` (F01–F12) и улучшенным `DesktopControl` (`set_ax_value`, клики от окна, батчи до 15 шагов, FIFO-блокировки).",
      "Chief of Staff и рабочие доски (`ChiefOfStaffBoard`, `TasksBoard`, `MadeBoard`, `UsageBoard`): автоматический поиск незавершённых дел в диалогах на RU/EN вместе с аппрувами, вопросами, находками ботов и паузами; единая доска Tasks (канбан/список), галерея результатов Made (файлы, брифы, отчёты) и аналитика Usage & Cost за 7–90 дней с экспортом в CSV.",
      "Автономные миссии ботов и защищённый планировщик: циклы `monitor` и `goal` с чекпоинтами, дедупликацией, ротацией источников, проверкой живых фактов перед `DONE`/`QUIET`, фидбеком (`more`/`less`), ручной передачей браузера по кнопке `Continue`, защитой от гонок, экспоненциальным backoff при сбоях сети, circuit breaker на 60 минут и ротацией контекста на `35k`.",
      "Мультимодельный роутинг ботов и лимиты расходов (`Settings → Routing`): автоматическое распределение ходов по уровням **Mechanical** (браузер/клики/проверки), **Creative** (тексты/исследования) и **Orchestrator** (стратегия/аудиты) с пресетами `Balanced`, `Economy`, `Quality`, `Single`, `Custom`, RU/EN нечётким поиском моделей, дневными лимитами USD/токенов, капами на запуск и режимом экономии.",
      "Внешние CLI-оркестраторы и обновлённый каталог моделей: поддержка локальных **Codex**, **Claude Code** и **Antigravity (`agy`)** с автоопределением моделей; добавлен пресет **OpenCode Go** (`deepseek-v4.1-flash`, `deepseek-v4-pro`, `glm-5.3`, `claude-haiku-5-5`, `gpt-6-luna`, `kimi-k3`, `qwen3.8-max`) и расширен каталог бесплатных моделей **OpenCode Zen**.",
      "Умный движок, живые ответы без шаблона и UI-полировка: пре-индексированные **Context Briefs** для сабагентов, **Loop Guard** от зацикливаний, живые ответы без навязанных заголовков и пустых «Что нужно от вас: Ничего», повышенные потолки контекста для ботов/рутин (`90k` / `60k`), апгрейд cookie браузера до 30 дней, детекция **Ego-Lite CDP**, темы **Obsidian (Linear)** и **Paper Light**, быстрое автоименование чатов, обновлённый `CreateBot` и фикс автоскролла.",
    ],
  },
  {
    version: "0.4.0",
    date: "2026-12-06",
    tag: "релиз",
    title: "Credential Vault и 2FA TOTP, Watchers & Inbox, режимы питания, Teach-a-Task и удаление ботов",
    highlights: ["Credential Vault + TOTP", "Watchers & Inbox", "Питание и демон", "Teach-a-Task", "Быстрое удаление ботов"],
    items: [
      "Зашифрованный Credential Vault и живой 2FA TOTP: хранит логины, пароли и Base32 TOTP-секреты в Keychain / AES-256-GCM с привязкой к доменам и нулевой утечкой в промпты (`list_credentials`, `fill_credential`).",
      "Watchers & Proactive Inbox 24/7 (`Settings → Watchers & Inbox` + инструмент `Watchers`): отслеживают изменения страниц, RSS/Atom, события GitHub и входящие вебхуки с автоматическим запуском ботов.",
      "Режимы питания ноутбука, Wake Catch-Up и macOS-демон: профили `Performance`, `Balanced`, `Eco`, пауза в Low Power Mode, отчёт пробуждений и установка `LaunchAgent` в 1 клик.",
      "Teach-a-Task (`Live Browser → Teach`) и удобное удаление ботов: запись браузерных действий в переиспользуемые скиллы `SKILL.md` и быстрое удаление с подтверждением прямо с карточек в списке ботов и из шапки.",
    ],
  },
  {
    version: "0.3.1",
    date: "2026-12-05",
    tag: "релиз",
    title: "Автообновление из GitHub, FindSymbol, Skill Studio и пресеты роутинга",
    highlights: ["Автообновление", "Индекс FindSymbol", "Точечные тесты", "Импорт Claude/Cursor", "Skill Studio", "Пресеты роутинга"],
    items: [
      "Встроенное автообновление из GitHub: проверка новых релизов раз в час и по кнопке в Настройках, сверка `SHA256SUMS`, загрузка с прогрессом и установка `.dmg` на macOS / `.exe` на Windows в 1 клик (с бейджем `Update` в сайдбаре).",
      "Мгновенный индекс символов (`FindSymbol`) и точечные тесты: поиск функций/классов по TS/JS, Python, Rust и Go на фоновом воркере за миллисекунды, а `/verify` автоматически подбирает и запускает только затронутые тесты.",
      "Миграция из Claude Code / Cursor в 1 клик и Skill Studio: перенос правил (`CLAUDE.md`, `.cursorrules`, `.cursor/rules`), скиллов и MCP-конфигов, плюс упаковка любого удачного диалога в переиспользуемый `SKILL.md` через `/create-skill` или `Save session as Skill`.",
      "Пресеты роутинга «Цена / Качество» и плавность ленты: добавлены готовые профили `Balanced`, `Speed / Economy` и `Max Quality`, включён `content-visibility: auto` для длинных тредов и исправлено открытие экрана Settings.",
    ],
  },
  {
    version: "0.3.0",
    date: "2026-12-05",
    tag: "крупный релиз",
    title: "Нативный Gemini, глобальное обновление моделей, скорость движка и редизайн UI",
    highlights: ["Нативный Gemini /v1beta", "Роутинг быстрых моделей", "LSP-диагностика", "26x CustomSelect", "Передача браузерных сессий"],
    items: [
      "Нативный Google Gemini и глобальное обновление моделей: пресет `google` переведён на нативный `/v1beta` (`gemini-4-hydrogen` по умолчанию), добавлена загрузка полного каталога `/v1beta/models?pageSize=1000` с умной фильтрацией, сохранение живого списка моделей для всех провайдеров (`POST /api/settings/providers/:providerId/models`) и виджет `Provider Quota` (запросы за сегодня, отсчёт до `00:00 PT`, парсинг 429 `RetryInfo`/`QuotaFailure` и ссылка на AI Studio).",
      "Ускорение движка и роутинг быстрых моделей: добавлена очистка устаревших `tool_result` в памяти перед отправкой в LLM (`pruneStaleToolResults`) и маршрутизация фоновой компакции и лёгких сабагентов (`explore`, `research`, `summary`) на быстрые модели (`fastProviderForSession`).",
      "UX уровня IDE и живая диагностика кода: добавлен эндпоинт `/api/sessions/:sessionId/diagnostics` и кнопка «Fix errors» над композером при ошибках LSP, сворачиваемые кластеры исследовательских вызовов (`ReadExploreCluster`) и строка чекпоинтов со статистикой diff (`+N / -M`) и двухшаговым подтверждением отката.",
      "Единые графитовые селекты и надёжное медиа: все 26 нативных `<select>` по всему приложению заменены на портальный `CustomSelect`, внешние изображения/PDF из `/tmp` теперь копируются в `attachmentsDir/read-media/`, добавлены встроенные карточки `<video>` и аккуратные заглушки `ImageOff`/`Film`, а также исправлена вёрстка поповера контекста.",
      "Боты, сессии браузера и стабильность: добавлено расширение Chrome Social Tab с передачей сессий (`ShareBrowserSession` и наследованием в `CreateBot`), исправлены падения `SingletonLock` / `The browser closed.`, устранён повтор проактивных отчётов автопилота, добавлена перестановка проектов перетаскиванием в сайдбаре и усилена безопасность Keychain/OAuth и голосового VAD.",
    ],
  },
  {
    version: "0.2.7",
    date: "2026-12-04",
    tag: "фикс",
    title: "Исправление входа через ChatGPT на macOS",
    items: [
      "Вход в ChatGPT на macOS: крупные OAuth-сессии сохраняются атомарно в локальный файл с правами только для владельца при сохранении совместимости с Keychain и понятными сообщениями об ошибках.",
    ],
  },
  {
    version: "0.2.6",
    date: "2026-12-02",
    tag: "bots beta",
    items: [
      "Полная прозрачность работы ботов прямо в ленте: исправлена группировка промежуточных `tool_results` шагов и добавлена потоковая подписка на `tool.start`/`tool.end` с интерактивными плашками действий `X/Y >` на базе `ToolCard` (параметры, полный вывод, diff и ошибки).",
      "Инспекция субагентов, поручений `#W` и групповых ходов: в `bot_works` и групповых ходах сохраняются `workerSessionId`, длительность и счётчик инструментов; добавлен эндпоинт `/api/bots/sessions/:sessionId/trace`, раскрывающиеся полосы `Launched N subagents [done] >`, карточки `[ − ] Skipped` для пропущенных `[PASS]` ходов и просмотр полного лога из чата и инспектора.",
      "Визуальное обновление Bots: верхняя панель быстрого переключения аватаров с бейджами, контрастные тёплые пузыри сообщений пользователя, метаданные спикеров и сворачиваемые групповые раунды.",
    ],
  },
  {
    version: "0.2.5",
    date: "2026-12-01",
    tag: "bots beta",
    items: [
      "Командная архитектура DS-Bot и Chief-координатор: в `@chorux/bots` интегрирован движок на базе Fei-Craft/DS-Bot (Apache-2.0) с 20 инструментами, главным ботом `Chief` (создание/обновление ботов и групп, кнопка `+ Chief` в один клик), SQLite-реестром делегирования `#W` (`DelegateWork`, `AskBack`, `AnswerWork`, `NoteBot`), защитой от циклов ожидания и идемпотентностью по `request_id`.",
      "Настоящие групповые чаты ботов: добавлены общие комнаты (`Team Room` + `+ New group`), режимы ответа `Admin triages` и `Everyone`, автодополнение `@Имя` / `@all` / `@все`, пропуск `[PASS]`, закреплённое правило комнаты, общий список задач и вкладка инспектора для участников и задач.",
      "Структурированная Markdown-память, архив и двусторонний Telegram: добавлены `MEMORY.md` и `[[topics]]` (личные/групповые/командные) с BM25-поиском, защитой от утечки ключей и повторного добавления, вкладка `Memory` в инспекторе, поиск по истории вызовов (`ReadOwnChat`, `ReadGroupChat`) и двусторонний Telegram-мост с привязкой к любому боту или группе.",
    ],
  },
  {
    version: "0.2.4",
    date: "2026-12-01",
    tag: "bots beta",
    items: [
      "Полноценная работа 24/7 без искусственных лимитов шагов: снят жёсткий потолок в 500 шагов в `QueryEngine`, убраны ограничения (`24`/`40`) у агентских ботов и рутин (остаётся защита от зацикливания, ручной стоп и лимиты бюджета), а `/loop` получил режим `--forever` (интервалы до 24ч, до 1000 запусков или бесконечно через перезапуски).",
      "Умное ожидание без расхода токенов: добавлен встроенный инструмент `Wait` для локального ожидания таймера, появления/изменения файла, ответа или изменения URL и локальных проверок с нулевым расходом LLM-токенов, статусом «Waiting (0 tokens)» и мгновенным пробуждением при новом сообщении пользователя.",
      "Прозрачный счётчик токенов и стоимости в реальном времени: расширена таблица цен для DeepSeek R1/V3, Kimi/Moonshot, Claude, OpenAI, Gemini, Qwen и облачных OpenAI-совместимых шлюзов; добавлен поток событий `run.usage` и кликабельный виджет расшифровки (input / cached / output / цена прогона и всей ветки) прямо в чате и в окне Bots.",
    ],
  },
  {
    version: "0.2.3",
    date: "2026-12-01",
    tag: "bots beta",
    items: [
      "Исправлены падения ботов в исследованиях на лимите шагов (`max_turns`): добавлено предупреждение перед лимитом и финальный шаг синтеза без инструментов (`finalizeOnBudget`), увеличены лимиты воркеров (`24` / `16` ходов), а `extractWorkerSummary` сохраняет собранные URL и факты вместо потери результата.",
      "Исправлена ошибка Kimi / Moonshot и OpenAI-совместимых провайдеров (`HTTP 400: tools.function.parameters.type is required and must be \"object\"`) — `oneOf`-схемы инструментов автоматически нормализуются в `{ type: \"object\", properties, required }`.",
      "Добавлено создание файлов и папок прямо в браузере файлов (кнопки в шапке и `+` на каждой папке) с защитой от перезаписи существующих файлов и новым `/files/mkdir`.",
    ],
  },
  {
    version: "0.2.2",
    date: "2026-12-01",
    tag: "bots beta",
    items: [
      "Устойчивость к сбоям провайдера (в том числе в ночных запусках): исправлен баг нулевых ретраев на `TimeoutError`, добавлено терпеливое ожидание сброса лимитов (до 4 часов суммарно), idle-таймаут потока вместо обрыва долгих генераций и авто-компакция при переполнении контекста.",
      "Стабильность Bots: увеличены таймауты воркеров (`10м`) и research/team (`25м`), `allowedTools` доступны с первого хода, закрыта галлюцинация `<｜DSML｜>` при отключённых инструментах, добавлены ретраи в `BotWatchRunner` и LLM-оценщик Goal.",
      "Выживание при перезапуске: Tauri шлёт мягкий `SIGTERM` и перезапускает упавший sidecar; Chorux и Bots сохраняют активные задачи (`engine`, `bot`, `swarm`, `goal`, `/loop`) в SQLite и автоматически возобновляют их после старта с защитой от crash-loop.",
    ],
  },
  {
    version: "0.2.1",
    date: "2026-12-01",
    tag: "bots beta",
    items: [
      "Быстрые режимы Chat / Build (`⌘.`, `/chat`, `/build`): новые чаты открываются в быстром Chat с `Auto`-рассуждениями, планированием (`TaskCreate` / `EnterPlanMode` / `ExitPlanMode`), `ShowInCanvas`, `Lsp`, `Advisor` и read-only MCP/автоматизациями.",
      "Вопросы и советы отвечают быстро (`standard` effort без навязанного `UpdatePlan`) даже внутри Build-сессий, а git-статус в промпте собирается асинхронно.",
      "Полноценная поддержка не-кодовых задач: motion-видео, маркетинговые стратегии, документы и медиа корректно завершаются без ложной проверки кодовых тестов.",
      "Добавлен инструмент `Automations` для создания, настройки, запуска и управления постоянными расписаниями прямо из диалога.",
    ],
  },
  {
    version: "0.2.0",
    date: "2026-11-30",
    tag: "bots beta",
    items: [
      "Отдельное рабочее пространство Chorux | Bots с режимами Auto, Crew и Agent, долговременной памятью ботов, проактивными вотчерами, рутинами и экспортом скиллов.",
      "Локальные бесплатные коннекторы (GitHub CLI, Apple Mail, Gmail Web, X, LinkedIn, Reddit, произвольные сайты через Chromium Vault и Telegram) с выдачей прав на уровне каждого бота.",
      "Фирменные SVG-иконки LobeHub и брендов в коннекторах, переключателе моделей, чипах доступа и настройках интеграций.",
      "Полная поддержка медиа, документов, файлов и папок для ботов (drag & drop, вставка, выбор файлов/папок) и миниатюры скриншотов прямо в чате.",
      "Встроенный интерактивный браузер в Canvas (живой стрим и управление входом в аккаунт прямо в окне), умная пагинация истории по диалоговым ходам с автоподгрузкой при скролле, ресайз боковой панели и нативные уведомления macOS/Windows с иконкой Chorux.",
      "Сборки Bots Beta для macOS Apple Silicon (M1–M5), Intel Mac и Windows x64.",
    ],
  },
  {
    version: "0.1.1",
    date: "2026-11-28",
    tag: "beta",
    items: [
      "Исправлен запуск команд из чата на Windows и Linux.",
      "Проверка установщика Windows теперь запускает команду из чата.",
    ],
  },
  {
    version: "0.1.0",
    date: "2026-11-26",
    tag: "beta",
    items: [
      "Десктопный интерфейс и движок Bun в одном пакете.",
      "Планы, прогресс задач и результаты проверок в чате и Canvas.",
      "Модели по ролям в Ultracode, области работы и отдельные worktree.",
      "Настройки провайдеров, обнаружение моделей и уровни рассуждений.",
      "Просмотр файлов и документов в Canvas, терминал, полноэкранные скриншоты и откат к контрольной точке.",
      "Навыки с дополнительными файлами, плагины и подключения MCP.",
      "Сборка из исходников и сайт на русском, английском и упрощённом китайском.",
    ],
  },
] satisfies typeof CHANGELOG;

export const ROADMAP_RU = [
  {
    state: "shipped",
    title: "Harness",
    items: [
      "Цикл агента, SSE-streaming, диспетчеризация golden-seven tool'ов",
      "Read-before-Edit на content hash и отказ при устаревшей записи",
      "Spill-to-file для большого вывода",
      "Трёхуровневая компакция с circuit breaker",
      "Checkpoint'ы shadow-git и откат",
      "Plan mode, трекер задач, команды, mailbox, skills",
      "Ленивые схемы ToolSearch",
    ],
  },
  {
    state: "shipped",
    title: "Ultracode и цели",
    items: [
      "Скрипт оркестрации в VM с spawnAgent, runTeam, verifyDiff",
      "Пул из 16, жёсткий предел 1 000 worker'ов",
      "Пересекающиеся write scope выполняются последовательно; worktree сливаются обратно",
      "Контроллер цели с оценщиком и лимитом на ходы и стоимость",
      "Роутинг моделей: архитектор, worker, verifier, оценщик, advisor",
    ],
  },
  {
    state: "shipped",
    title: "Боты, локальные коннекторы и ядро 0.3.0",
    items: [
      "Нативный Google Gemini v1beta, глобальное обновление списка моделей и телеметрия квот/лимитов",
      "Роутинг быстрых моделей для компакции и лёгких воркеров, очистка старых tool-ответов и живая LSP-диагностика",
      "Пространство Chorux | Bots с режимами Auto / Crew / Agent, памятью, рутинами и передачей сессий Chrome Social Tab",
      "Локальные бесплатные коннекторы (GitHub, Apple Mail, Chromium Vault для X / Gmail / LinkedIn / Reddit, Telegram)",
      "Единые графитовые селекты CustomSelect, Live Canvas Browser, видео-карточки и автообновление приложения из GitHub",
      "Сборки для Apple Silicon (M1–M5), Intel Mac и Windows x64",
    ],
  },
  {
    state: "shipped",
    title: "Chorux Glide, Chief of Staff и платформа 0.5.0",
    items: [
      "Chorux Glide (Super Computer Use): нативный Swift-помощник macOS AX и ScreenCaptureKit, плавный курсор с HUD-оверлеем, мгновенные RU/EN-команды, Esc-стоп и защита VerifiedPlanExecutor",
      "Chief of Staff с поиском открытых дел в переписке, а также доски Tasks, Made и Usage & Cost с экспортом CSV",
      "Автономные миссии ботов с проверкой живых доказательств, 3-уровневый роутинг Mechanical/Creative/Orchestrator и лимиты расходов",
      "Внешние CLI-оркестраторы (Codex, Claude Code, Antigravity), пресет OpenCode Go, Context Briefs, Loop Guard и живые ответы без жёсткого шаблона",
      "Темы Obsidian (Linear) и Paper Light, быстрое автоименование чатов и поддержка Ego-Lite CDP",
    ],
  },
  {
    state: "next",
    title: "План развития · Скорость, код и скиллы",
    items: [
      "AST-спекулятивные правки и редактирование по символам для мгновенных рефакторингов без лишних токенов",
      "Фоновый инкрементальный индекс символов проекта для моментального поиска по кодовой базе за ~0 токенов",
      "Умный автопрогон только затронутых тестов и typecheck сразу после серии правок агента",
      "Интерактивная Skill Studio (`/create-skill`): создание, тестирование и упаковка повторяемых сценариев в скиллы прямо из чата",
      "Межботовая оркестрация с обучаемыми браузерными рутинами и новыми коннекторами (Календарь, Notion, Linear, Slack)",
    ],
  },
  {
    state: "shipped",
    title: "Chorux Glide, Chief of Staff и платформа 0.5.0",
    items: [
      "Chorux Glide (Super Computer Use): нативный Swift-помощник macOS AX и ScreenCaptureKit, плавный курсор с HUD-оверлеем, мгновенные RU/EN-команды, Esc-стоп и защита VerifiedPlanExecutor",
      "Chief of Staff с поиском открытых дел в переписке, а также доски Tasks, Made и Usage & Cost с экспортом CSV",
      "Автономные миссии ботов с проверкой живых доказательств, 3-уровневый роутинг Mechanical/Creative/Orchestrator и лимиты расходов",
      "Внешние CLI-оркестраторы (Codex, Claude Code, Antigravity), пресет OpenCode Go, Context Briefs, Loop Guard и живые ответы без жёсткого шаблона",
      "Темы Obsidian (Linear) и Paper Light, быстрое автоименование чатов и поддержка Ego-Lite CDP",
    ],
  },
  {
    state: "next",
    title: "План развития · Платформа, безопасность и SDK",
    items: [
      "Нотаризованные релизы macOS (Developer ID) и пакеты для Linux (AppImage / DEB / RPM) наряду с автообновлением M1–M5, Intel Mac и Windows",
      "Гранулярная песочница ОС для каждого бота и коннектора (Seatbelt, Landlock, AppContainer) с изоляцией папок и сайтов",
      "Зашифрованные переносимые снапшоты: бэкап и перенос ботов, рутин, памяти и Vault-сессий между компьютерами",
      "Открытый Connector SDK и API плагинов для собственных коннекторов, панелей Canvas и адаптеров моделей",
    ],
  },
  {
    state: "never",
    title: "Сознательно не делаем",
    items: [
      "Обязательные облачные подписки и платные места за агентов — local-first, без налога на SaaS",
      "Облачный релей для личных токенов и сессий. Ключи и Browser Vault остаются на вашем устройстве",
      "Телеметрия, скрытый трекинг и навязанная зависимость от одного провайдера",
      "Адаптеры под каждый сторонний CLI-агент. Наш движок сам управляет контекстом, правами и проверкой",
      "Split panes и отдельный Chromium на каждый worktree. Один чистый интерактивный Canvas — это дизайн",
    ],
  },
] satisfies typeof ROADMAP;
