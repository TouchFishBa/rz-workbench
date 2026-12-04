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
│ 批量分析入口  │  [▤ 实时日志 · 项目名 · 状态] [全部|输出|异常] [过滤] …   │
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
| 日志控制台 | `app.js#renderLogs` + `log-level.js` | 增量追加 DOM；**按内容级别**（OUT / WRN / ERR / SYS）与关键字过滤；暂停缓冲；自动滚动；清空；折叠。级别不按 stdout/stderr 判定，避免把 stderr 里的普通 INFO 误报为错误 |
| 弹窗层 | `app.js#openModal` | 项目表单 / 批量向导 / 目录浏览器 / 分类管理 / 分析整理 / 确认框 |
| Toast | `app.js#toast` | 成功 / 错误 / 提示三类，左色条区分 |

### 1.3 关键交互流程

- **单个登记**：`选择文件夹登记` → 系统选择器（Electron）或内置目录浏览器（Web）→ 自动识别填充表单 → 确认登记。表单内可随时「重新选择」路径。
- **批量登记**：多选文件夹 → 逐个 `folder.inspect` → 预览向导（可勾选、可逐项改名称/命令/描述/分类）→ `project.batch` 一次性创建 → 对修改过的条目补 `project.update`。
- **启动监控**：`启动` → 自动选中项目 → `project.start` → `starting → running`，stdout/stderr 实时流入 → 退出时 `stopped`（code=0）或 `failed`（非 0），弹出明确提示并保留 system 日志。
- **日志阅读**：暂停后新行进入 `pending` 缓冲并显示待显示条数，恢复时批量补渲染；关键字命中用 `<mark>` 高亮（DOM 文本节点拼接，非 innerHTML 注入）。
- **无感状态更新**：后端 `change` 事件到达时，外层 Shell 对 `legacy` 视图只刷新侧边栏计数、**复用已存在的 iframe**（重建会让内嵌页整页重载、日志与滚动归零）；内层 `app.js#applySnapshot` 只就地改卡片里的状态徽标、启停按钮与最近启动时间，不重铺 `innerHTML`。仅当可见项目集合真的变化时才重建，并同步恢复滚动位置与按钮焦点；关闭「自动滚动」后重绘日志也瞬时还原滚动位置。点击当前导航不再强制 `scrollTop=0`。
- **Electron 子框架事件通道**：`webContents.send` 只送达主框架，iframe 收不到 `change/state/log`，以前靠「重建 iframe 整页重载」顺带刷新状态，去掉重载后启动项目就显示不出「运行中」。现在主框架 `WB.on` 把 4 类事件用 `postMessage({__wbEvent})` 转发进 iframe，嵌入态 `app.js` 只监听这条通道（不再自行 `WB.on`，避免日志重复）；收到 `state` 时 `refreshSnapshotSilently()` 静默重取快照并就地打补丁。状态实时更新、页面零重载、滚动与日志都不丢。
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

**动效只解释状态**：运行中状态点 2.4s 呼吸、日志行淡入 + 3px 位移、面板折叠高度过渡、按钮色彩过渡；`prefers-reduced-motion` 下全部关闭。状态同时由 **颜色 + 文字 + 卡片顶部状态条** 三重编码，不依赖颜色单独传达。基准是纸与墨深浅双主题，深色用更亮的分层表面而非简单反色；另叠加两套可选风格皮肤（`kawaii` 糖霜午睡 / `wild` 雾林标本），共四套主题，皮肤只换语义 token 与形状语言、不改 DOM 与信息密度（见 6.6）。

---

## 2. 数据模型设计

存储：**项目根目录 `data/workbench.json`**（模块数据在 `data/modules/`），由 `core/paths.js` 统一解析，**桌面版 / Web 版 / 打包后的 exe 共用同一份数据**，不写入 C 盘用户目录。打包后 `resources/app.asar` 只读，此时自动退到 exe 同级目录的 `data/`；也可用环境变量 `WORKBENCH_DATA_DIR` 覆盖整个数据根目录。首次启动自动从旧位置（`~/.local-bench/workbench.json`、Electron `userData/workbench.json`、`~/.local-bench/modules/*.json`）**复制迁移**，源文件保留作为备份、不删除不覆盖。原子写入 `tmp + rename`；读取损坏时回退空数据，不崩溃。注意不要同时开着桌面版和 Web 服务——两端各自持有内存副本，后写会覆盖先写。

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

`stream` 只表示**来源流**，不表示严重程度。`level`（`info | warn | error | sys`）由纯函数模块 `renderer/log-level.js` 按内容判定并在渲染时回填：显式 `INFO/WARN/ERROR` 级别标记、异常类型名（`*Error`/`*Exception`）、traceback 与缩进续行上下文、`0 errors` 之类统计行的排除。因此 llama.cpp 的 `slot print_timing`、uvicorn 的访问日志等写到 stderr 的正常输出显示为 `OUT`，真正的报错才标 `ERR`。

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

**应用退出时的清理**：以前 `before-quit` 只是同步调用 `wb.shutdown()` → `stopAll()` 发出异步 `taskkill` 就返回，Electron 随即退出并把尚未执行完的 `taskkill` 一起带走，导致 dev server 与终端窗口残留。现在：

