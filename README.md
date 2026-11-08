# LOCAL BENCH · 本地项目启动工作台

> 登记、启动、监控本机项目进程与日志。一台开发机上十几个项目，早上打开工作台一键拉起，开发时瞄一眼日志，下班全部停掉。

Rz 品牌项目。主交付形态是 **Windows 桌面应用（Electron）**，目标机器无需 Node.js；同一份 UI 也可作为本地 Web 应用或离线 Demo 运行。

## 它能做什么

- **项目登记** — 自动推断项目类型与启动命令（Node / Python / Go / Rust / Java / PHP / .NET），也支持手动指定
- **一键启停** — 批量拉起、停止服务；停止时会终止整棵子进程树，避免 `cmd.exe` 被杀而 dev server 残留
- **实时日志** — SSE 增量推送 + 日志环形缓冲，控制台可暂停阅读
- **状态优先的界面** — 暖纸色主界面与冷墨色控制台的材质对比，状态同时用颜色、文字、形状表达；浅色 / 深色双主题

## 快速开始

**最省事**：双击根目录 `start-desktop.bat`。首次运行会自动安装 Electron（已配置国内镜像）并打开窗口。

```bash
npm install          # 手动安装依赖（Node >= 18）
npm start            # 启动桌面窗口
```

打包成 exe：

```bash
npm run dist             # → dist/ 下生成免安装版 + 安装版
npm run dist:portable    # → 只生成免安装版 LOCAL-BENCH-Portable.exe
```

其他运行形态：

| 命令 / 操作 | 说明 |
| --- | --- |
| `npm run serve` | 本地 Web 模式，浏览器打开 `http://127.0.0.1:4173` |
| 双击 `renderer/index.html` | 离线 Demo，内存模拟数据，不启动真实进程（顶栏有「演示数据」徽标） |
| `npm run check` | 全量 JS 语法检查 |
| `npm test` | 核心链路冒烟测试 |

`PORT` / `HOST` 可改 Web 模式监听地址。国内网络可用 `ELECTRON_MIRROR`、`ELECTRON_BUILDER_BINARIES_MIRROR` 指向 npmmirror 加速。

## 目录结构

```
renderer/   同一份 UI（零构建、零第三方运行时依赖）
electron/   主进程、IPC 桥接、启动过场窗口
core/       唯一业务真相来源：项目存储、进程管理、日志、元信息解析
server.js   纯 node:http 的 REST + SSE + 静态服务
brand/      Rz 品牌资产（SVG / PNG）
build/      应用图标（icon.ico / icon.png）
scripts/    语法检查与冒烟测试
DESIGN.md   完整设计文档与架构说明
```

传输层做薄：Electron IPC、REST + SSE、Demo 三种形态共享 `core/` 里 100% 的业务逻辑，因此核心链路可以用纯 Node 测试覆盖。除 Electron 与 electron-builder 外无运行时第三方依赖。

## 说明

- 登记的项目数据保存在 `data/*.json`，属于本机状态，已加入 `.gitignore`，不会提交到仓库。
- 打包产物 `dist/` 体积较大（含完整 Electron 运行时），不纳入版本管理，请通过 Release 分发。

> ⚠️ 某些基于 Electron 的 IDE 集成终端会注入 `ELECTRON_RUN_AS_NODE=1`，导致 Electron 退化成纯 Node、不弹窗口。`start-desktop.bat` 已自动清除；命令行下可用 `env -u ELECTRON_RUN_AS_NODE npm start`（Git Bash）或 `Remove-Item Env:ELECTRON_RUN_AS_NODE; npm start`（PowerShell）。
