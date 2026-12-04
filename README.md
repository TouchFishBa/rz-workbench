# MY DESK · 模块化个人工作台

> 由原「LOCAL BENCH 本地项目启动工作台」重构而来：桌面应用 / 打包名仍为 **LOCAL BENCH**，界面壳层升级为可插拔模块的个人工作台。原有项目登记、一键启停、实时日志能力完整保留，并作为第一个模块接入统一注册中心。

默认打开就是 **私人 Agent 对话页**——像平时说话一样查数据、记事情，不用先切换模块。

## 它能做什么

- **个人 Agent 主控（默认首页）** — **接入的 AI 模型就是工作台的大脑**：模型自己决定调用哪些工具、查哪个模块、怎么组织回复（不是固定话术匹配）。支持外部 API（OpenAI 兼容 / Claude）与本地部署模型（Ollama / LM Studio / llama.cpp），换模型只改配置。只读查询直接答，**所有写操作先在对话里展示变更预览，确认后才落库**；未接模型时明确标注「离线指令模式」并降级。
- **个人网站导航** — 名称 / URL / 一句话用途 / 标签 / 添加时间；点卡片新标签页打开；搜索、标签筛选、增删改查、JSON 导入导出
- **收支记账** — 金额 / 收支类型 / 可自定义分类 / 发生时间 / 备注；按日周月年统计，手写 SVG 柱状图（每根柱顶显示金额）与收入 / 支出双环形分类图（两栏共用 640×232 视口、图例贴底平齐）；分类、时间范围、金额区间组合筛选；CSV / JSON 导出
- **生活琐事日志** — 标题 / 时间 / 地点 / 参与人 / 描述 / 标签；生病、拜访、游戏通关、观影、运动五个模板；时间线、搜索、标签筛选、编辑删除
- **模块管理** — 启用 / 停用 / 卸载 / 升级 / 权限控制（读取、写入、Agent 受限写、管理）；用一句话生成新模块，自动出 schema、统一接口与「列表 + 表单 + 筛选」界面，侧边栏立刻出现入口
- **模块宇宙（一切皆可模块）** — 页面 / 数据 / 配置 / 能力 / 代码 / 组合 / 工作区 统一为同一种模块；Agent 在【当前用户 + 当前工作区】内拥有最高增删改查权限，可自由创建、组合、重命名、删除、查询专属模块并改写项目内代码；所有写自动进入事务与 append-only 哈希审计链，支持单条撤销、按步回滚、稳定点回滚，应用起不来时还有独立命令行回滚入口
- **到点弹窗提醒** — 待办类模块自带宽松的「提醒时间」字段，内核每 30 秒扫描所有模块的 datetime 字段，到点由 Electron 系统通知 + 页面弹窗双重提醒（已触发去重）；截止时间已过且未完成的事项自动归入「已过期」，状态枚举可随时由助理新增，不写死
- **本地项目** — 原工作台全部能力，零数据迁移接入新架构；实时日志**按内容判级**（llama.cpp / Vite / uvicorn 等写到 stderr 的普通 INFO 不再误标成 `ERR`），页签为「全部 / 输出 / 异常」；启动或状态变化时**就地更新卡片**，不重载内嵌页面、不闪烁、不把列表滚动拽回顶部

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

### Windows 独立版本启动器

使用 Node.js 22 或更新版本。将 `launcher` 目录保存在候选应用目录之外，并为启动器选择专用宿主目录，例如 `D:\My-IP-Host-Control\launcher`。输入由打包生成的 `win-unpacked` 应用目录。先用 `inspect` 计算摘要，核对候选后将该 `candidateId` 传给 `activate`。

```powershell
node launcher/launch.js inspect 'D:\Builds\My-IP\win-unpacked' 1.0.1
node launcher/launch.js activate 'D:\My-IP-Host-Control\launcher' 'D:\Builds\My-IP\win-unpacked' 1.0.1 '<candidateId>'
node launcher/launch.js status 'D:\My-IP-Host-Control\launcher'
node launcher/launch.js start 'D:\My-IP-Host-Control\launcher'
```

首次 `activate` 可在摘要后追加一个已停止使用的业务数据目录，作为初始副本。以后切换会复制启动器管理的数据和控制存储，包括对应的工程任务记录。切换前关闭由该启动器打开的工作台。启动器检查实际 Electron 界面、核心 RPC 和 Agent 的只读审计校验工具。候选通过检查并正常退出后，才成为 `start` 选用的版本。候选启动失败或试运行中断时，已启用的版本及其数据继续可用。用 `status` 查看失败原因和包内文件差异。

试运行使用数据副本及独立浏览器配置，应用进程具有当前 Windows 用户的权限。此流程由用户批准候选哈希后从独立命令行触发，适用于本机受信候选的试运行和切换。

