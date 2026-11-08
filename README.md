# MY DESK · 模块化个人工作台

> 由原「LOCAL BENCH 本地项目启动工作台」重构而来：桌面应用 / 打包名仍为 **LOCAL BENCH**，界面壳层升级为可插拔模块的个人工作台。原有项目登记、一键启停、实时日志能力完整保留，并作为第一个模块接入统一注册中心。

默认打开就是 **私人 Agent 对话页**——像平时说话一样查数据、记事情，不用先切换模块。

## 它能做什么

- **个人 Agent 主控（默认首页）** — “昨天花了多少钱”“今天做了什么”“MDN 是做什么的”“把某网站收入导航”都能听懂；只读查询直接答，**所有写操作先在对话里展示变更预览，确认后才落库**；匹配不到模块时回「未找到对应模块，是否创建新模块？」
- **个人网站导航** — 名称 / URL / 一句话用途 / 标签 / 添加时间；点卡片新标签页打开；搜索、标签筛选、增删改查、JSON 导入导出
- **收支记账** — 金额 / 收支类型 / 可自定义分类 / 发生时间 / 备注；按日周月年统计，手写 SVG 柱状图、饼图、折线图；分类、时间范围、金额区间组合筛选；CSV / JSON 导出
- **生活琐事日志** — 标题 / 时间 / 地点 / 参与人 / 描述 / 标签；生病、拜访、游戏通关、观影、运动五个模板；时间线、搜索、标签筛选、编辑删除
- **模块管理** — 启用 / 停用 / 卸载 / 升级 / 权限控制（读取、写入、Agent 受限写、管理）；用一句话生成新模块，自动出 schema、统一接口与「列表 + 表单 + 筛选」界面，侧边栏立刻出现入口
- **本地项目** — 原工作台全部能力，零数据迁移接入新架构

## 快速开始

**最省事**：双击根目录 `start-desktop.bat`。首次运行会自动安装 Electron（已配置国内镜像）并打开窗口。

```bash
npm install          # Node >= 18
npm start            # 启动桌面窗口（默认进入 Agent 对话页）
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
| 双击 `renderer/index.html` | 离线 Demo，内核在浏览器里跑，数据存 localStorage（顶栏有「演示数据」徽标） |
| `npm run check` | 全量 JS 语法检查（递归覆盖 `core/modules/`、`renderer/modules/`） |
| `npm test` | 旧链路冒烟测试 + 模块架构测试 |
| `npm run test:modules` | 只跑模块架构测试（10 组） |

`PORT` / `HOST` 可改 Web 模式监听地址。国内网络可用 `ELECTRON_MIRROR`、`ELECTRON_BUILDER_BINARIES_MIRROR` 指向 npmmirror 加速。

## 可插拔模块架构

```
renderer/          新 Shell（默认 Agent 首页）+ 各模块界面 + 通用 UI / 手写 SVG 图表
   legacy.html     旧工作台完整界面，由「本地项目」模块以 iframe 复用
core/modules/      同构内核（Node 与浏览器共用同一份 UMD 脚本）
   errors.js       统一错误码 + { success, data, error }
   schema.js       字段定义、按 schema 校验、通用查询执行器
   storage.js      fs 原子写 / localStorage / 内存 三种适配器
   base.js         BaseModule：metadata / query / mutate / schema + 生命周期
   registry.js     统一模块注册中心：注册·启停·卸载·升级·权限·统一调用
   datalayer.js    统一数据访问层（Agent 跨模块查询/操作的唯一通道）
   intent.js       离线中文口语意图引擎（无需模型即可准确执行）
   modulegen.js    自然语言 → schema + 接口骨架 + 注册
   llm.js          OpenAI 兼容 / Claude / Ollama / LM Studio / llama.cpp
   agent.js        私人秘书助理：只读查询、预览确认、兜底引导
   rpc.js          三种传输层共用的统一方法表
   defs/           四个首批模块 + 旧项目适配模块的声明式定义