- `ProcessManager.drain(timeoutMs)` 等待每个运行中 `child` 的 `close` 事件，`stopAll()` 返回该 Promise；`killAllSync()` 用 `spawnSync('taskkill', ['/pid', …, '/t', '/f'])` 做同步兜底。
- `Workbench.shutdown()` 改为异步且幂等：`await pm.stopAll()` → 若仍有残留再 `killAllSync()` → `kernel.destroy()`。
- Electron `before-quit` 先 `e.preventDefault()`，等 `wb.shutdown()` 完成后再 `app.quit()`（`quitting` 守卫避免二次拦截）；`process.on('exit')` 再同步兜一次。Web 服务 `SIGINT/SIGTERM` 同样等待清理后才 `server.close()`。
- 冒烟测试用两个真实 `node` 子进程验证 `stopAll()` 返回后 `runningIds()` 为空、每个都进入 `stopped`。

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
- HTTP：静态文件 `path.resolve` 后校验前缀，防目录穿越；请求体上限 12 MB（对话可粘贴图片）；仅监听 `127.0.0.1`。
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
> 数据文件统一为项目根目录 `data/workbench.json`，桌面版 / Web 版互通，打包版用 exe 同级 `data/`；C 盘旧位置数据首次启动自动复制迁移进来，之后不再写入用户主目录。
> 直接打开 HTML 或编辑器内置静态预览会进入 **Demo 模式**，顶栏显示醒目「演示数据」徽标：其中 8 个项目是 `renderer/demo.js` 里的模拟数据，不写磁盘，也不会出现在桌面版里。
> `PORT` / `HOST` 可改监听地址；国内网络可用 `ELECTRON_MIRROR` 与 `ELECTRON_BUILDER_BINARIES_MIRROR` 指向 npmmirror 加速。
> **环境坑**：某些基于 Electron 的 IDE 集成终端会注入 `ELECTRON_RUN_AS_NODE=1`，会让 Electron 退化成纯 Node 而不弹窗口。`start-desktop.bat` 已自动清除；命令行可用 `env -u ELECTRON_RUN_AS_NODE npm start`（Git Bash）或 `Remove-Item Env:ELECTRON_RUN_AS_NODE; npm start`（PowerShell）。

**实际打包产物**（已在本机验证）：`dist/LOCAL-BENCH-Portable.exe`（约 71 MB，免安装）、`dist/LOCAL-BENCH-Setup.exe`（约 72 MB，一键安装并创建桌面快捷方式）、`dist/win-unpacked/LOCAL BENCH.exe`（绿色解压目录）。

### 已知限制

- 日志为内存环形缓冲（默认 2000 行/项目），应用重启后历史日志不保留；需要长期归档可改为按项目追加写文件。
- Web 模式无法调用系统原生文件选择器，改用内置目录浏览器（同样只允许选文件夹）+ 粘贴绝对路径；Electron 模式下为原生多选对话框。
- 启动命令由用户自行填写并以本机 shell 执行，等同于在终端手动运行；请只登记自己信任的项目。
- 未做进程崩溃后的自动重启策略与端口占用检测（可基于 `state` 事件扩展）。

---

## 6. 附录 · 可插拔模块架构（v2 重构）

> 本次重构把「单一项目启动工具」升级为「模块化个人工作台」，但第 0–5 章描述的三态传输层、旧数据模型与进程管理**完全保留**，旧项目能力作为 `projects` 模块接入新注册中心，零数据迁移。

### 6.1 分层

```
┌─ renderer/ · 工作台 Shell（默认 Agent 对话页）────────────────────┐
│  shell.js  统一刷新 refreshAll()：渲染函数之间严格单向、不互调      │
│  modules/  agent · navigation · ledger · life · manager · generic   │
│  legacy.html  旧界面完整保留，由 projects 模块 iframe 挂载           │
└───────────────────────┬───────────────────────────────────────────┘
                        │ WB.invoke('rpc', method, payload)
        ┌───────────────┼────────────────┐
        │ Electron IPC   │ REST /api/rpc  │ 浏览器内同构内核（Demo）
        └───────────────┴────────────────┘
                        │  共用 core/modules/rpc.js 方法表
┌───────────────────────▼───────────────────────────────────────────┐
│ core/modules/ · 同构内核（UMD，Node require / 浏览器 <script> 同源）│
│  registry 注册中心 → datalayer 统一数据访问层 → agent 中枢            │
│  base BaseModule ← defs/* 声明式定义（含动态生成模块）                │
│  errors 统一错误码 · schema 校验与查询 · storage 多环境适配器         │
│  intent 离线中文意图 · modulegen 模块生成 · llm 模型接入               │
└────────────────────────────────────────────────────────────────────┘
```

### 6.2 统一接口契约

| 成员 | 内容 |
|---|---|
| `metadata` | `id / name / description / version / icon / capabilities[] / keywords[] / ui / defaultView` |
| `query(params)` | 条件查询，返回结构化 JSON（`items / total / aggregate / groups / stats / timeline`） |
| `mutate(action, payload)` | `create / update / delete / import / clear-samples / clear`，返回操作结果 |
| `schema` | `primary / dateField / amountField / tagField / fields[{key,label,type,required,options,autoNow}]` |
| 返回格式 | 恒为 `{ success, data, error }`，`error = { code, message, details? }` |
| 错误码 | `MODULE_NOT_FOUND` `MODULE_DISABLED` `PERMISSION_DENIED` `VALIDATION_ERROR` `CONFIRM_REQUIRED` `AGENT_WRITE_RESTRICTED` `AGENT_NO_MODULE` `UNKNOWN_ACTION` `UPGRADE_INVALID` … |

动态模块的定义是**纯数据**（可序列化、可持久化），运行能力由 `BaseModule` 统一提供，因此「生成 schema 与接口骨架」不需要生成业务代码，也不会出现接口不一致。

### 6.3 注册中心与权限

`ModuleRegistry` 维护 manifest（`state / version / installedAt / permissions / customDef`），提供 `register / enable / disable / uninstall / upgrade / setPermissions / invoke`。所有模块访问都必须经过 `invoke` 做三重裁决：模块是否启用 → 方法是否允许 → 调用方（`user / agent / system`）是否有权限。