工程任务也可自动提交本机更新。先用独立启动器为目标登记初始版本。源码版使用项目自带的宿主工具链。已打包的工作台可用 `WORKBENCH_RELEASE_TOOLCHAIN` 指向预先安装了依赖和 Electron 运行时的可信源码目录。`WORKBENCH_RELEASE_TARGET` 可指定已登记的启动器目录，默认使用当前受管实例的目标或宿主控制目录下的 `launcher`。设置 `WORKBENCH_LOCAL_NPM_CACHE` 指向锁文件对应的完整离线缓存。Windows 图标编辑工具可用 `WORKBENCH_RELEASE_RCEDIT` 指定，默认读取本机 Electron Builder 缓存。

在「Agent → 工程任务 → 查看工作区 → 发布 Windows 候选」，先对当前候选跑适用的验收，再预览并授权发布。工作台自动打包这份修订、计算包摘要、提交给独立启动器，并保存回执。正在运行的受管工作台会正常退出，由启动器试运行候选后打开可用版本。重新打开工程任务的「查看发布结果」可读取结果。自动发布产物为 `win-unpacked`，使用声明式打包配置和离线依赖，安装包仍可通过上面的 `dist` 命令生成。

其他运行形态：

| 命令 / 操作 | 说明 |
| --- | --- |
| `npm run serve` | 本地 Web 模式，浏览器打开 `http://127.0.0.1:4173` |
| 双击 `renderer/index.html` | 离线 Demo，内核在浏览器里跑，数据存 localStorage（顶栏有「演示数据」徽标） |
| `npm run check` | 全量 JS 语法检查（递归覆盖 `core/modules/`、`renderer/modules/`） |
| `npm test` | 冒烟 + 模块架构 + 模块宇宙 + controller / logs / gating / body 专项测试 |
| `npm run test:modules` | 只跑模块架构测试（31 组） |
| `npm run test:universe` | 只跑模块宇宙验证（13 组） |
| `npm run rollback -- list` | 查看变更审计链；`undo <id>` / `steps <N>` / `stable` / `to <seq>` 回滚 |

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
   intent.js       离线指令模式（未接模型时的兜底，不伪装成 AI）
   modulegen.js    自然语言 → schema + 接口骨架 + 注册
   tools.js        模型可调用的工作台工具（注册中心动态生成）
   workspace.js    工作区沙箱 + 用户隔离域：路径越界 / 跨用户 / 跨工作区拒绝
   universe.js     统一模块模型：七类模块 CRUD / 组合 / 依赖图 / 代码引用
   audit.js        append-only 哈希审计链 / 写前快照 / 事务 / undo / rollback / 稳定点
   permission.js   Agent 全权限裁决（沙箱内最高 CRUD，越界即拒）
   agentops.js     19 个感知与写工具：inspect / 模块 CRUD / 文件读写 / 审计回滚 / 助理身份
   llm.js          可插拔大脑：中立工具协议 + SSE 流式增量 → OpenAI / Claude / Ollama 适配
   reminder.js     到点弹窗提醒（30s 扫描、去重、过期状态）
   agent.js        模型驱动的多轮 AgentLoop + 写提案确认 + 离线降级
   rpc.js          三种传输层共用的统一方法表
   defs/           四个首批模块 + 旧项目适配模块的声明式定义
