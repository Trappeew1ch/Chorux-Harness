# Install Chorux

[Русский](https://trappeew1ch.github.io/Chorux-Harness/ru/docs/install/) · [简体中文](https://trappeew1ch.github.io/Chorux-Harness/zh/docs/install/)

## Desktop installer

Download the installer for your platform from [GitHub Releases](https://github.com/Trappeew1ch/Chorux-Harness/releases). Installed builds include the agent engine and desktop interface.

- **macOS** · Choose the Apple Silicon or Intel `.dmg`, open it, and drag Chorux to Applications.
- **Windows x64** · Run the NSIS `-setup.exe`. Git for Windows supplies Git and Bash for coding tasks.

Available platforms and signature status are listed in each release. Verify the downloaded file against its published `SHA256SUMS`.

## Local web workspace

Install Git and [Bun](https://bun.sh/) 1.4.4 or later. Then build the workspace.

```sh
git clone https://github.com/Trappeew1ch/Chorux-Harness.git
cd Chorux-Harness
bun install --frozen-lockfile
bun run build:ui
```

Start the offline demo in disposable workspace and data directories.

```sh
demo_dir="$(mktemp -d)"
mkdir -p "$demo_dir/workspace" "$demo_dir/data"
CHORUX_PROVIDER=mock CHORUX_CWD="$demo_dir/workspace" CHORUX_DATA_DIR="$demo_dir/data" bun run dev
```

Open [127.0.0.1:4317](http://127.0.0.1:4317). To use a live model, stop the demo and run `bun run dev` for normal local data storage. Open **Settings → Providers**, connect a supported provider, and select a model from the composer. Use `CHORUX_CWD=/path/to/project` to set the default workspace. Keep the local server bound to the loopback interface.

## Native macOS app

Install [Rust with rustup](https://rustup.rs/) and run `xcode-select --install` if the Command Line Tools are missing. Use the dependency setup above first.

| Command | Result |
| --- | --- |
| `bun run dev:desktop` | Runs the development Tauri shell with its local server |
| `bun run build:desktop:debug` | Builds a local debug app in `apps/desktop/src-tauri/target/debug/bundle/macos/` |

The debug bundle is for local builds. Use the releases page for published installers and their signature status.

## Update and troubleshoot

- To update a source checkout, stop its server, pull the latest changes, run `bun install --frozen-lockfile`, and rebuild with `bun run build:ui`. Rebuild the native app if you use it.
- If port 4317 is occupied, start the web workspace with `CHORUX_PORT=4318 bun run dev` and open that port. The default Tauri development launcher uses port 4317.
- If the app cannot find the UI, rebuild it from the repository root, then restart the local server.
- If a model is unavailable, check the provider connection and refresh its model list. The mock demo lets you verify the workspace without a paid provider.
- Install FFmpeg and make sure `ffmpeg` and `ffprobe` are on PATH to process video attachments and resize images.
- Back up the data directory, `~/.chorux` by default, before switching builds. It can contain conversations and connection configuration.