- 停用：业务调用返回 `MODULE_DISABLED`，`schema / metadata / describe` 仍可查看；数据保留。
- Agent 默认只读；写操作仅允许白名单 `create`，且必须由 `AgentService.confirm()` 带上一次性确认令牌；删除、修改、导入一律拒绝。**（这是 v2 策略；v3 模块宇宙内核见第 7 章，生产装配默认 `agentFullAccess:true`，传 `false` 可回落本策略）**
- 内置模块禁止卸载，自定义模块卸载默认保留数据（`purge` 才清除）。
- 升级自动递增版本并保留数据，自定义模块可在管理页编辑字段（结构升级）或删除。

### 6.4 Agent 中枢：模型即大脑

**模型不是意图分类器，而是工作台的大脑。** 它收到 system prompt（当前时间、已启用模块与字段摘要）和一组标准工具后，自己决定调用哪些工具、查哪个模块、如何组织自然语言回复。AgentLoop 只负责编排：

```
用户消息 → system prompt + 工具清单 → 模型
   ↳ 返回 tool_calls → ToolRuntime 执行 → 结果回填 messages → 再问模型（最多 maxToolRounds 轮）
   ↳ 返回文本 → 作为最终回复
```

- **工具层** `tools.js`：`list_modules / get_schema / query_module / search_workbench / propose_write / propose_module`。定义由注册中心**动态生成**，新增任何模块后模型立刻能查、能操作它，无需改代码。
- **模型层** `llm.js`：AgentLoop 只说一种中立语言（中立 messages 含 `toolCalls` / `role:tool`，中立 tools 含 `parameters`），由适配器翻译成 OpenAI `tools` function calling、Claude `tool_use`/`tool_result`、Ollama `/api/chat tools`（含无原生工具模型的 JSON 兜底）；LM Studio / llama.cpp 走 OpenAI 兼容。**换模型只改配置**，编排与工具完全不动。
- **端点解析** `resolveEndpoint(provider, baseUrl, serviceUrl)`：OpenAI 兼容地址自动补 `/v1/chat/completions`（已带 `/v1` 或完整路径时不重复），Claude 补 `/v1/messages` 且不产生双 `/v1`，Ollama 用 `/api/chat`。`llamacpp` / `lmstudio` **优先读「本地服务地址」serviceUrl**，只有它仍是默认 Ollama 地址时才回退 `baseUrl`；模型名可留空，请求时补 `local-model` 占位（本地服务使用自身已加载的模型）。该函数由内核与前端配置弹窗共用，弹窗据此实时显示「实际请求地址」，避免两处逻辑漂移；`isConfigured()` 对本地模型只要求改过地址。
- **安全边界**：读工具经 `UnifiedDataLayer`（`actor=agent`）；写工具 `propose_write / propose_module` 只产出变更提案并中断循环，生成 `preview{token, changes[], warnings[]}`，用户确认后 `confirm(token, payload)` 才以 `confirmed:true` 落库。删除/修改/导入不暴露给模型。
- **离线指令模式**：未配置模型或调用失败时，才降级到 `intent.js` 规则引擎（中文时间词、模块关键词、金额/URL 抽取），**不把模板回复伪装成 AI**。工具调用轨迹附在对应回复气泡下方。
- **工具能力探测与防编造**：`llm.js::chat()` 请求带了 tools 却没拿到任何工具调用时标记 `toolsIgnored`，运行时学习 `toolSupport`；`testConnection()` 额外发一次带 probe 工具的请求，返回 `supported / none`。模型完全忽略工具且用户问的是数据查询/写入时，`AgentService` 返回 `toolWarning`，前端在气泡顶部渲染红色警示「下面的回答不是来自你的真实数据」，闲聊不打扰。对不支持原生 tools 但能听指令的模型，`decode()` 也接受纯文本 JSON 工具协议（`{"tool":"query_module","arguments":{...}}`），OpenAI 兼容端点与 Ollama 通用。设置页显示工具能力状态，检测到 `none` 时给出换模型建议。
- **运行指标**：`llm.js` 把三种协议的 token 用量归一化为 `{ promptTokens, completionTokens, totalTokens, generationMs }`；Ollama 系用服务端 `eval_count / eval_duration` 得到精确纯生成 tok/s，OpenAI / Claude 用 `usage` ÷ 请求耗时得平均 tok/s。`AgentService` 跨多轮工具循环累加后返回 `metrics`，输入框右下角展示 `tok/s · tokens · 生成耗时`。离线模式与无用量时不显示，不估算、不伪造。流式输出下增量文本先到、指标仍在流结束后一次算出，因此指标是本轮平均值而非逐 token 实时值。
- **模型预设**：`agent_profiles.json` 是唯一真相，`setConfig` 不再隐式登记；`agent.profiles` 直接读取列表与 `active`，输入框左下角下拉显示已保存配置（含实际端点）、离线路口与「管理模型…」，`agent.profile.select` 一键切换。状态点与「连接失败」文字由 `agent.brainStatus` 提供（内核按配置签名缓存 30 秒，设置页与输入框共用，不重复发请求），两个下拉均为 `UI.selectMenu` 主题化组件而非原生 `<select>`。

`agent.brain` / `agent.tools` / `agent.testBrain` / `agent.profiles` / `agent.profile.select` 等 RPC 提供大脑状态、工具清单、连通性测试与预设切换；配置弹窗里可直接测试连接。

**本轮补充（意图 / 时间 / 动态状态 / 提醒 / 多模态 / 一致性）**