```

**统一接口**：每个模块都实现 `metadata`（名称/描述/版本/能力列表）、`query(params)`、`mutate(action, payload)`、`schema`（供 Agent 理解与校验），恒返回 `{ success, data, error }`，共用一套错误码。动态生成的模块用同一个 `BaseModule`，因此天生具备与内置模块一致的能力。

**统一调用**：Electron IPC（`rpc`）、REST（`POST /api/rpc`）、Demo（浏览器内内核）三条通道共用 `core/modules/rpc.js`，业务逻辑不重复。前端交互遵循「改数据 → `refreshAll()` 统一刷新」，渲染函数之间不互相调用。

**权限与生命周期**：停用后业务调用返回 `MODULE_DISABLED`（元数据仍可查）。模块宇宙内核下 Agent 在【当前用户 + 当前工作区】作用域内拥有对模块与代码的最高增删改查权限，写操作由工作区沙箱与审计事务兜底（见下文「模块宇宙」）；`createKernel({agentFullAccess:false})` 可回落到旧的「只允许新增 + 确认令牌」策略。用户在「模块管理」里显式关闭 `agentWrite` 仍然生效，Agent 不能绕过。内置模块不可卸载，卸载自定义模块默认保留数据。

**模型即大脑**：在「设置 → AI 大脑」里配置外部 API（baseUrl / apiKey / 模型名 / temperature / maxTokens、Claude API）或本地模型（Ollama / LM Studio / llama.cpp 服务地址、本地模型路径），并能一键「测试连接」。模型通过 7 个业务工具（`list_modules` / `get_schema` / `query_module` / `search_workbench` / `propose_write` / `propose_module` / `propose_module_schema`）加上 18 个模块宇宙工具（`inspect_workspace` / `list_universe` / `get_module` / `read_file` / `query_graph` / `audit_log` / `verify_audit` / `create_module` / `update_module` / `rename_module` / `delete_module` / `restore_module` / `compose_modules` / `write_file` / `delete_file` / `undo_change` / `rollback_changes` / `mark_stable` / `set_agent_identity`）操作工作台，共 26 个；工具定义由注册中心实时生成 —— 新增模块后模型自动具备查询与写入能力。AgentLoop 用统一的中立消息格式编排「模型 → 工具 → 结果回填 → 模型」多轮循环，各模型协议的 function calling / tool_use 转换由 `llm.js` 负责，**换任何模型都不改工作台代码**。未配置或调用失败时才降级到离线指令模式（设置页显示当前大脑状态，不伪装成 AI）；桌面版由主进程发请求，密钥不进入页面。

**本地模型怎么填**：选 `llama.cpp / 本地代理` 或 `LM Studio` 后，只在「本地服务地址」填 `http://127.0.0.1:8080` 这类地址即可，工作台自动补成 `/v1/chat/completions`；「模型名」可留空（用服务启动时加载的模型，也可填 `/v1/models` 返回的 id），「接口地址 / API 密钥」对本地模型不生效，界面会按接入方式自动隐藏。Ollama 走 `/api/chat`。弹窗底部实时显示「实际请求地址」，点「测试连接」会返回实际请求地址与延迟；连不上时先确认本地服务已启动、端口一致。

**模型要求**：Agent 靠模型调用工作台工具来查数据，所以模型必须支持工具调用（function calling）。部分本地模型（例如 llama.cpp 里 `chat_format = Content-only` 的模型）能正常对话却会忽略 `tools` 字段，此时它会凭空编金额、编记录 —— 工作台会在设置页与对应回复上明确警示，并提示更换模型。建议用指令模型：Qwen2.5-7B-Instruct / Qwen3 / Llama-3.1-8B-Instruct 的 GGUF，或直接用 Ollama 拉 `qwen2.5:7b`（官方模板原生支持 tools）。点「测试连接」会顺带检测这项能力。也接受不原生支持工具、但能按提示输出 JSON 工具调用的模型。

**助理个性化与多套模型**：侧边栏左上角按钮可把侧边栏收成纯图标（状态记住，刷新不丢）。助理有名字和头像：在对话里说「你叫小爱同学」「你名字改成小爱同学」「名字设为阿秘」都能改名，也可在「设置 → AI 大脑」里改名、从 6 套头像配色中挑选或修改头像文字；名字会注入系统提示词，并显示在侧边栏与聊天气泡上。模型配置支持保存多套：点「配置模型」打开的是**全新空白模板**，保存后作为一份独立新配置加入列表；列表里点圆点切换、用编辑按钮修改对应配置、垃圾桶删除，对话框左下角的下拉同步可切。选中配置会自动跑一次测试连接，圆点按真实结果显示绿色（正常）/红色（失败）/灰色（检测中），未选中的配置整卡置灰。旧版只存单份配置时，首次启动会自动迁移成一份可切换配置。**编辑只更新这一份**（弹窗标题「编辑模型配置」、按钮「保存修改」），不会新增；「测试连接」只探测草稿、不保存也不新增；删除正在使用的配置会同步切到剩余配置或离线，删掉的配置切换后不会复活；用户主动删空后重启也不会被重新迁移出来。旧版遗留的重复配置会在首次读取时自动合并。

**头像、配置编辑与数据目录**：设置页「助理名称与头像」右侧是头像预览框，点击可上传自己的图片（自动裁成 128×128 并压缩后存入本机数据），点左侧色块可换回文字头像。模型配置卡片去掉了文字标签只留单选圈，删除按钮旁有「编辑」可直接修改该套接入参数（密钥以掩码展示，未改动时原值保留）。「外观与运行」里可自选数据目录：Electron 下用原生目录选择器，Web 下填绝对路径；保存时只**复制**现有数据到新目录、旧目录保留为备份，重启应用后生效，路径指针写在项目根 `workbench.path.json`（已忽略，不进版本库）。

