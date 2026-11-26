import type { DocPage } from "./docs";
import { QUICKSTART_COMMANDS, REPOSITORY_URL } from "./github";

export const START_EN: DocPage[] = [
  {
    slug: "quickstart", group: "Start", title: "Quick start", description: "Build Chorux from source and try the offline demo with no model credentials.",
    blocks: [
      { t: "h2", id: "requirements", text: "Requirements" },
      { t: "p", text: "Install Git and Bun 1.4.4 or newer. The offline demo does not require a model account." },
      { t: "h2", id: "run", text: "Start the workspace" },
      { t: "code", lang: "bash", lines: QUICKSTART_COMMANDS },
      { t: "p", text: "Open [http://127.0.0.1:4317](http://127.0.0.1:4317). Use a demo workspace, or set `CHORUX_CWD` to the directory you want the agent to work in." },
      { t: "h2", id: "provider", text: "Connect a model" },
      { t: "p", text: "Open Settings → Providers to connect an API provider, a compatible endpoint, or ChatGPT sign-in where available. Select a model and one of its supported reasoning levels in the composer." },
    ],
  },
  {
    slug: "install", group: "Start", title: "Install and update", description: "Run the local web workspace or build the native macOS app from source.",
    blocks: [
      { t: "h2", id: "source", text: "Run from source" },
      { t: "code", lang: "bash", lines: QUICKSTART_COMMANDS },
      { t: "p", text: "Open [http://127.0.0.1:4317](http://127.0.0.1:4317). For normal work, connect a model in Settings → Providers." },
      { t: "h2", id: "desktop", text: "Build for macOS" },
      { t: "p", text: "Install Rust with rustup and the Xcode Command Line Tools. After installing the dependencies above, run either command from the repository root." },
      { t: "code", lang: "bash", lines: ["bun run dev:desktop", "bun run build:desktop:debug"] },
      { t: "p", text: `The debug .app is in \`apps/desktop/src-tauri/target/debug/bundle/macos/\`. Signed installers will appear on [GitHub Releases](${REPOSITORY_URL}/releases) when available.` },
      { t: "h2", id: "update", text: "Update and back up data" },
      { t: "p", text: "After updating the checkout, reinstall locked dependencies and rebuild the UI. The default data directory is `~/.chorux`. Keep backups private because they can include sessions and connection settings." },
    ],
  },
];

export const START_RU: DocPage[] = [
  {
    slug: "quickstart", group: "Start", title: "Быстрый старт", description: "Соберите Chorux из исходников и запустите офлайн-демо без ключа модели.",
    blocks: [
      { t: "h2", id: "requirements", text: "Что понадобится" },
      { t: "p", text: "Установите Git и Bun 1.4.4 или новее. Офлайн-демо работает без аккаунта модели." },
      { t: "h2", id: "run", text: "Запуск рабочего пространства" },
      { t: "code", lang: "bash", lines: QUICKSTART_COMMANDS },
      { t: "p", text: "Откройте [http://127.0.0.1:4317](http://127.0.0.1:4317). Для пробного запуска используйте тестовую папку или укажите рабочую директорию через `CHORUX_CWD`." },
      { t: "h2", id: "provider", text: "Подключение модели" },
      { t: "p", text: "Откройте Настройки → Провайдеры. Подключите API-провайдера, совместимый endpoint или войдите через ChatGPT, если этот вариант доступен. Модель и поддерживаемый уровень рассуждений выбираются в поле ввода." },
    ],
  },
  {
    slug: "install", group: "Start", title: "Установка и обновление", description: "Запустите локальный веб-интерфейс или соберите десктопное приложение для macOS.",
    blocks: [
      { t: "h2", id: "source", text: "Запуск из исходников" },
      { t: "code", lang: "bash", lines: QUICKSTART_COMMANDS },
      { t: "p", text: "Откройте [http://127.0.0.1:4317](http://127.0.0.1:4317). Для работы с моделями подключите провайдера через настройки." },
      { t: "h2", id: "desktop", text: "Сборка для macOS" },
      { t: "p", text: "Установите Rust через rustup и Xcode Command Line Tools. После установки зависимостей выполните одну из команд в корне репозитория." },
      { t: "code", lang: "bash", lines: ["bun run dev:desktop", "bun run build:desktop:debug"] },
      { t: "p", text: `Отладочное приложение находится в \`apps/desktop/src-tauri/target/debug/bundle/macos/\`. Подписанные установщики появятся в [GitHub Releases](${REPOSITORY_URL}/releases), когда будут выпущены.` },
      { t: "h2", id: "update", text: "Обновление и резервные копии" },
      { t: "p", text: "Обновите исходники, переустановите зависимости по lock-файлу и пересоберите интерфейс. Данные по умолчанию хранятся в `~/.chorux`. В резервных копиях могут быть чаты и настройки подключений." },
    ],
  },
];