- **意图边界**：system prompt 明确「加一个 / 新建 / 创建 … 模块」必须走 `propose_module`，禁止用 `propose_write` 往生活琐事里塞一条记录冒充建模块；离线 `intent.js` 的 `CREATION_OBJ_RE` 补「待办 / 事项 / 提醒」，并把 `concreteWrite` 收窄为明确的记账、收录动作，例句里有「记一下」不再一票否决。
- **优先级自决**：枚举字段生成时带 `default`（优先级「中」、状态「待办」），`propose_write` 对空枚举自动补默认值；只有用户明确说「很急 / 紧急 / 重要 / 优先级很高」才由模型判为「高」，不再反问用户。
- **时间不再错位**：`util.parseDateTime()` 把「明天早上9点」「后天下午3点」解析成本机本地时间戳；system prompt 给出本地时区与今天 / 明天 / 后天 00:00 的毫秒锚点，替换易误导的裸 UTC ISO。表单 `datetime-local` 空值不再偷填 `Date.now()`。早期因 UTC+8 偏移存成 17:00 的记录由 `ModuleGenerator._repairTimes()` 一次性纠正并补 `remindAt`。
- **状态不写死**：`schema.coerce()` 遇到枚举外的新值不再报 `VALIDATION_ERROR`，而是返回 `extraOption`，由 `BaseModule` 调 `registry.extendEnumOptions()` 持久化进自定义模块 schema；新增第 7 个工具 `propose_module_schema` 让模型提案新增状态，确认后走 `generator.modify()`；模块管理页的 enum 字段也能直接编辑选项。前端 `generic.js` 按状态分栏渲染看板，动态新增的状态自动多一列。
- **到点提醒**：新增 `core/modules/reminder.js`，`createKernel` 只装配、不自动起定时器，由 Node 宿主（Workbench）与 Demo 显式 `start()`，纯 Node 测试不残留定时器。已触发记录存 `agent_reminders.json`，不污染业务数据；`reminder` 事件经 Workbench 事件总线 → Electron IPC / SSE / DemoBackend 三通道推给前端，Electron 另发系统 `Notification`，页面内再弹一张提醒弹窗。截止时间已过且未完成的事项自动改成「已过期」。
- **刷新与状态一致性**：`shell.js::scheduleRefresh()` 每次刷新前重新 `loadRegistry()`；`rpc.js` 对写操作统一广播 `changed`；设置页删掉自带的 `lastCheck` 缓存，只信内核 `agent.brainStatus`（补 in-flight 去重与更完整的配置签名）；`ui-core.js::toast()` 按内容去重并限制同屏 3 条。聊天正文显式声明 `user-select:text`，可框选复制。这一条曾出现「源码改了但界面照旧选不了」：已开着的窗口 / `app.asar` 里的旧样式表不会因磁盘文件变化而重载，因此改为三层兜底 —— `shell.css` 声明 + `index.html` 内联 `!important` + `shell.js::ensureTextSelection()` 运行时注入（幂等）。**用户消息「框选没反应」的真因不是 `user-select`，而是 `.chat-msg.is-user .chat-bubble` 的背景与全局 `::selection` 高亮同为 `--accent-soft`、文字同为 `--text`，选中后视觉上毫无变化**；现给用户气泡内选区换 `--accent` / `--on-accent` 强对比配色，并同样写进内联样式与运行时注入。`chat-copy-btn` 一键复制按钮已移除，渲染时另对每条 `.chat-stream-text` 用 inline `!important` 强制可选中。真实 Chromium 探针验证过 computed `user-select: text` 与 `Selection.toString()` 均能取到文字。
- **工具循环兜底**：连续 3 次完全相同的工具调用提前熔断；轮数耗尽且无最终文本时补发一次不带 tools 的收尾请求，避免本地小模型反复 `query_module` 后落到「我查了一下，但没能组织出回答」；兜底文案区分「查过但没总结」与「空回复」。
- **图片输入**：输入框 `paste` / `drop` 读取图片并压缩成 dataURL（≤4 张），经 `agent.chat(images)` → `llm.encodeMessages()` 按 OpenAI `image_url` / Claude `image` base64 / Ollama `images` 三种协议编码；图片只随本轮请求发送，不落盘、不进对话历史。Web 模式请求体上限放宽到 12MB。

### 6.5 模块扩展

对话里说「我想记录待办事项」→ `ModuleGenerator` 解析模块名、字段与类型（内置待办 / 读书 / 健身 / 习惯 / 联系人 / 旅行模板，也支持「包含 A、B、C」显式列字段）→ 生成 schema 与接口骨架 → 注册（同样先预览确认）→ 侧边栏出现入口 → `generic` 视图自动渲染列表 + 表单 + 筛选 + 导入导出。新模块立即具备与内置模块一致的查询、写入与 Agent 可访问能力。

### 6.6 存储、备份与视觉