**写入权限**：对话输入框模型下拉旁有两个选项——「写入需我确认」（默认，写操作先出变更预览）和「Agent 自动写入」（模型提案直接落库、不再弹确认，回复里标注「已自动写入」）。两种模式对模型驱动、模型不可用时降级、离线指令兜底三条路径一致生效。一句话说多笔（如「买菜 99，打车 20」）会拆成多条一次写入：自动模式直接落库，确认模式合并成一张多组预览卡一次确认。

**对话输入框**：可直接 `Ctrl+V` 粘贴图片（自动压缩到 1024px，最多 4 张，发送前可逐张移除）；支持视觉的模型会按 OpenAI `image_url` / Claude `image` / Ollama `images` 协议收到图片，不支持视觉的服务会自行报错，图片不落盘、不进历史。底部一行工具栏，左侧是当前大脑下拉（直接读取「设置 → 模型配置」里保存的配置与当前启用项，可一键切换本地 / 云端模型，或切回离线；「管理模型…」直达设置页）、工具数、以及**真实连接状态**（红点 +「连接失败」/ 绿点，与设置页共用同一份 30 秒状态缓存，不会各发一次请求），旁边是写入权限下拉。两个下拉都是**主题化自定义组件**（内联 SVG、跟随深浅主题、向上弹出、支持键盘操作），不再是 Windows 原生蓝色弹层。右侧是本轮**真实运行指标** `tok/s · tokens · 生成耗时`。指标来自各协议返回的 token 用量：Ollama / LM Studio / llama.cpp 用 `eval_count ÷ eval_duration` 算纯生成速率，OpenAI / Claude 用 `usage` 与请求耗时算平均速率；多轮工具调用会累加。只有接了模型且拿到真实用量才显示，离线模式整块隐藏，不显示任何估算或假数据。模型回复默认逐字流式输出（详见下节）。

**流式输出与文本选择**：对接 OpenAI 兼容端点（openai / LM Studio / llama.cpp）时，请求带 `stream: true`，`llm.js` 逐帧解析 SSE 的 `data: {...}`，把 `delta.content` 通过独立的 `chat-stream` 事件推到界面，只更新最后一条气泡的文本节点（不整页重绘、不冲掉输入草稿）；流结束后用完整 `reply` 覆盖一次，补齐引用 / 工具轨迹 / 预览卡。多轮工具调用里若某轮转为 `tool_calls`，分片 `arguments` 会拼齐再执行，并推 `reset` 把已显示的半句换成「正在查询工作台…」。Qwen3 / DeepSeek 等推理模型的 `delta.reasoning_content` 单独处理，只提示「正在思考…」，不混进回答正文。**不需要改模型启动参数**：llama.cpp 的 `/v1/chat/completions` 原生支持 `stream:true`；若服务端忽略该参数返回普通 JSON，或代理误标 `content-type`，会自动降级成一次性解析，不会报错。Claude（`content_block_delta`）与 Ollama（NDJSON）协议不同，暂保持一次性返回。聊天文字可选中复制由三层保证：`shell.css` 显式 `user-select:text` + `index.html` 内联 `!important` + `shell.js` 启动时运行时注入，避免旧窗口 / 旧 asar 样式缓存导致「源码改了但界面没变」。用户消息气泡底色与全局 `::selection` 高亮同为 `--accent-soft`、文字同为 `--text`，曾导致框选后完全看不出选中态（误以为「用户消息不能复制」），现给用户气泡内选区单独换 `--accent` / `--on-accent` 强对比配色，并同样写入三层兜底；每条消息渲染时还对正文 inline 强制 `user-select:text !important`。助手回复后的一键复制按钮已移除，所有消息统一靠框选 + Ctrl+C。

**双生皮肤与主题下拉**：设置页「外观与运行 → 主题」由按钮改为主题化下拉框，四项可选：`light` 纸墨浅色、`dark` 墨夜深色、`kawaii` 糖霜午睡、`wild` 雾林标本。后两套是叠加在基准设计系统上的完整风格皮肤，实现于 `renderer/theme-skins.css`：只重定义语义 token 与形状语言（圆角 / 描边 / 阴影 / 字距 / 背景纹理），DOM 与信息密度不变，因此所有模块、弹窗、表格与下拉框自动适配；下拉菜单自身也随皮肤变形（可爱主题圆角粉彩 + 圆形色标，雾林主题方角细金边 + 菱形色标），每个选项带主题色点。两套皮肤各有 8 个独立设计元素（可爱：奶油小兽、棉花糖云、四角星、糖珠、笑脸徽章、糖果斜纹、蝴蝶结、爱心；雾林：侧身鹿、鹿角、层叠山脊、月轮与雾、蕨叶、蹄印、羽毛、标本标签），分主视觉、辅助元素、背景纹理三层；装饰层 `pointer-events:none` 且 `aria-hidden`，漂浮动画在 `prefers-reduced-motion` 下关闭（雾林线稿静止）。**雾林标本 v2**：第一版的巨大兽瞳有正面凝视感，高饱和橙与硬投影也过于刺激，现按 Forestcore / 19 世纪自然史图鉴重做为侧身鹿与雾林山脊，配色降饱和、字重 900→800、去掉硬投影；所有插画均为本地内联 SVG，不依赖外网图片（应用离线运行、零 CDN）。正文对比度最低 4.81:1（kawaii）/ 5.91:1（wild），全部 ≥ WCAG AA 4.5:1。完整色彩规范、元素组合示意与排版建议见 `brand/theme-showcase.html`（浏览器直接打开）。主题值经 `settings.set('ui.theme')` → 配置服务白名单 → 宿主持久化，内核 `ui.command(setTheme)` 与顶栏一键循环共用 `WorkbenchShell.setTheme()`。「本地项目」是独立 iframe 页面，也通过 URL 主题参数 + `postMessage` 同步皮肤，项目卡片与日志控制台都会跟随变化。

