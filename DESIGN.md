# LOCAL BENCH · 本地项目管理启动工作台 — 设计文档

> **主交付形态是 Windows 桌面软件（Electron）**：双击 `start-desktop.bat` 启动，或用 `npm run dist` 打包成免安装 / 安装版 exe，目标机器无需 Node.js。
> 同一份 UI 另可跑两种辅助形态：本地 Web 应用（HTTP + SSE）与浏览器离线预览（Demo）。业务逻辑只用 Node 内置模块，Electron 与 electron-builder 为开发/打包依赖。

---

## 0. 架构总览

```
┌──────────────────────────────────────────────────────────────┐
│ renderer/  · 同一份 UI（零构建、零第三方依赖）                  │
│   index.html · styles.css · app.js · api.js · demo.js · icons.js │
└───────────────────────────┬──────────────────────────────────┘
                            │ WB.invoke(method,...args) / WB.on(event)
        ┌───────────────────┼───────────────────┐
        │ Electron IPC      │ REST + SSE        │ DemoBackend
        │ preload.js        │ server.js         │ (内存模拟)
        └───────────────────┴───────────────────┘
                            │
┌───────────────────────────▼──────────────────────────────────┐
│ core/  · 唯一业务真相来源                                      │
│   index.js   Workbench 门面 + EventEmitter                     │
│   store.js   JSON 持久化（原子写）· 数据模型 · 校验              │
│   processes.js  child_process.spawn · 日志环形缓冲 · 进程树终止  │
│   parser.js  项目元信息自动推断 · 目录浏览                      │
└──────────────────────────────────────────────────────────────┘
```

**为什么这样分**：进程管理、存储、解析属于「后端能力」，与窗口/HTTP 无关；把传输层做薄，Electron 与浏览器模式共享 100% 业务逻辑，也便于纯 Node 冒烟测试覆盖核心链路。

**文件清单**

| 路径 | 职责 |
|---|---|
| `electron/main.js` | BrowserWindow、原生 `dialog.showOpenDialog`、IPC 路由表、事件推送 |
| `electron/preload.js` | `contextBridge` 白名单（`invoke` / `on`），渲染进程不接触 Node |
| `server.js` | 纯 `node:http` REST + SSE + 静态文件（含目录穿越防护） |
| `core/index.js` | `Workbench` 门面：`change` / `log` / `state` / `logs-cleared` 事件 |
| `core/store.js` | 数据模型、字段白名单、目录校验、原子写入 |
| `core/processes.js` | 进程启停、按行切分 stdout/stderr、Windows 进程树终止 |
| `core/parser.js` | `inspectFolder` / `browse` / `roots` |
| `renderer/*` | 界面与交互，`api.js` 负责三模式适配 |
| `scripts/*` | 语法检查与冒烟测试 |

---

## 1. 前端界面结构

### 1.1 布局骨架（桌面工具三区 + 底部控制台）

```
┌─ titlebar (58px, 可拖拽) ─────────────────────────────────────────────┐
│ [◆ LOCAL BENCH] 本地项目启动工作台   [⌕ 全局搜索 /]   [● N 运行中] [☾] [─ □ ×] │
├──────────────┬───────────────────────────────────────────────────────┤
│ sidebar      │ workspace-head   分类面包屑 / 标题 / 状态分段 / 登记按钮  │
│ 226px        ├───────────────────────────────────────────────────────┤
│              │ list-head        「项目卡片」+ 数量 / 点击提示             │
│ 分类导航      │ project-grid     auto-fill minmax(300px,1fr) 卡片网格     │
│  ├ 全部项目   │  ┌ 卡片 ┐ ┌ 卡片 ┐ ┌ 卡片 ┐    顶部 3px 状态色条        │
│  ├ 各分类 ⋯   │  │ 序号·名称·状态 / 描述 / 分类·命令 / 路径              │
│  └ 未分类     │  └──────┘ └──────┘ └──────┘  底部：最近启动 + 操作按钮  │
│              ├───────────────────────────────────────────────────────┤
│ 运行概览      │ console (308px, 可折叠为 44px)                          │
│ 批量分析入口  │  [▤ 实时日志 · 项目名 · 状态] [全部|输出|错误] [过滤] …   │
│ 存储标识      │  0001  16:04:21  OUT  VITE ready in 412ms               │
│              │  0002  16:04:22  ERR  ModuleNotFoundError: …            │
│              ├───────────────────────────────────────────────────────┤
│              │  N / M 行 · 已暂停刷新            N 条新日志待显示        │
└──────────────┴───────────────────────────────────────────────────────┘
```