- 模块数据与注册表：项目 `data/modules/*.json`（fs 原子写），Demo 用 `localStorage['wb_ws_*']`，测试用内存适配器；`data/` 已加入 `.gitignore`（仅保留 `.gitkeep` 占位），不进版本库。
- 「设置」页统一收纳模型接入、数据备份 / 恢复、示例数据开关、清空对话与主题下拉，覆盖全部模块；每模块另有导入导出、清空示例；记账额外导出 CSV。Agent 首页只保留对话与输入框，输入框底部一行工具栏承载大脑切换、工具数与运行指标，不堆叠状态条、统计卡、引导横幅与待办提示；`.chat-compose { flex:none }` 与 `.chat-scroll { min-height:120px }` 保证矮窗口下输入框不被压缩裁切。
- **双生皮肤**：`renderer/theme-skins.css` 以 `[data-theme=kawaii|wild]` 重定义全部语义 token 与形状语言（大圆角软阴影 / 方角细线、粉彩渐变圆点 / 雾气渐层与 18px 纸纤维），不改任何 DOM，四套主题由 `settings.set('ui.theme')` 白名单、`UiBridge.setTheme`、`WorkbenchShell.setTheme()` 与宿主 `updateSettings` 全链路贯通；设置页主题行用 `UI.selectMenu` 下拉（四选项带色标），菜单圆角 / 描边 / 色标形状随皮肤变形，主题预览条同步展示主视觉与 6 色板。`index.html` 的 `.theme-decor` 仅在皮肤启用时显示，纯装饰不接收指针事件。两套方案各 8 个独立元素、色彩规范（OKLCH）、元素组合与排版建议见 `brand/theme-showcase.html`，与应用共用同一份 token；对比度按 WCAG 公式实测：kawaii 正文 12.87:1 / 次级 4.81:1 / 主按钮 5.68:1，wild 正文 15.43:1 / 次级 5.91:1 / 主按钮 9.82:1 / 用户气泡 10.65:1，全部 ≥ AA 4.5:1。**v2 修订**：初版 wild 以巨大正面兽瞳为主视觉，长时间注视有凝视感、高饱和橙与硬投影也过强；按 impeccable 的 quieter 流程重做为「雾林标本」——侧身鹿 + 月轮 + 三层山脊 + 蕨叶线稿（Forestcore / 19 世纪自然史图鉴方向），降饱和、字重 900→800、去掉硬投影与漂浮动画，正面眼睛彻底移除。网上参考过 Forestcore 设计语言、Forest Floor 色板与 Wikimedia Commons 的公共领域动物雕版；因当前环境无法下载二进制图片、且应用离线零 CDN，最终全部以本地内联 SVG 落地。遗留 `legacy.html` iframe 现在也同步皮肤：`generic.js` 在 iframe URL 带上当前主题名，`legacy.html` 引入 `theme-skins.css` 并在首帧套用；`shell.js::forwardTheme()` 主动下发，iframe 加载完成后由 `app.js` 用 `__wbThemeRequest` 请求补发，嵌入态只听父消息且不写自己的 `localStorage`。项目卡片（`.project-row`）与日志控制台（保留深色以利长时阅读，仅色相跟随皮肤）都会随主题变化。
- **旧界面嵌入去重**：`projects` 模块以 `legacy.html?embed=1` 挂载 iframe，`is-embed` 样式隐藏内层重复的品牌、主题按钮、窗口控制（`winControls`）、存储状态与冗余标题文字，只留「搜索 + 运行状态」一条 44px 工具条；外层同时隐藏该视图的标题栏并移除说明横幅。重复元素用 `display:none` 而非删除 DOM——`app.js` 仍绑定 `#themeBtn` / `#winControls` / `#modeLabel`，删节点会抛错。单独打开 `legacy.html`（不带参数）时仍是完整的独立旧界面。
- **侧边栏折叠**：左上角按钮切换 `body.sidebar-collapsed`（`.shell` 由 240px 收到 64px，隐藏文字/计数/徽标只留 `.mod-icon`），状态存 `localStorage['wb_sidebar_collapsed']`；窄屏 <880px 本来就是图标态，<768px 侧边栏整体隐藏时按钮随之不可见。
- **助理身份**：`agent_identity.json` 存 `{ name, avatar, avatarColor }`，`agent.identity` / `agent.identity.set` 读写；`_detectRename()` 在对话里识别「你叫 X / 以后叫你 X / 改名叫 X / 你名字改成 X / 名字设为 X」（排除「你叫什么名字」这类问句，也排除含「模块 / 页面」的模块改名），名字注入 `systemPrompt()`，并同步到侧边栏模块名、气泡头像与 6 套内联配色（`.avatar-c1..c6`）。这是工作台配置，不是模型的长期记忆。
- **多套模型配置（列表是唯一真相）**：`agent_profiles.json` 存 `{ active, list[] }`，每项含稳定 `custom_*` id、完整配置与实际请求端点。`setConfig` **只改当前生效的大脑与 `agent_config.json`，绝不增删列表**——旧版在这里按 `provider:model` 隐式 upsert，导致编辑 / 测试连接 / 切换配置都按新内容追加一份，删除后又会被写回来。列表只由 `saveProfile / updateProfile / removeProfile / switchProfile` 显式维护：编辑原地更新同一 id（名称随模型名同步）、删除正在使用的一份时同步把实时大脑切到新的 active（无剩余则离线）、切换只改 `active`。构造阶段仅当 `agent_profiles.json` **不存在**时迁移旧单份配置，用户主动删空后重启不会复活。`_profiles()` 做一次性规范化：清理旧版派生 id 的重复项、换成稳定 id、修复 active 指向（显式保存的配置不动，幂等）。设置页用 radio 卡片展示，输入框左下角下拉共用同一份数据。
- **图片头像与写入权限**：`agent_identity.avatarData` 存压缩后的 `data:image/...`（≤300KB，前端 canvas 裁成 128×128 JPEG），设置页右侧为可点击上传的头像预览，气泡头像同样渲染 `<img>`；非图片数据被内核拒绝。`agent_write_mode.json` 存 `confirm | auto`，输入框工具栏的 `.perm-select` 切换；`auto` 时 `chat()` 对模型提案与离线兜底提案都直接 `confirm({token, silent:true})` 落库（`silent` 避免重复写历史），返回 `autoApplied` 供气泡标注「已自动写入」。配置编辑走 `agent.profile.get`（密钥掩码）/ `agent.profile.update`（掩码不覆盖原值、正在使用时立即应用）。
- **自选数据目录**：`workbench.path.json`（项目根，仅存指针）由 `paths.js` 的 `defaultDataDir()` 读取，优先级 `WORKBENCH_DATA_DIR` > 用户选择 > 项目 `data/`。Node 宿主通过 `createKernel({host})` 注入 `dataDirInfo/setDataDir`，由 `system.dataDir` / `system.dataDir.set` 两个 RPC 暴露，三条传输层共用；`setDataDir` 校验绝对路径与可写性后，**只复制** `workbench.json` 与 `modules/*.json` 到新目录（不覆盖、不删源），实例仍用旧目录直到重启；浏览器 Demo 无 host，返回 `supported:false`。
- **新建 / 编辑 / 状态检测**：设置页「配置模型」传 `isNew` 打开空白模板（`provider=openai`、密钥与模型名留空），保存走 `agent.profile.save(name, config)` 生成独立 `custom_*` 预设并立即启用；编辑传 `isEdit`，弹窗标题为「编辑模型配置」、按钮为「保存修改」，走 `agent.profile.update(id, config)` 原地写回。弹窗「测试连接」改调 `agent.testConfig`，用临时 `LLMClient` 测草稿，**不落盘、不改当前大脑、不新增配置**。设置页渲染后与输入框都异步调 `agent.brainStatus`（内核按配置签名缓存 30 秒；显式「测试连接」按钮仍走 `agent.testBrain` 强制刷新并更新缓存），圆点按 `ok` 显示绿/红/灰并附状态文字，未选中的卡片 `opacity:.58` 置灰且状态显示「未启用」。输入框额外显示红点 +「连接失败」短文案，与设置页状态一致。
- **一句话多笔与全路径写入权限**：`intent.js` 的记账分支按 `[，,、;；]|还有|另外|再加|以及|顺便` 拆分片段、各自抽金额生成 `payloads[]`；`_buildPreview` 据此生成 `preview.batches[]`，前端渲染成多组字段，`confirm()` 按 `payloads` 批量写入。模型侧把 `proposal` 改为 `proposals[]`，一次回复里的多个写提案在自动模式逐条落库、在确认模式合并成一张多组预览卡。`_autoApplyIfNeeded()` 统一被主离线分支、**模型失败降级分支**与模型提案分支调用，修掉之前降级路径不遵守「自动写入」的漏洞。
- **上下文边界**：每次请求携带前端 `history` 的最近 10 条（每条截断 2000 字），多轮工具结果只在本次请求内有效；刷新界面从 `agent.history` 恢复最近 60 条气泡（仅 role/content）。**没有跨会话的长期记忆**：无用户画像、偏好沉淀、摘要压缩或向量检索，系统提示词每次按当前时间、模块清单与助理名重建。对话记录本身存 `data/modules/data_agent.json`，可在设置里清空。
- **示例数据默认关闭**：`registry.json` 的 `settings.seedSamples=false`，且每个模块记录 `seeded` 标记，因此工作台开箱为空、清空后重启不会重新注入。需要演示时由「设置 → 数据」通过 `registry.seedSamples` / `module.seedSamples` 显式开启或手动加载；`module.clearSamples` / `module.clearAll` 清空，注入的记录统一带 `_sample:true`。用户已登记的 `data/workbench.json` 项目数据不参与任何清空操作。
- 图表全部手写内联 SVG（分组柱状图 / 收入·支出双环形图），零外部框架、CDN、字体依赖；支出红、收入绿、货币 ¥。柱状图在每根非零柱顶显示紧凑金额（图例标注「单位：¥」，同一分组两根柱都有金额时收入标签上移一行避免重叠，图表顶部预留 12px 标签空间）；两个图表共用 `640×232` 视口，`.chart-box .panel-body` 用 flex 列布局、图例 `margin-top:auto` 贴底，保证左右两栏组件平齐。环形图左侧为收入分类、右侧为支出分类，各自中心显示合计，单一分类占 100% 时用描边圆环避免 SVG 弧线退化；「结余变化趋势」折线图按用户反馈移除——曲线信息量低，关键数值已由柱顶标签直接给出。
- 前端交互遵循单向调用链：`交互 → 改数据 → refreshAll() → renderSidebar / renderHead / renderView / renderStatus`，渲染函数互不调用，杜绝循环刷新。
- 响应式：窄屏侧边栏转底部 Tab，按钮 ≥44px、输入框 16px，适配 iPhone 底部安全区。

