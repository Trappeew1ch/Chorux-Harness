# Chorux

[Сайт](https://trappeew1ch.github.io/Chorux-Harness/ru/) · [Документация](https://trappeew1ch.github.io/Chorux-Harness/ru/docs/) · [English](README.md) · [简体中文](README.zh-CN.md)

Chorux — десктопное рабочее пространство для coding-агентов с открытым кодом. Агент работает с выбранным проектом, а в чате и Canvas видны план, маршруты моделей, изменения и результаты проверок.

- Подключайте облачные, локальные и OpenAI-совместимые модели. Доступные уровни рассуждений зависят от подключения.
- В Ultracode настраивайте модели по ролям для планирования, реализации и проверки.
- Открывайте diff и локальное превью рядом с диалогом. Используйте контрольные точки для поддерживаемых откатов.
- Подключайте навыки с их файлами, плагины и MCP-интеграции.

## Установка

Установщики и контрольные суммы доступны на странице [GitHub Releases](https://github.com/Trappeew1ch/Chorux-Harness/releases). Список изменений ведётся в [changelog](CHANGELOG.md).

## Запуск из исходников

Установите Git и [Bun](https://bun.sh/) 1.4.4 или новее.

```sh
git clone https://github.com/Trappeew1ch/Chorux-Harness.git
cd Chorux-Harness
bun install --frozen-lockfile
bun run build:ui
CHORUX_PROVIDER=mock bun run dev
```

Откройте [http://127.0.0.1:4317](http://127.0.0.1:4317). Демо работает офлайн без ключа. Для рабочей сессии выберите проект и подключите модель в **Настройки → Провайдеры**.

Для macOS понадобятся Rust и Xcode Command Line Tools. Полная инструкция доступна [на сайте](https://trappeew1ch.github.io/Chorux-Harness/ru/docs/install/) и [в репозитории](docs/INSTALL.md). Отладочная сборка проверена на macOS arm64.

[Лицензия MIT](LICENSE) · [Сообщить о проблеме](https://github.com/Trappeew1ch/Chorux-Harness/issues)

## Замеры и вклад в проект

На сайте есть [фактические замеры](https://trappeew1ch.github.io/Chorux-Harness/ru/#benchmarks), а в репозитории — [методика и исходные данные](bench/README.md).

Можно [сделать форк](https://github.com/Trappeew1ch/Chorux-Harness/fork) и прислать pull request с результатами проверок. Порядок описан в [инструкции для контрибьюторов](CONTRIBUTING.md).