### 1.2 组件清单

| 组件 | 文件 | 行为 |
|---|---|---|
| 分类导航 | `app.js#renderCategories` | 全部 / 各分类 / 未分类；计数；hover 暴露编辑与删除 |
| 状态分段控件 | `#statusFilter` | 全部 / 运行中 / 异常，与分类、搜索叠加过滤 |
| 项目卡片网格 | `app.js#renderProjects` | `auto-fill minmax(300px,1fr)` 响应式网格；顶部状态条、名称/描述/分类/命令/路径、底部最近启动与启停/编辑/删除；点击整卡加载日志 |
| 空状态 | `.empty` | 区分「无项目」与「筛选无结果」，前者给两个登记入口并有教学文案 |
| 日志控制台 | `app.js#renderLogs` | 增量追加 DOM；按流/关键字过滤；暂停缓冲；自动滚动；清空；折叠 |
| 弹窗层 | `app.js#openModal` | 项目表单 / 批量向导 / 目录浏览器 / 分类管理 / 分析整理 / 确认框 |
| Toast | `app.js#toast` | 成功 / 错误 / 提示三类，左色条区分 |

### 1.3 关键交互流程

- **单个登记**：`选择文件夹登记` → 系统选择器（Electron）或内置目录浏览器（Web）→ 自动识别填充表单 → 确认登记。表单内可随时「重新选择」路径。
- **批量登记**：多选文件夹 → 逐个 `folder.inspect` → 预览向导（可勾选、可逐项改名称/命令/描述/分类）→ `project.batch` 一次性创建 → 对修改过的条目补 `project.update`。
- **启动监控**：`启动` → 自动选中项目 → `project.start` → `starting → running`，stdout/stderr 实时流入 → 退出时 `stopped`（code=0）或 `failed`（非 0），弹出明确提示并保留 system 日志。
- **日志阅读**：暂停后新行进入 `pending` 缓冲并显示待显示条数，恢复时批量补渲染；关键字命中用 `<mark>` 高亮（DOM 文本节点拼接，非 innerHTML 注入）。
- **分类整理**：`批量分析与整理` 汇总分类/命令分布，可把当前筛选结果一键归入指定分类。

### 1.4 视觉系统（Impeccable · 「纸与墨」工业工作台）

设计上下文见 `.impeccable.md`。核心决策：**暖纸色主界面 + 冷墨色日志控制台**的材质对比，替代「默认深色 + 霓虹发光」的 AI 仪表盘审美；单一陶土朱红强调色；卡片网格采用克制的工业式表达（1px 边框、6px 小圆角、无重阴影、顶部状态色条），而非通用「大圆角 + 投影」卡片堆叠。

| Token | 值 | 用途 |
|---|---|---|
| `--bg` / `--panel` | `oklch(97.2% .009 82)` / `99.3%` | 暖纸底色、面板 |
| `--ink` / `--ink-2` | `oklch(23% .018 62)` / `42%` | 正文 / 次级文字（≥4.5:1） |
| `--accent` | `oklch(56% .175 38)` | 主行动、活跃态、选中行 |
| `--ok` / `--err` / `--warn` | `52% .125 155` / `54% .19 25` / `66% .135 72` | 运行中 / 失败 / 启动中 |
| `--console-*` | `19.5% .014 255` 起 | 日志区冷墨分层 |
| 间距 | 4 / 8 / 12 / 16 / 24 / 32 / 48 | 4pt 基数 |
| 圆角 | 4 / 6 / 10px | 小圆角，工业感 |
| 字体 | 系统无衬线 UI + Cascadia/Consolas 等宽（仅日志与数字） | 离线可用、无 FOUT |
| 缓动 | `cubic-bezier(.22,1,.36,1)` · 200ms | 指数缓出，无弹跳 |

**动效只解释状态**：运行中状态点 2.4s 呼吸、日志行淡入 + 3px 位移、面板折叠高度过渡、按钮色彩过渡；`prefers-reduced-motion` 下全部关闭。状态同时由 **颜色 + 文字 + 卡片顶部状态条** 三重编码，不依赖颜色单独传达。深浅双主题，深色用更亮的分层表面而非简单反色。

---

## 2. 数据模型设计