### 6.7 新增文件清单

| 路径 | 职责 |
|---|---|
| `core/modules/*.js` · `defs/*.js` | 同构内核与 5 个模块定义（4 个首批 + 旧项目适配） |
| `core/modules/tools.js` | 模型可调用的工作台工具定义与执行器（注册中心动态生成） |
| `core/modules/llm.js` | 可插拔大脑：中立消息/工具协议 → OpenAI / Claude / Ollama 各协议适配 |
| `core/modules/agent.js` | 模型驱动的多轮 AgentLoop + 写提案确认 + 离线降级 |
| `renderer/index.html` · `shell.js` · `shell.css` | 新工作台壳层、默认 Agent 首页、动态侧边栏 |
| `renderer/legacy.html` | 旧界面原样保留，供 projects 模块 iframe 复用 |
| `renderer/modules/*.js` | 四个模块界面、模块管理、动态模块通用界面、SVG 组件 |
| `renderer/demo-kernel.js` | Demo 模式在浏览器内装配完整内核 |
| `scripts/module-test.js` | 31 组架构测试（接口 / 生命周期 / 权限 / 意图 / 生成 / 持久化 / 同构 / 数据目录 / 示例策略 / 模型大脑 / 运行指标与预设 / 弹窗回调顺序 / 本地模型端点 / 工具能力探测 / 身份与多配置 / 图片头像与写入权限 / 新建配置与多笔写入 / 日志内容判级与无感刷新 / 配置编辑去重与删除不复活 / 状态缓存与主题下拉与 iframe 转发 / 时间解析与动态状态 / 流式输出与用户消息框选高亮 / 双生皮肤与四主题下拉 / 账目图表柱顶金额与移除折线 / 双环形饼图与 iframe 主题同步 / 退出清理与可爱皮肤卡片横条 / 模块宇宙管理页 RPC 信封契约） |

**iframe 桥接坑**：`renderer/legacy.html` 被工作台以 iframe 嵌入时，Electron 默认不把 preload 注入子框架，旧页面拿不到 `window.workbench` 会退化成 `demo` 模式，显示出 `demo.js` 里的 8 个模拟项目而不是真实登记的项目。修复为两层：`electron/main.js` 开启 `nodeIntegrationInSubFrames: true`；`renderer/api.js` 在检测到父页面已有真实 `WB` 时直接复用父页面实例（`invoke` / `on` / `mode` 全量代理）。两种运行形态都已实测：iframe 的 `body.dataset.mode` 为 `electron` / `web`，演示徽标隐藏，项目数为 `data/workbench.json` 里的真实条数。**另一个坑**：preload 注入子框架只解决了「能调用」，`webContents.send` 的事件仍然只到主框架；所以后端事件由主框架 `postMessage` 转发，嵌入态不再自行订阅（详见 1.3 无感状态更新）。