```

**统一接口**：每个模块都实现 `metadata`（名称/描述/版本/能力列表）、`query(params)`、`mutate(action, payload)`、`schema`（供 Agent 理解与校验），恒返回 `{ success, data, error }`，共用一套错误码。动态生成的模块用同一个 `BaseModule`，因此天生具备与内置模块一致的能力。

**统一调用**：Electron IPC（`rpc`）、REST（`POST /api/rpc`）、Demo（浏览器内内核）三条通道共用 `core/modules/rpc.js`，业务逻辑不重复。前端交互遵循「改数据 → `refreshAll()` 统一刷新」，渲染函数之间不互相调用。

**权限与生命周期**：停用后业务调用返回 `MODULE_DISABLED`（元数据仍可查）；Agent 仅可执行受限写（默认只允许新增），且必须携带确认令牌，删除 / 修改 / 导入一律拒绝；模块级权限可在「模块管理」里调整。内置模块不可卸载，卸载自定义模块默认保留数据。

**模型接入**：在 Agent 页「模型设置」里配置外部 API（baseUrl / apiKey / 模型名 / temperature / maxTokens、Claude API）或本地模型（Ollama / LM Studio / llama.cpp 服务地址、本地模型路径）。未配置或调用失败时自动回退内置离线意图引擎，工作台功能不受影响；桌面版由主进程发请求，密钥不进入页面。

**数据安全**：所有数据落在项目根目录 `data/`（`data/workbench.json` 存项目登记，`data/modules/*.json` 存模块注册表与业务数据），**不写入 C 盘用户目录**；`data/` 已加入 `.gitignore`。首次启动会把旧版放在 `~/.local-bench/` 的数据自动复制迁移进来（源文件保留为备份）。打包成 exe 后改用 exe 同级 `data/`，也可用环境变量 `WORKBENCH_DATA_DIR` 指定其他目录。首屏提供「导出 JSON 备份 / 导入恢复」，每个模块可单独导入导出并清空示例数据。图表全部为内联 SVG，页面零外部框架 / CDN / 字体依赖。

**空白起步**：示例数据默认关闭，网站导航 / 收支记账 / 生活琐事 / Agent 对话首次打开都是空的，由你自己录入真实数据；清空后重启也不会「复活」。想看效果可在「模块管理 → 示例数据」里打开开关或一键手动加载，之后用各模块的「清空示例」删掉。`data/workbench.json` 里你之前登记的本地项目始终保留，不受任何影响。

## 目录结构

```
renderer/   新工作台壳层、模块界面、通用组件、旧界面 legacy.html
core/       唯一业务真相来源：项目存储 / 进程 / 日志 / 解析 + 可插拔模块内核
electron/   主进程、IPC 桥接、启动过场窗口
server.js   纯 node:http 的 REST + SSE + 静态服务（含 /core/modules/ 映射）
brand/      Rz 品牌资产（SVG / PNG）
build/      应用图标
scripts/    语法检查、旧链路冒烟测试、模块架构测试
data/       本机数据（workbench.json + modules/），已 gitignore
DESIGN.md   完整设计文档与架构说明
```

传输层做薄：Electron IPC、REST + SSE、Demo 三种形态共享 `core/` 里 100% 的业务逻辑，因此核心链路可以用纯 Node 测试覆盖。除 Electron 与 electron-builder 外无运行时第三方依赖。

## 说明

- 项目数据在 `data/workbench.json`，模块数据在 `data/modules/`，均属于本机状态，不提交仓库；C 盘 `~/.local-bench/` 里若还留有旧副本，只是迁移时保留的备份，应用不会再读写它。
- 打包产物 `dist/` 体积较大，不纳入版本管理，请通过 Release 分发。
- 「本地项目」模块以 iframe 复用旧界面：桌面版已开启 `nodeIntegrationInSubFrames` 让 preload 注入子框架，并在 `api.js` 里加了「复用父页面 WB」兜底，因此读到的是 `data/workbench.json` 里你登记的真实项目，**不是演示数据**；只有双击 HTML 的离线 Demo 模式才会显示 `demo.js` 里的模拟项目（顶栏有「演示数据」徽标）。
- Demo 模式下「本地项目」为只读预览（进程与日志用模拟数据），其余模块功能完整、数据可持久化。
- 部署 / 公网访问不在本桌面应用范畴；页面不预填任何真实隐私数据。

> ⚠️ 某些基于 Electron 的 IDE 集成终端会注入 `ELECTRON_RUN_AS_NODE=1`，导致 Electron 退化成纯 Node、不弹窗口。`start-desktop.bat` 已自动清除；命令行下可用 `env -u ELECTRON_RUN_AS_NODE npm start`（Git Bash）或 `Remove-Item Env:ELECTRON_RUN_AS_NODE; npm start`（PowerShell）。