存储：`~/.local-bench/workbench.json`（Windows 为 `C:\Users\<用户>\.local-bench\workbench.json`），由 `core/paths.js` 统一解析，**桌面版 / Web 版 / 打包后的 exe 共用同一份数据**；放在用户主目录而非项目目录，是为了打包后 `resources/app.asar` 只读时仍可写。首次启动自动从旧位置（项目 `data/workbench.json`、Electron `userData/workbench.json`）一次性迁移。原子写入 `tmp + rename`；读取损坏时回退空数据，不崩溃。注意不要同时开着桌面版和 Web 服务——两端各自持有内存副本，后写会覆盖先写。

```jsonc
{
  "version": 1,
  "settings": { "theme": "light", "logBufferSize": 2000 },
  "categories": [
    { "id": "cat_x", "name": "Web 应用", "tone": "clay", "order": 0, "createdAt": 1730000000000 }
  ],
  "projects": [
    {
      "id": "prj_x",
      "name": "dashboard-console",
      "description": "运营数据看板前端",
      "categoryId": "cat_x | null",
      "command": "npm run dev",
      "path": "D:\\GitProjects\\dashboard-console",
      "status": "stopped | starting | running | failed",
      "lastStartedAt": 1730000000000,
      "lastStoppedAt": 1730000000000,
      "lastExitCode": 0,
      "lastError": "",
      "createdAt": 1730000000000,
      "updatedAt": 1730000000000
    }
  ]
}
```

**约束与不变量**

- `path` 写入前经 `fs.statSync().isDirectory()` 校验，**只接受文件夹**；`name` / `command` 非空；字段用白名单赋值，防原型污染。
- 分类删除 → 其下项目 `categoryId` 置 `null`，项目永不级联删除。
- 应用重启后所有 `running` / `starting` 归零为 `stopped`（进程不跨会话存活）。
- 日志**不落盘**，为每项目内存环形缓冲（默认 2000 行），避免日志无限增长拖慢启动。

**日志行结构**（SSE / IPC 推送单元）

```jsonc
{ "id": 421, "projectId": "prj_x", "ts": 1730000000000,
  "stream": "stdout | stderr | system", "text": "VITE ready in 412 ms" }
```

**状态机**

```
        start()                spawn 成功                exit(code=0) / stop()
stopped ─────────► starting ──────────────► running ──────────────────────► stopped
   ▲                  │                        │
   │                  │ spawn 抛错             │ exit(code≠0) / error
   └──────────────────┴────────────────────────┴────────────────► failed
```

---

## 3. 后端接口设计

三个传输层共用同一套方法名 `WB.invoke(method, ...args)`，成功返回 data，失败抛 `Error`。

### 3.1 方法表（IPC 与内部路由）

| method | 参数 | 返回 | 说明 |
|---|---|---|---|
| `capabilities` | — | `{nativePicker, mode, platform}` | 决定用系统选择器还是内置目录浏览器 |
| `snapshot` | — | `Snapshot` | 项目（含 `pid` / `runtimeStatus`）、分类、设置、运行数、根路径 |
| `project.create` | `input` | `Project` | 单个登记 |
| `project.update` | `id, patch` | `Project` | 编辑名称/描述/分类/命令/路径 |
| `project.delete` | `id` | `{ok}` | 先停进程再删记录，不动本地文件 |
| `project.batch` | `folders[]` | `{created[], skipped[], failed[]}` | 自动解析 + 去重批量登记 |
| `project.analyze` | `ids[]?` | 统计对象 | 分类/命令分布、运行/失败/缺命令计数 |
| `project.categorize` | `ids[], categoryId` | `{updated}` | 批量归类 |
| `project.start` / `stop` / `restart` | `id` | `{ok, pid}` | 进程控制 |
| `logs.get` / `logs.clear` | `id` | `Line[]` / `{ok}` | 历史日志 / 清空缓冲 |
| `category.create` / `update` / `delete` | — | `Category` | 分类 CRUD |
| `folder.inspect` | `path` | `ProjectInfo` | 自动推断名称/描述/命令/技术栈/分类提示 |
| `folder.browse` | `path` | `{current,parent,entries[]}` | Web 模式目录浏览，只返回子目录 |
| `folder.pick` | `{multiple, defaultPath}` | `string[]` | Electron 原生 `openDirectory` 选择器 |
| `settings.update` | `patch` | `Settings` | 主题等偏好 |
| `window.control` | `minimize\|maximize\|close` | `{ok}` | 自绘标题栏窗口按钮 |