**业务数据**在开发态默认位于项目的 `data/`，Windows 安装版默认使用宿主目录里的安装专用 `data/`。可用 `WORKBENCH_DATA_DIR` 指定业务数据目录。设置页和各模块仍提供 JSON 导出和恢复。

**宿主控制存储**在有 D 盘的 Windows 上默认使用 `D:\My-IP-Host-Control`，其他环境使用 `~/.local-bench/host-control/`。开发者模式、写入模式、审计链、写前快照、对话检查点和设置备份按模块数据目录隔离。首次启动会复制旧记录并保留原文件。可用 `WORKBENCH_CONTROL_DIR` 指定工作区外的其他目录。对话回撤保留当前授权，将选中的用户消息放回输入框，并移除该消息及后续对话。

**Windows 卸载**提供默认不勾选的「同时删除此安装版的存储」选项。勾选后只清理对应安装和当前 Windows 用户的专用目录。手动指定的外部数据目录、其他安装的存储和登记的项目目录保留。升级和静默卸载保留存储。

**工程任务**在 Agent 页面展开「工程任务」后创建。选择本地文件夹即可冻结一份文件快照，普通文件夹可直接使用。任务和候选修订保存在宿主控制目录，重启后继续追踪。通过「查看工作区」搜索、分段读取、预览差异，或在本机用当前配置的模型修改候选副本。差异会标出任务期间变动的原文件。候选文件编辑无需配置运行器。浏览器 Demo 的工程任务由本机宿主提供。

模型达到输出上限时，工作台丢弃该次工具调用，并在任务预算内用同一请求重试。每个工程修改回合最多重试两次，自动提高后的单次输出上限为 4096 token。达到上限仍被截断时，候选修改会显示为未完成，已写入的完整补丁仍可在差异预览中查看。

通过本机验收后，可在「查看工作区 → 应用到原工作区」预览当前修订的新增、修改和删除，再确认写入。工作台重新核对候选摘要、验收报告及受影响的原文件。原文件已变化时显示冲突，候选差异保留。应用可处理文本和二进制文件。成功记录绑定候选、验收和原工作区。以后可用同一任务继续修改，差异以最近应用的修订为起点。

批量应用会记录写入进度。某一步失败时，宿主按记录回退已开始的写入。应用进程中断后，重新打开该任务可选择「恢复中断的应用」。恢复前核对当前文件内容，遇到另一次编辑时会保留其内容并显示阻止恢复的路径。多文件按顺序写入，其他程序可能看到写入过程中的状态。

在 Windows 上，可以在候选工作区运行受限语法检查和项目测试。宿主将指定候选修订复制到临时只读目录，由 Windows AppContainer 内的 Node.js 执行。检查报告绑定候选修订和内容摘要。桌面版从宿主 PATH 查找 Node.js，也可通过 `WORKBENCH_LOCAL_NODE` 指定工作区以外的本机 `node.exe`。

「运行项目测试」使用 Node.js 22.10 及以上的 `node:test`。默认查找任务基线里的 `.test.js`、`.spec.js`、`*-test.js`、`test-*.js` 等命名的测试文件，也可填入基线测试的相对路径。宿主固定测试文件和测试目录里的夹具，保存每次测试的候选修订、测试集合摘要、退出码和诊断。「测试并自动修复」把测试失败交给当前模型，最多修复两次，每次用同一组测试重跑。网络受限、缺少依赖或没有完成测试汇总时，结果会说明原因。

项目测试与被测模块在同一个受限 Node.js Worker 中运行。另可在「查看工作区 → 进程外验收」粘贴用户定义的 JSON。每条用例用新的受限进程调用 JavaScript 导出函数，工作台主进程独立比对 JSON 输出。候选进程只收到入口和本条参数，预期值由宿主保管。报告绑定候选修订、内容哈希和验收定义摘要。