---

## 7. 模块宇宙 · Agent 驱动的模块化工作台（v3）

> 参考 DeepSeek Harness（`github.com/deepseek-ai/deepseek-harness`）的 Cordis 内核与 arXiv:2608.25512《A Programming Paradigm for Spatiotemporal Composability》。三根柱子与本项目实现的对应关系：
>
> | 论文 / Cordis 概念 | 本项目落点 |
> |---|---|
> | 时间可组合：副作用 Γ → Γ × (Γ → Γ)，逆函数按 LIFO 累积回收 | `audit.js` 写前 `before` 快照、事务失败逆序恢复、`undo` / `rollback` |
> | 空间可组合：依赖声明、反应式激活/去激活、UNLOADING 守卫 | `universe.js` 的 `deps` 图、循环检测、删除时依赖方级联 `disabled` |
> | append-only trajectory，可检索 / 重放 / resume | `universe_audit.json` FNV 哈希链 + `verify_audit` + 独立 CLI |
> | 余效应隔离（多租户 / 沙箱） | `workspace.js` 的 `userId` + `workspaceId` 隔离域 |
> | 余效应拦截（文件系统依赖携带路径白名单） | `WorkspaceGuard.assertWritable` + 宿主 `_workspaceFileIO` 双检 |

### 7.1 分层与装配顺序

```
core/modules/
  workspace.js   WorkspaceGuard：路径规范化 / 越界拒绝 / 用户与工作区隔离 / 可注入 IO
  audit.js       AuditService：哈希链 / 快照 / 事务 / undo / rollback / 稳定点
  universe.js    Universe：七类模块的统一模型 / 依赖图 / 代码引用抽取
  permission.js  PermissionGuard：Agent 全权限裁决（沙箱内最高 CRUD）
  agentops.js    AgentOps：18 个感知与写工具 + systemPrompt 能力与边界说明
```
`core/modules/index.js::createKernel()` 按 `guard → audit → universe → permission → agentops` 装配；`audit.permission` 反向注入实现纵深防御；`registry.permissionGuard` 让业务模块的 actor 裁决也走同一套边界；`agent.{guard,audit,universe,permission}` 挂载给 AgentService。首次启动 `universe.seedSystem(registry)` 把现有真实模块登记进统一目录并 `markStable('初始基线')`。`agentFullAccess` 默认 `true`，传 `false` 回落 v2 受限策略。

### 7.2 统一模块记录

```jsonc
{
  "id": "um_<slug>_<uid>", "kind": "page|data|config|capability|code|composite|workspace",
  "name": "周报看板", "description": "用户可自由指定的说明文本",
  "owner": "local-user | *", "workspaceId": "default",
  "status": "enabled|disabled|deleted", "version": 1,
  "deps": ["um_sys_agent"],          // 空间可组合：依赖声明
  "files": ["renderer/modules/weekly.js"],
  "schema": null, "config": {}, "layout": {}, "capability": {},
  "tags": [], "createdAt": 0, "updatedAt": 0, "createdBy": "user",
  "history": [{ "at": 0, "action": "create|update|delete|restore|deactivate", "by": "user" }]
}
```
接口：`create / list(query) / get / update / rename / remove(软删除) / restore / compose / deps / dependents / graph / codeRelations / stats / seedSystem / ensureRefIds / resolveId`。所有写经 `AuditService.apply` 的 `doc` 事务（整份 `universe.json` 的 before/after），因此模块目录本身也能被撤销与回滚。`codeRelations()` 用正则抽取 `require('x')` / `import ... from 'x'`，映射到已登记模块的 `files`，形成 `import` / `external` 边。

**双 ID 空间桥接（重要）**：业务注册中心用 `navigation`，宇宙目录用 `um_sys_navigation`。系统记录带 `refId` 指向业务模块 id；`resolveId()` 接受宇宙 id / 业务 id / 显示名称三种标识，`ensureRefIds()` 在启动时幂等迁移老数据。若只改宇宙记录，侧边栏读的 `registry.metadata.name` 不会变，表现为「改了没反应」。因此 `update/rename` 对 `refId` 记录额外生成一份 `module_overrides.json` 的 doc op，与宇宙记录**同一事务**提交；`AuditService` 在 apply/undo/rollback 后调 `registry.applyOverrides()`，它先把所有模块元数据恢复到定义原值、再套用覆盖（保证撤销不残留），并 `_changed()` 推事件刷新侧边栏。覆盖只存独立配置、不污染 `customDef`，所以「原始定义 + 覆盖」两层始终可分，重启与回滚都从同一基准重建。

### 7.3 权限矩阵

| 角色 | 作用域 | 读 | create | update | delete | import | 写文件 |
|---|---|---|---|---|---|---|---|
| `system` | 内核自检 | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| `user`（前端） | 当前用户 + 工作区 | ✓ | ✓ | ✓ | ✓ | ✓ | ✓（经沙箱） |
| `agent`（full，生产默认） | 当前用户 + 工作区 | ✓ | ✓ | ✓ | ✓ | ✓ | ✓（经沙箱） |
| `agent`（legacy） | 同上 | ✓ | 需确认令牌 | ✗ | ✗ | ✗ | ✗ |