### 3.2 REST 映射（Web 模式，`server.js`）

| Method | Path | 对应 |
|---|---|---|
| GET | `/api/capabilities` · `/api/snapshot` | 能力 / 全量快照 |
| POST / PATCH / DELETE | `/api/projects` · `/api/projects/:id` | 项目增改删 |
| POST | `/api/projects/batch` · `/analyze` · `/categorize` | 批量登记 / 分析 / 归类 |
| POST | `/api/projects/:id/start` · `/stop` · `/restart` | 进程控制 |
| GET / DELETE | `/api/projects/:id/logs` | 日志读取 / 清空 |
| GET / POST / PATCH / DELETE | `/api/categories[/:id]` | 分类 CRUD |
| GET | `/api/browse?path=` | 目录浏览 |
| POST | `/api/inspect` · `/api/pick` · `/api/settings` | 解析 / 选择 / 设置 |
| GET | `/api/events` | **SSE 长连接** |

**SSE 事件**：`change`（全量快照，前端整体重渲染）/ `log`（单行增量，控制台追加）/ `state`（状态变化）/ `logs-cleared`（清空）。`server.js` 订阅 `Workbench` 的 EventEmitter 广播给所有客户端，20s 心跳保活。

**统一响应**：`{ok:true,data}` 或 `{ok:false,error:{message,code}}`；错误码 `PATH_MISSING` / `PATH_NOT_DIR` / `NAME_REQUIRED` / `COMMAND_REQUIRED` / `NO_COMMAND` / `DUPLICATE` / `NOT_FOUND` / `SPAWN_FAILED`。

### 3.3 项目自动解析规则（`core/parser.js`）

| 依据文件 | 推断命令 | 技术栈 → 分类提示 |
|---|---|---|
| `package.json` | `scripts.dev/start/serve/preview` 优先 | 含 vite/next/react/vue → Web 应用；否则后端服务 |
| `pyproject.toml` / `requirements.txt` / `setup.py` | `python manage.py runserver` / `python main.py` | Python → 后端服务 |
| `go.mod` / `Cargo.toml` / `pom.xml` / `composer.json` / `*.csproj` | `go run .` / `cargo run` / `mvn spring-boot:run` / `php artisan serve` / `dotnet run` | 对应栈 |
| `Makefile` | `make` | 脚本工具 |
| 单个 `.py` / `.js` / `.sh` / `.ps1` | `python x.py` / `node x.js` / `x.sh` | 脚本工具 |
| `README.md` | — | 首个非标题段落作为描述 |

---

## 4. 关键代码实现

### 4.1 启动进程并持续捕获日志（`core/processes.js`）

```js
child = spawn(project.command, {
  cwd: project.path, shell: true, windowsHide: true,
  env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1', PYTHONUNBUFFERED: '1' },
});
child.stdout.on('data', (c) => this._consume(project.id, 'stdout', c));
child.stderr.on('data', (c) => this._consume(project.id, 'stderr', c));
child.on('spawn', () => this.emit('state', { projectId: project.id, status: 'running' }));
child.on('close', (code) => { /* code=0 → stopped，否则 failed，并写 system 日志 */ });
```

`shell:true` 让 `npm run dev` / `python main.py` 等复合命令直接执行；`NO_COLOR` / `PYTHONUNBUFFERED` 保证日志是干净、及时的文本流。`_consume` 维护未闭合半行缓冲，按 `\r?\n` 切分，避免一个 chunk 跨多行时被截断。

### 4.2 Windows 下结束整棵进程树

`shell:true` 时 `child.kill()` 只结束 `cmd.exe`，真正的 dev server 会残留：

```js
if (process.platform === 'win32' && entry.pid) {
  const killer = spawn('taskkill', ['/pid', String(entry.pid), '/t', '/f'], { windowsHide: true });
  killer.on('error', () => entry.child.kill());
} else {
  entry.child.kill('SIGTERM');
}
```

### 4.3 原子写入与目录校验（`core/store.js`）