```json
{"entry":"calc.cjs","exportName":"sum","cases":[{"args":[2,3],"expected":5}]}
```

每次可运行 1 至 5 个用例，参数与期望值分别最多 3 KiB。通过表示候选对这些输入提供了匹配输出。

「查看工作区 → 候选启动验收」在一个新的 Windows 受限进程中启动候选的 Node.js 入口。同一进程按顺序处理 1 至 5 条请求，可以检验跨请求状态。工作台先等候选在标准输出发送 `{"type":"ready"}`，然后每次发送一行 `{"type":"request","id":"…","request":…}`。候选须逐条回复 `{"type":"response","id":"…","value":…}`，使用对应的请求 ID，并在标准输入结束后正常退出。诊断写到标准错误。期望值在工作台内比对，报告绑定候选修订和验收定义。该入口用于接入上述标准输入输出协议的 Node.js 程序，使用候选源码，无需安装依赖或开启网络。

```json
{"entry":"service.cjs","cases":[{"request":{"amount":5},"expected":{"total":5}},{"request":{"amount":2},"expected":{"total":7}}]}
```

「查看工作区 → HTTP 验收」需要 Node.js 22.6 或更新版本。入口导出 `(req, res)` 处理函数，可用 `exportName` 指定命名导出。真实 Node.js HTTP/1.1 解析器在 Windows 受限进程内通过内存流处理请求，不启动 TCP 监听。支持 1 至 5 条请求，按顺序调用同一处理函数，宿主比对状态码与最多 2 KiB 的 UTF-8 正文。可用 `body` 提供 JSON 请求正文。

选择「HTTP 验收并修复」可让当前模型读取失败结果、修改候选，并通过 `verify_candidate` 复跑宿主固定的 HTTP 用例。工作台记录每次已验收的修订。模型在修改后结束时，宿主会核验当前候选。只有指定用例实际通过，报告才标记通过。

```json
{"entry":"server.cjs","cases":[{"method":"GET","path":"/health","expected":{"status":200,"body":"ok"}}]}
```

Electron 桌面版的「查看工作区 → 浏览器页面验收」在独立 Chromium 会话中加载候选快照的 HTML 和同源静态资源。支持 `text`（去除首尾空白的 DOM 文本）、`value`、`click` 和 `fill`，后者用 `value` 指定输入文本。每次最多 10 步，至少包含一个 `text` 或 `value` 断言。页面脚本关闭，适用于静态内容和原生表单交互。两种报告都绑定候选修订和验收定义。

```json
{"entry":"index.html","steps":[{"action":"fill","selector":"#name","value":"示例"},{"action":"value","selector":"#name","expected":"示例"}]}
```

「查看工作区 → JSON 配置验收」读取候选快照中的 UTF-8 JSON。可按 JSON Pointer 检查字段类型和期望值。缺少 `checks` 时仅验证文件能否加载；类型可选 `object`、`array`、`string`、`boolean`、`number`、`integer` 和 `null`。

```json
{"files":[{"path":"settings.json","checks":[{"pointer":"/port","type":"integer","expected":4173}]}]}
```

「查看工作区 → 图片与图标验收」使用桌面版隔离 Chromium 会话解码 PNG、JPEG、WebP、GIF、ICO 与 AVIF，可选择校验宽高。ICO 的结果是 Chromium 选用的帧。纯解码通过时只证明所选候选文件可解码和尺寸符合要求。

```json
{"files":[{"path":"build/icon.ico"},{"path":"logo.png","width":128,"height":128}]}
```

「查看工作区 → 旧数据迁移演练」使用脱敏 JSON 样本。迁移入口沿用标准输入输出的就绪与请求协议。正常请求为 `{"operation":"migrate","data":…}`，答复值为 `{"status":"migrated","data":…}`。故障请求额外携带 `"failAfterWrite":true`，由候选适配器负责在写入后触发故障并恢复旧数据，答复值为 `{"status":"failed","data":…}`。这两个进程都须把最终数据写到环境变量 `MY_IP_SANDBOX_SCRATCH` 指向的目录内的 `migration-data.json`。宿主核对最终文件，再将确认过的恢复数据交给独立启动的指定旧版读取入口。旧入口收到 `{"operation":"load","data":…}` 并返回 `{"status":"loaded","data":…}`。报告绑定候选修订与验收定义的哈希，不保存样本正文。演练覆盖适配器报告和最终数据，使用临时样本。

```json
{"entry":"migrate.cjs","legacyEntry":"legacy.cjs","legacy":{"version":1},"expected":{"version":2}}
```