**任何角色都绕不过**的硬边界：绝对路径 / 盘符 / UNC / `..` / URL 编码绕过 / NUL → `PATH_ESCAPE_DENIED`；改写 `universe_audit*` / `universe_snap_*` → `AUDIT_PROTECTED`；跨用户 → `CROSS_USER_DENIED`；跨工作区 → `CROSS_WORKSPACE_DENIED`；用户显式关闭 `agentWrite` → `AGENT_WRITE_RESTRICTED`。渲染进程只通过 `preload` 的 `invoke/on` 访问主进程，`RPC.handle` 是方法白名单；文件 IO 只在 Node 宿主里，做 `path.resolve` 前缀 + `fs.realpathSync` 双检（防符号链接逃逸）。

用户隔离通过 `universe.users / addUser / setUser` RPC 暴露，**仅前端用户通道可用**；Agent 没有切换用户的工具，无法绕过 owner 校验。审计快照里也记录 `scope`，CLI 撤销时会拒绝跨用户 / 跨工作区的变更。

### 7.4 审计与回滚状态机

```
begin → 校验(权限 + 路径) → 写快照 snap_<changeId> → 逐 op 执行
  ├─ 任一步失败 → LIFO 恢复已执行 op → 删除快照 → TRANSACTION_FAILED（不入链）
  └─ 全部成功 → append 一条 change 事件（FNV 哈希链）→ 返回 changeId
```
事件是 append-only：`undo` / `rollback` / `mark_stable` 都**追加新事件**，绝不修改旧事件，否则哈希链断裂。`verifyChain()` 同时校验 `prevHash + core` 的哈希与事件正文（防止只改 `reason` 保留 hash 的篡改）。回滚模式：`undo(changeId)`、`rollback({steps})`、`rollback({toSeq})`、`rollback({toStable:true})`；`markStable(label)` 记录当前 seq。`scripts/rollback.js` 完全自包含（不 require 项目任何模块），在应用无法启动时仍能读审计链与快照恢复文件。

### 7.5 自定义工作台流程与三端形态

用户自然语言 → `systemPrompt`（12 条业务规则 + `_promptAddendum()` 的模块宇宙说明）→ 模型调用 26 个工具之一 → `tools.js::execute` 的 default 分支委托 `AgentOps.execute` → 权限裁决 → 事务 → 审计 → 回填 `changeId`。写操作不再需要人工确认，安全性由「沙箱 + 事务 + 可回滚」替代。管理页 `renderer/modules/universe.js` 提供模块目录、内联 SVG 依赖图、审计时间线、首屏导出/导入备份与一键回滚；渲染函数互不调用，统一由 `refreshAll()` 调度。**RPC 契约**：`shell.js#rpc` 负责校验 `{success,data,error}` 信封、失败抛 `Error`、成功只返回 `data`；所有页面（含管理页）必须直接消费该返回值，不得再判一次 `success` 或再取一层 `data`。管理页曾因二次解包导致首屏恒定抛「操作失败」，现由第 30 组测试锁定，且工具调用的错误信息统一带工具名前缀便于定位。

**流式输出链路**：前端 `send()` 生成 `turnId` 并先插入一条 `.is-streaming` 占位气泡 → `agent.chat({stream:true, turnId})` → `rpc.js` 从 `kernel.emit`（宿主 `onEvent` 注入的同进程函数，不能进 RPC payload）构造 `onDelta / onToolCalls / onReasoning` → `llm.js` 带 `stream:true` 请求并逐帧解析 SSE → `chat-stream` 事件经 Electron `wb:event` / Web SSE / Demo `emit` 三种通道到界面 → `appendDelta()` 只改最后一条气泡的 `.chat-stream-text` 文本节点 → Promise resolve 后 `finishTurn()` 用完整 `reply` 覆盖并 `paint()` 一次补齐引用与工具轨迹。事件带 `turnId`，多端广播也不会串台；`chat-stream` 绝不能复用 `change`（会触发 `scheduleRefresh`，使 `ctx.isStale()` 失效并冲掉正在输入的草稿）。超时策略：`timeoutMs` 只覆盖「连上并拿到响应头」，流式期间放宽到 ≥180s，避免长回复被 30 秒掐断。

| 形态 | 文件 IO | 事件通道 |
|---|---|---|
| Electron | `core/index.js::_workspaceFileIO()`（真实 fs，项目根） | IPC `wb:invoke('rpc', ...)` |
| Web | 同一份 Workbench 宿主实现 | REST `/api/rpc` + SSE |
| Demo / 测试 | `WorkspaceGuard.MemoryIO`（内存） | `DemoBackend` / 直接调用 |

打包成 exe 后 `resources/app.asar` 只读，`write_file` 会失败并自动事务回滚；代码改写面向开发态。

### 7.6 验证用例与冒烟清单

`scripts/universe-test.js`（13 组，`npm run test:universe`）覆盖：沙箱八类越界、用户/工作区隔离、七类模块 CRUD 与组合/循环检测/反应式去激活、full 与 legacy 权限对比、全局感知与代码引用、哈希链篡改检出、事务中途失败全回滚、undo / 稳定点 / 按步回滚 / 回滚可审计、端到端 Agent 工具链（含回滚后文件消失）、RPC 备份恢复、独立 CLI、前端单向调用链静态冒烟。

`npm test` = 冒烟 4/4 + 模块架构 31/31 + 模块宇宙 13/13 + controller / logs / gating / body 四个专项；`npm run check` 校验全部 66 个 JS。真实 fs 链路另行验证：写盘 → 读回 → 越界拒绝 → `node scripts/rollback.js undo <id>` 恢复文件 → 审计链完整。

**交付前冒烟清单**：① 调用链无环（6 个渲染函数只被 `refreshAll` 调用）② 初始化链路通畅 ③ DOM 元素存在 ④ 空数据不崩（首次 `seedSystem`）⑤ 日期与 seq 边界 ⑥ 事件绑定在渲染后 ⑦ 变量作用域 ⑧ 模块数与规模合规（本期 6 个子系统按骨架→增量写入完成，每步保持可运行）。

