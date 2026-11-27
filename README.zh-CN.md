# Chorux

[网站](https://trappeew1ch.github.io/Chorux-Harness/zh/) · [文档](https://trappeew1ch.github.io/Chorux-Harness/zh/docs/) · [English](README.md) · [Русский](README.ru.md)

Chorux 是面向编程智能体的开源桌面工作台。智能体在指定项目中工作，用户可以从聊天和画布中查看计划、模型路由、代码差异和验证结果。

- 连接云端模型、本地模型或兼容 OpenAI 的端点，各连接提供的推理级别有所不同。
- 使用 Ultracode 为规划、实现、验证分配兼容模型。
- 在聊天旁查看本地预览和代码差异，通过检查点恢复受支持的改动。
- 添加带辅助文件的技能包、插件及 MCP 集成。

## 安装

请在 [GitHub Releases](https://github.com/Trappeew1ch/Chorux-Harness/releases) 下载桌面安装包和校验文件。参阅 [更新记录](CHANGELOG.md)。

## 从源码运行

安装 Git 和 [Bun](https://bun.sh/) 1.4.4 或更高版本。

```sh
git clone https://github.com/Trappeew1ch/Chorux-Harness.git
cd Chorux-Harness
bun install --frozen-lockfile
bun run build:ui
CHORUX_PROVIDER=mock bun run dev
```

打开 [http://127.0.0.1:4317](http://127.0.0.1:4317)。离线演示不需要密钥。处理真实项目时，请打开所选目录并在设置的模型服务页面连接模型。

构建 macOS 桌面版需安装 Rust 和 Xcode 命令行工具。调试构建已在 macOS arm64 上验证。请查看[安装文档](https://trappeew1ch.github.io/Chorux-Harness/zh/docs/install/)或[仓库内的完整说明](docs/INSTALL.md)。

[MIT 许可](LICENSE) · [提交问题](https://github.com/Trappeew1ch/Chorux-Harness/issues)

## 性能测试与贡献

可查看[实测数据](https://trappeew1ch.github.io/Chorux-Harness/zh/#benchmarks)、[复现方法及原始结果](bench/README.md)。

欢迎[派生仓库](https://github.com/Trappeew1ch/Chorux-Harness/fork)，提交附有测试结果的拉取请求。详情见[贡献指南](CONTRIBUTING.md)。