「查看工作区 → 文档验收」检查候选 Markdown 的链接、图片引用和 Markdown 标题锚点。相对链接以文档所在目录解析，`/` 开头的链接以候选根目录解析。路径大小写须与快照一致。检查仅解析 Markdown 链接语法，外部链接计数后跳过。`examples` 可省略。每项用 `line` 指定代码围栏的起始行，支持 `js`、`javascript`、`cjs`（CommonJS）和 `mjs`（ES 模块）。选中的围栏在 Windows AppContainer 中按独立脚本执行，相对导入以文档所在目录解析。示例应退出 `0`，可用 `stdout` 校验完整输出（统一换行符后比较）。报告绑定候选修订，记录诊断及示例结果。

```json
{"files":["docs/usage.md"],"examples":[{"path":"docs/usage.md","line":12,"stdout":"42\n"}]}
```

「查看工作区 → 候选构建」支持单项目 npm v2/v3 锁文件和有 SHA-512 摘要的官方注册表依赖，含 `npm:` 注册表别名。工作台使用所配置 Node.js 随附的 npm，按锁文件从本机缓存离线安装。`WORKBENCH_LOCAL_NPM_CACHE` 可指定工作区外的缓存目录。缓存缺失或损坏时会报告未验证。依赖安装脚本和 `pre`、`post` 构建钩子会跳过。选择「仅验证依赖安装」时，Windows 受限进程在空目录运行 `npm ci`，报告记录退出码、日志和候选修订。选择「离线安装并构建」时，安装后运行选定的 npm 脚本并记录产物摘要。构建产物内容随临时副本清理，安装包交付和启动验收另行接入。

现有可选隔离服务接口由宿主通过 `WORKBENCH_ENGINEERING_RUNNER_URL`（回环 HTTP/HTTPS）和 `WORKBENCH_ENGINEERING_RUNNER_TOKEN` 配置，支持 `GET /v1/status`、`GET /v1/jobs/:id`、幂等 `PUT /v1/jobs/:id` 和 `DELETE /v1/jobs/:id`。新任务的 `workspace` 含基线标识和文件的相对路径、SHA-256、Base64 内容。现有接口传输任务创建时的快照。

**空白起步**：示例数据默认关闭，网站导航 / 收支记账 / 生活琐事 / Agent 对话首次打开都是空的，由你自己录入真实数据；清空后重启也不会「复活」。想看效果可在「设置 → 数据」里打开「示例数据」开关或点「为所有模块加载」，之后用各模块的「清空示例」删掉。`data/workbench.json` 里你之前登记的本地项目始终保留，不受任何影响。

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

## 模块宇宙 · 一切皆可模块

> 设计对标 DeepSeek Harness 的 Cordis 内核与 arXiv:2608.25512「时空可组合性」：时间可组合 = 每个副作用带显式逆、按 LIFO 回收；空间可组合 = 依赖声明与反应式去激活；append-only trajectory = 可重放、可验真的审计链。**零新增技术栈**，仍是纯 Node / Electron。

**统一模块模型**（`core/modules/universe.js`）：`page / data / config / capability / code / composite / workspace` 七类共用一种记录与一套接口 —— `create / read / update / rename / delete(软删除) / restore / query / compose`。记录带 `owner`（用户隔离）、`workspaceId`、`deps`、`files`（关联工作区文件）、`schema / config / layout / capability` 与变更历史。删除被依赖模块时依赖方反应式停用；组合自动检测循环依赖。首次启动把**现有真实模块**登记为系统级数据模块，并声明页面 / 配置 / 能力 / 代码模块，不造假示例数据。

**Agent 全局感知**（`core/modules/agentops.js`）：`inspect_workspace` 一次给出作用域、权限等级、模块统计、依赖图规模、配置清单、最近变更与稳定点；`query_graph` 输出依赖边与从源码抽取的 `require/import` 引用边；`get_module` / `read_file` 可深入任意参数、配置与代码。共 26 个工具（7 个业务工具 + 18 个模块宇宙工具 + 1 个助理身份工具 `set_agent_identity`）。

**权限边界**（`workspace.js` + `permission.js`）：Agent 在【当前用户 + 当前工作区】内拥有对模块与代码的最高增删改查权限，但所有写都被拦在沙箱里：

| 硬边界 | 拒绝码 |
|---|---|
| 绝对路径 / 盘符 / UNC / `..` / URL 编码绕过 / NUL | `PATH_ESCAPE_DENIED` |
| 改写审计状态与快照目录 | `AUDIT_PROTECTED` |
| 跨用户 `owner` | `CROSS_USER_DENIED` |
| 跨工作区 `workspaceId` | `CROSS_WORKSPACE_DENIED` |
| 用户显式关闭的 `agentWrite` | `AGENT_WRITE_RESTRICTED` |