```js
save() {
  const tmp = `${this.file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
  fs.renameSync(tmp, this.file);
}
function assertFolder(value) {
  const target = path.resolve(String(value).trim());
  if (!fs.statSync(target).isDirectory()) throw new StoreError('必须是文件夹，不能是文件', 'PATH_NOT_DIR');
  return target;
}
```

### 4.4 安全边界

- Electron：`contextIsolation: true` + `nodeIntegration: false`，preload 只暴露 `invoke` / `on`，渲染进程无法触碰 `fs` / `child_process`。
- HTTP：静态文件 `path.resolve` 后校验前缀，防目录穿越；请求体上限 1 MB；仅监听 `127.0.0.1`。
- 渲染层：所有用户字段经 `esc()` 转义后进入 `innerHTML`；日志文本一律用 `textContent` / 文本节点拼接，关键字高亮用 DOM `mark` 元素构造，杜绝日志内容触发 XSS。

### 4.5 三模式适配（`renderer/api.js`）

```js
const mode = window.workbench ? 'electron'
  : /^https?:$/.test(location.protocol) ? 'web' : 'demo';
// electron → ipcRenderer.invoke('wb:invoke', method, ...args)
// web      → fetch(REST) + EventSource('/api/events')
// demo     → window.DemoBackend（内存模拟进程与日志流）
```

---

## 5. 运行与验证（PC 桌面软件为主）

**方式 A · 双击启动（开发态，最省事）**
双击项目根目录 `start-desktop.bat`。首次运行会自动 `npm install`（已配置国内 Electron 镜像）并打开桌面窗口，之后双击即直接启动，全程不用敲命令。

**方式 B · 打包成独立 exe（真正的 PC 软件）**

```bash
npm install
npm run dist:portable   # → dist/LOCAL-BENCH-Portable.exe（免安装，双击即用）
npm run dist            # → dist/LOCAL-BENCH-Setup.exe（安装版，自动创建桌面 / 开始菜单快捷方式）
```

产物自带 Chromium + Node 运行时，可拷贝到其他 Windows 机器运行，目标机无需安装 Node.js；图标为 `build/icon.ico`。免安装版可右键「发送到 → 桌面快捷方式」。

**方式 C · 命令行**

```bash
npm start          # Electron 桌面窗口：系统原生多选文件夹选择器 + 自绘标题栏
npm run serve      # 浏览器模式 http://127.0.0.1:4173（目录选择改用内置浏览器）
npm run check      # 全量 JS 语法检查
npm test           # 核心链路冒烟测试（4 组）
```

直接双击 `renderer/index.html` 是离线 Demo 预览（模拟数据，不启动真实进程）。

> 只有 Electron 模式提供「系统文件选择器」这一原生能力；浏览器模式受沙箱限制，用内置目录浏览器 + 粘贴绝对路径替代。
> 数据文件统一为 `~/.local-bench/workbench.json`，桌面版 / Web 版 / 打包版互通，旧位置数据首次启动自动迁移。
> 直接打开 HTML 或编辑器内置静态预览会进入 **Demo 模式**，顶栏显示醒目「演示数据」徽标：其中 8 个项目是 `renderer/demo.js` 里的模拟数据，不写磁盘，也不会出现在桌面版里。
> `PORT` / `HOST` 可改监听地址；国内网络可用 `ELECTRON_MIRROR` 与 `ELECTRON_BUILDER_BINARIES_MIRROR` 指向 npmmirror 加速。
> **环境坑**：某些基于 Electron 的 IDE 集成终端会注入 `ELECTRON_RUN_AS_NODE=1`，会让 Electron 退化成纯 Node 而不弹窗口。`start-desktop.bat` 已自动清除；命令行可用 `env -u ELECTRON_RUN_AS_NODE npm start`（Git Bash）或 `Remove-Item Env:ELECTRON_RUN_AS_NODE; npm start`（PowerShell）。

**实际打包产物**（已在本机验证）：`dist/LOCAL-BENCH-Portable.exe`（约 71 MB，免安装）、`dist/LOCAL-BENCH-Setup.exe`（约 72 MB，一键安装并创建桌面快捷方式）、`dist/win-unpacked/LOCAL BENCH.exe`（绿色解压目录）。

### 已知限制

- 日志为内存环形缓冲（默认 2000 行/项目），应用重启后历史日志不保留；需要长期归档可改为按项目追加写文件。
- Web 模式无法调用系统原生文件选择器，改用内置目录浏览器（同样只允许选文件夹）+ 粘贴绝对路径；Electron 模式下为原生多选对话框。
- 启动命令由用户自行填写并以本机 shell 执行，等同于在终端手动运行；请只登记自己信任的项目。
- 未做进程崩溃后的自动重启策略与端口占用检测（可基于 `state` 事件扩展）。