渲染进程不接触 fs；文件 IO 由 Node 宿主注入，并做 `path.resolve + realpath` 双重越界检查。用户在「模块管理」里关掉的写权限，Agent 绕不过。

**用户隔离**：`owner` 命名空间 + `workspaceId` 作用域；`universe.users / addUser / setUser` RPC 只走前端用户通道，Agent 不能靠切换用户绕过隔离。

**可追溯与回滚**（`audit.js`）：每次写都留下写前 `before` 作为显式逆；一次事务里的多文件写任一步失败即 LIFO 全部恢复；成功后追加一条 FNV 哈希链事件（actor / tool / reason / targets / 快照引用）。撤销本身也是新事件、绝不修改旧事件。`undo_change` 撤单条，`rollback_changes` 支持 `steps` / `toSeq` / `toStable`，`mark_stable` 打稳定点，`verify_audit` 同时校验哈希链与事件正文，篡改可检出。

**命令行恢复**可用 `node scripts/rollback.js list | verify | undo <id> | steps <N> | stable | to <seq>`。脚本无需启动工作台内核，会读取对应数据目录的宿主审计和快照，再恢复文件或业务数据。迁移前的安装仍可读取原目录的审计。

**自定义工作台流程**：对 Agent 说「加个周报页 / 需要一段说明 / 把这几个模块组合起来 / 改这段代码」→ 模型用 `create_module / update_module / compose_modules / write_file` 直接完成，不再有「状态写死」或固定模板的硬限制，回复里带 `changeId` 便于撤销。侧边栏「模块宇宙」提供目录、依赖图、审计时间线、导出/导入备份与一键回滚。

**模块标识与改名桥**：宇宙 id（`um_sys_navigation`）、业务模块 id（`navigation`）、侧边栏显示名称（`个人网站导航`）三种标识都能直接传给 `get_module / rename_module / update_module`，`resolveId()` 自动解析，`inspect_workspace` 的 `moduleAliases` 列出全部映射。**对内置/自定义业务模块改名或改说明**时，同一事务会写 `universe.json` 与 `module_overrides.json`，`registry.applyOverrides()` 更新运行时 metadata 并推 `change` 事件刷新侧边栏与模块管理页；撤销时两份文档一起恢复，重启后覆盖仍生效。老版本生成的 `universe.json` 在启动时由 `ensureRefIds()` 幂等补齐 `refId`，不丢业务数据。

> 打包成 exe 后 `resources/app.asar` 只读，`write_file` 会失败并自动回滚；代码改写能力面向开发态 `npm start` / `npm run serve`。

## 说明

- 项目数据在 `data/workbench.json`，模块数据在 `data/modules/`，均属于本机状态，不提交仓库；C 盘 `~/.local-bench/` 里若还留有旧副本，只是迁移时保留的备份，应用不会再读写它。
- 打包产物 `dist/` 体积较大，不纳入版本管理，请通过 Release 分发。
- 「本地项目」模块以 iframe 复用旧界面：桌面版已开启 `nodeIntegrationInSubFrames` 让 preload 注入子框架，并在 `api.js` 里加了「复用父页面 WB」兜底，因此读到的是 `data/workbench.json` 里你登记的真实项目，**不是演示数据**；只有双击 HTML 的离线 Demo 模式才会显示 `demo.js` 里的模拟项目（顶栏有「演示数据」徽标）。启动 / 停止项目是**无感刷新**：后端事件由外层主框架转发进 iframe，只就地更新卡片徽标、按钮、运行概览与日志，不重建页面、不闪烁、不重置滚动。**关闭应用时会连带关闭所有项目与终端**：`before-quit` 先阻止退出，等 `Workbench.shutdown()` 把运行中项目的整棵子进程树（Windows 用 `taskkill /T /F`）真正结束后才退出，并留有同步 `exit` 兜底；Web 服务按 Ctrl+C 停止时同样等待清理，不会留下后台 dev server 或孤立的终端窗口。
- Demo 模式下「本地项目」为只读预览（进程与日志用模拟数据），其余模块功能完整、数据可持久化。
- 部署 / 公网访问不在本桌面应用范畴；页面不预填任何真实隐私数据。

> ⚠️ 某些基于 Electron 的 IDE 集成终端会注入 `ELECTRON_RUN_AS_NODE=1`，导致 Electron 退化成纯 Node、不弹窗口。`start-desktop.bat` 已自动清除；命令行下可用 `env -u ELECTRON_RUN_AS_NODE npm start`（Git Bash）或 `Remove-Item Env:ELECTRON_RUN_AS_NODE; npm start`（PowerShell）。
