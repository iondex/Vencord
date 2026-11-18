# Local 分支验证记录

## 2026-11-18：提交前与重启前复审

- 审查基点为 `57d94f9e33e63b9c570503da5f62de737fc6e116`，范围为其后的未提交服务实现、测试和文档，包含新增文件。按用户补充要求，复审修正后提交本轮改动；根 `pnpm-lock.yaml` 原有修改排除在提交之外，生产配置、凭据、日志和数据库不纳入 Git。
- Standards 轴未发现实质规范违规或需要重构的代码气味。Spec 轴发现并修复两项 P2 显示问题：完成/过期解析误计为未完成，以及全局钉钉失败误标到已成功通知或尚未尝试的告警。各自新增回归先失败后通过；改用活动状态统计解析数量，并独立呈现单项通知结果与全局通道状态。复核另发现一项 P3 时间提示边界，已将单项失败时间改称“最早重试”，避免普通摘要限频使实际发送时间顺延时造成误导。未发现新增的安全重启阻断项。
- 生产只读预检：配置、凭据 JSON 均可通过当前 schema，数据库配置和文件缓存 digest 均有效且相符，59 条 route，模型 `deepseek-flash`；Bot、模型、钉钉凭据及 42 个 Webhook 存在，未输出秘密。API 与 Dashboard 端口不同，依赖已在本地，无新增数据库迁移和依赖。10:47:56 检查时仍为旧 PID 41686、`degraded`、18 条 `uncertain`，服务继续送达；本轮没有释放这些记录。
- 新建在线一致性备份 `signal-hub/var/backups/before-reviewed-restart-1794970236488.sqlite3`，`PRAGMA quick_check` 为 `ok`，文件 0600。备份快照包含 93,603 条消息及 18 条不确定投递，不代表备份之后停止接收。
- 隔离运行目录与独立端口完成两次真实进程启动、SIGTERM 正常退出和恢复。两次就绪为 346ms/341ms，退出为 28ms/8ms；是无在途外部请求的隔离测量，不承诺生产退出耗时。使用返回 503 的模拟 CF 验证缓存继续使用、旧未发送 Signal 正常过期、普通重试正文保留、租约安全恢复、`uncertain` 不释放、`no_matching_route` 不重放。
- 隔离钉钉端点实际接收一次合并通知；第二次启动确认已读取通知凭据、保留 SQLite 中的冷却，不重复通知。没有向真实 Discord、模型、CF 或钉钉端点发送验证请求；生产服务未停止或重启。
- 正式入口仍为仓库根目录 `pnpm hub`。由用户在原终端 Ctrl+C，等待退出后启动；无需 configure、依赖安装或 Discord inject。启动后通知每 10 秒检查、过期归档和健康告警每 30 秒刷新，既有未决投递继续对账；仍有未决结果时 `degraded` 是预期状态。
- 最终服务测试 **129/129**、`pnpm --dir signal-hub check`、`pnpm test:ts`、`pnpm build --dev`、`pnpm fmt:check`、全部变更 TypeScript/JavaScript 文件的定向 oxlint 和 `git diff --check` 通过。10:59:39 的生产只读复核仍为原进程，配置年龄 226 秒、累计确认送达 3,704 个任务、18 条 `uncertain`；没有出现因本轮复审触发的重启或状态释放。
- 根 lockfile 的 SHA-256 仍为 `79ffe60a1a390df61582a03e5496b139bd4f11734291e25e8c456107a6e1e6ca`，用户原有修改保持不变。

## 2026-11-18：Dashboard 失败记录与钉钉通知核查

- 10:35（Asia/Shanghai）只读生产检查：PID 41686 仍是此前运行进程，健康为 `degraded`；普通投递 16 条 `uncertain`，比前次核查增加 9 条；解析 38 条 `held`，旧进程仍产生旧版补采告警。此前修复代码尚未通过用户重启加载。累计确认送达 3,692 个任务，近一小时送达 52 个。
- 最近 20 条失败尝试对应 10 个任务，其中 3 个经后续尝试送达，1 个在没有再次发送的情况下经对账确认，6 个仍为 `uncertain`。有一个待对账任务此前已进行 7 次尝试；不能把历史失败列表等同于没有执行重试，也不能把结果不明当作确定失败直接重发。
- 钉钉配置为空，活动告警的发送时间和尝试次数均为 0；并非机器人拒绝或限频。将用户此前授权的机器人地址补入忽略的 `signal-hub/var/secrets.json`，保持 0600 权限，其余凭据不变。只调用一次现有合并告警流程，HTTP 200、应用 `errcode: 0`，4 项活动告警的通知时间已持久化。没有发送额外测试通知或历史 Discord 消息；持续通知需要用户重启，使常驻进程读取新凭据。
- 新增 3 项回归并先复现失败：历史失败未关联当前状态、结果不明记录没有后续尝试信息、通知配置与失败重试状态未暴露。修复后 Dashboard 针对性测试 5/5 通过；状态页只传布尔开关和通知调度数据，不传机器人地址。
- Dashboard 的“需关注”明确为待完成的子集；失败历史显示当前结果、累计/后续尝试次数，通知显示实际未启用、等待发送或发送失败。服务测试 **127/127**、服务和插件类型检查、`pnpm build --dev`、本轮文件定向 oxlint、Dashboard JavaScript 语法检查、`git diff --check` 通过。本轮不停止或重启服务，不提交或推送，保留用户原有 lockfile 修改。
- 10:41 再核查仍为同一旧进程、`degraded` 和 16 条 `uncertain`；累计送达增加至 3,694。已发送通知时间保留，通知失败计数为 0。没有因核查改变待对账任务状态。

## 2026-11-17：degraded 原因修复

- 完整诊断、生产修复审计、7 条不确定投递和剩余决策见 [degraded 记录](signal-hub-degraded-2026-11-17.md)。先以真实状态接口复现健康断言失败，再修复过期任务和默认补采告警；另通过附件消息回归先复现 `held` 误判，再修复为正常结束解析。
- 先在线备份并只读验证完整性，再在生产事务内归档 69 条过期解析、结束 1 条无文本解析。原始归档、任务总数、7 条普通 `uncertain` 均保持；未发送生产消息，未修改普通投递状态，未停止或重启服务。
- 独立补采未启用作为能力信息；显式启用但缺账号或 Bot 凭据继续报告配置错误，真实来源读取失败也不会被清除。未启用陈旧日志库或无权限的 Bot 历史采集。
- 新增回归覆盖旧任务归档、保留新鲜安全阻断、不释放在途/不确定发送、不重放过期 Signal、补采配置状态和空文本附件。服务测试 **124/124**、`pnpm --dir signal-hub check`、`pnpm test:ts`、`pnpm build --dev`、本轮变更 TypeScript 文件定向 oxlint 和 `git diff --check` 通过。
- 01:45:52 复核：监控 API 返回 HTTP 200，累计送达 986 个任务，近一小时送达 123 个；7 条 `uncertain` 保留。健康仍为 `degraded`，活动告警为 `delivery_uncertain`、`delivery_attention` 和旧进程的 `history_coverage_degraded`。旧进程又产生 1 条 `current_route_policy_veto` 暂缓解析，需重启加载修复；没有把代码已修复表述为生产已健康。
- 根 `pnpm-lock.yaml` 的用户修改保留，SHA-256 仍为 `79ffe60a1a390df61582a03e5496b139bd4f11734291e25e8c456107a6e1e6ca`；本轮不提交或推送。持续修复逻辑由用户正常重启服务后生效。

## 2026-11-17：两轮改动的重启前复审

- 范围为当前 HEAD 与工作区中的上线后日志/投递整理、Signal 格式/发送者两轮改动，包含新增源码及测试。根 `pnpm-lock.yaml` 原有修改排除在审查变更和修复范围外。
- 规范/结构轴发现两处对账边界：满 100 条历史不能证明候选唯一，旧任务后续更新时间不能作为连续发送窗口。需求轴发现四处问题：历史覆盖问题与前项重叠，另有预检时间误入发送窗口、未读取缓存消息顶层昵称、Webhook 用户名优先级不正确。五个独立问题均先通过失败回归复现，再修复；没有新增数据库迁移或依赖。
- 对账现在要求完整覆盖发送窗口，按各次实际发送尝试判断同文重叠；实际 POST 前持久化准确发送起点。兼容旧首次发送记录的意图时间，对无法证明起点的旧重试仍保持 `uncertain`，不盲目补发。发送者兼容缓存 `nick`，两种 Webhook ID 字段均优先使用实际用户名。
- 最终服务测试 115/115、`pnpm --dir signal-hub check`、`pnpm test:ts`、`pnpm build --dev`、全部变更 TypeScript 文件的定向 oxlint 和 `git diff --check` 通过。未将历史上有既有错误的完整根 lint 记为通过。
- 隔离临时运行目录、独立 API/状态页端口和返回 503 的模拟 CF 服务，连续启动、SIGTERM 正常退出、再次启动均通过。两次就绪耗时分别 411ms/323ms，退出耗时 8ms/7ms；这是无在途请求的隔离测量，不作为生产重启耗时承诺。验证缓存配置继续可用、待发送正文和凭据不变、过期发送中租约保留为 `uncertain`、未发送租约恢复为 `pending`、`no_matching_route` 不被回溯补发，没有外部投递。
- 生产只读检查：原进程 PID 7207 仍监听 49321/9900，API 健康端点和状态页均为 HTTP 200。现有 JSON 配置/凭据可由新代码验证，缓存 59 条 routes、模型 `deepseek-flash`、测试模式和暂停均关闭；普通已送达 848、Signal 已送达 21、普通 `uncertain` 7。本轮没有修改生产数据库、停止服务或发送生产测试消息。
- 正式 `pnpm hub` 入口不依赖已删除的临时重启脚本；现有数据库和配置可直接使用，无需 configure、插件 inject 或凭据重建。由用户在原服务终端 Ctrl+C，等待正常退出后执行 `pnpm hub`。不新增规则更新后的历史补发，已有排队正文不改写；7 条不确定投递仅在能确认已送达时对账标记成功，不能保证全部自动恢复。
- 根 lockfile 的 SHA-256 仍为 `79ffe60a1a390df61582a03e5496b139bd4f11734291e25e8c456107a6e1e6ca`；未提交或推送本轮改动。

## 2026-11-17：Signal 格式与发送者恢复

- 对照参考 clone 中旧 `apps/signal-worker/src/rendering.ts` 及新分支 `apps/forwarder/src/signal-parser.ts`。采用独立本地渲染函数，恢复当前消息的发送者，保持不展示来源频道；模型输入与展示使用同一姓名选择逻辑，不从回复或路由名称猜测。
- 集成回归先在旧实现上复现：缺少发送者、使用原始 ISO 时间、未展示仓位和风险、原文混入 `[MAIN]` / 回复上下文。修复后同一测试通过。
- 补齐昵称、两种 display name、Webhook 用户名、缺失姓名回退、Markdown/换行/提及清理、来源链接移除、美东冬夏令时、主股票与独立合约代码、可选仓位和风险、空原文及 Unicode 长消息截断测试。
- 只读抽查最近 8 条生产解析任务的发送者字段，确认原始归档仍保留真实姓名；未读取业务正文用于输出，未修改数据库、已排队正文或历史发送状态，未停止或重启服务，未发送生产测试消息。
- 最终验证：服务测试 109/109、`pnpm --dir signal-hub check`、`pnpm build --dev`、本轮变更 TypeScript 文件的定向 oxlint 和 `git diff --check` 全部通过；根 `pnpm-lock.yaml` 与上一轮保留的用户修改一致。

## 2026-11-16：上线后日志与不确定投递整理

- 清理本次专用重启脚本、配置暂存和配置切换备份，正式配置、凭据、数据库及早先测试备份保留。后续使用 `pnpm hub`；本轮没有替用户停止或重启生产服务。
- 不实现规则更新后的历史补发；回归测试确认 `no_matching_route` 消息在新增规则后仍保留原状态、不生成发送任务。
- LLM 生命周期接入现有 Winston 日志，区分真实模型请求、确定性规则、缓存结果、白名单过滤、无信号和跳过原因。失败只记录分类原因、HTTP 状态和持久化重试信息，不记录原文、prompt、key 或供应商异常原文。
- 发送异常保留具体安全分类原因和 HTTP 状态，失败日志补齐路由名称；`send_outcome_unknown` 仍保持保守状态。保留已有 Bot nonce 对账，新增 Webhook 完整正文及富文本的唯一匹配确认；空正文、错误身份/目标/时间、编辑消息、多个候选、重复 ID 或重叠同文任务不能误确认。
- 短暂回流安全等待只写 debug JSONL，每条最多每秒复核一次；没有移除防回流校验或持续等待的健康告警。模型错误码细化后，持续解析失败也不会被健康扫描错误地标记恢复。
- 只读 Discord Bot 连通性检查连续 6 次 HTTP 200，未复现旧发送中断。旧尝试没有底层异常，不能推断其确切网络原因。本轮未向生产频道发送测试消息，未修改生产投递状态。
- 最终验证：`pnpm --dir signal-hub test` 103/103、`pnpm --dir signal-hub check`、`pnpm build --dev`、全部变更 TypeScript 文件的定向 oxlint 和 `git diff --check` 通过。2026-11-16 23:43:07（Asia/Shanghai）生产 `/healthz` 返回 HTTP 200；临时文件已删除，正式运行文件仍存在，根 `pnpm-lock.yaml` 的 SHA-256 与原有修改完全一致。

## 2026-11-16：Forwarder 复审问题 1/3/5

对应范围和后续规划见 [复审记录](signal-hub-forwarder-review-2026-11-16.md)，生产实际收发另见 [生产核对记录](signal-hub-production-2026-11-16.md)。下方更早记录属于历史批次，不代表当前生产状态。

- 故障注入先观察到旧行为失败，再修复：首次落盘失败、无恢复状态、无隔离重交和 Remote 默认协议错配；另外复现同名隔离覆盖，修复后原始证据保留。
- `pnpm exec tsx src/plugins/forwarder.desktop/logic.test.ts`、`pnpm exec tsx src/plugins/forwarder.desktop/native.test.ts` 通过。
- `pnpm exec tsx --test src/plugins/forwarder.desktop/localTransport.test.ts src/plugins/forwarder.desktop/localRetention.test.ts src/plugins/forwarder.desktop/localRecovery.test.ts`：12 项结果通过，包括 8 个恢复场景、3 个清理场景和 1 个整文件 transport/legacy/lifecycle 断言集合，不把它们全部表述为独立端到端场景。
- `pnpm --dir signal-hub check`、`pnpm --dir signal-hub test`：86 项服务测试通过。生产服务未重启，测试使用临时数据库和 mock，不发送生产消息。
- `pnpm test:ts`、`pnpm build --dev`、`pnpm fmt:check`、`git diff --check` 通过。新增 `localRecovery.test.ts` 的正式定向 lint 通过。
- 完整 `pnpm lint` 仍失败：363 项既有 `path-alias/no-relative` 和 1 项既有 installer 文件头错误。修改文件的定向 lint 仅报告 5 项原有相对导入；其余规则没有新诊断。没有把带忽略参数但仍失败的命令记为通过，也没有为清理既有诊断扩大修改范围。
- 重新 `git fetch origin` 后，`HEAD...origin/main` 为本地领先 45、上游待合并 0；上游最新提交为 `d07030c0`。本轮无需合并上游。
- 本轮不更改 Channel-logger、Transcribe 或其注册，不清空数据库，不释放 uncertain，不执行 inject。修改 Native 后需由用户完整退出再打开 Discord。
- 根 `pnpm-lock.yaml` 保留用户原有修改，SHA-256 为 `79ffe60a1a390df61582a03e5496b139bd4f11734291e25e8c456107a6e1e6ca`，不纳入提交。
- 修复、运维文档及完整迁移规划已以 `c0e9257c` 提交并推送 `iondex/local`。首次 SSH 推送遇到连接关闭，重试成功，没有修改远端或传输配置。
- 推送后对生产监控、只读数据库、采集机队列及有限 Discord 历史执行核对，脱敏记录见生产报告和同名 JSON；没有生产写入、通知发送或重发。最后快照为 21:34:26（Asia/Shanghai）。
- 最终复核新增“同名隔离不能阻塞后续消息”的失败回归，再修复为保留两份冲突证据并禁止重交；恢复套件、类型和开发构建重新验证，作为后续小提交，不改写已推送历史。
- 冲突隔离补丁提交为 `57d1a989`。最终 12 项队列结果、`pnpm test:ts`、`pnpm build --dev`、`pnpm fmt:check` 通过；`localTransport.ts` 和新增恢复测试正式定向 lint 均通过。生产分析文档和 JSON 一并做格式、字段和凭据泄漏检查，随后随记录提交推送。
- 21:44:23 追加启用路由与目标身份凭据的只读覆盖检查，发现 Cblast-1k 缺少必需 Webhook；记录在生产报告及 JSON 的 `identityCoverage`。没有为它创建任务、修改 profile、替换身份或发送测试消息。

日期：2026-11-16，Asia/Shanghai。

## 可选入口鉴权（2026-11-16）

- `pairingToken` / `adminToken` 保留且默认 `""`，对应接口在空值时无需 token；非空值仍须至少 24 字符，两个非空令牌不能相同，重复初始化保留已有设置。
- 本机 `signal-hub/var/secrets.json` 中两个已生成的令牌按用户要求清空，其他设置保持不变；插件 `localPairingToken` 默认留空，不发送空 Authorization 头。
- `pnpm test:signal-hub` 全部通过，服务端为 54/54；新增四种采集/管理鉴权组合，覆盖缺失、错误、正确和旧请求令牌，以及浏览器 Origin 限制。真实 CLI 启动、采集、离线缓存重启和备份均以空令牌验证。
- 插件回归验证空 token 时正常持久化、重试和 durable ACK，切回非空 token 后携带正确头；Remote 兼容与现有 native/logger 回归通过。
- `pnpm test:ts`、`pnpm build --dev`、`pnpm fmt:check`、`pnpm generatePluginJson`、shell 语法和 `git diff --check` 通过；改动文件的定向风格检查通过，完整 lint 的既有问题见下文。

## JSON 初始化与插件设置（2026-11-15，令牌默认值已由上节更新）

- 分支实际名称为 `local`；`iondex/local` 表示远端 `iondex` 的 `local` 跟踪引用。
- 初始化只生成 `settings.json` 和 `secrets.json`，配对和管理令牌各使用 32 字节随机值；新目录间凭据不同，文件权限为 0600，重复 configure 保留已有 JSON 和凭据。
- 连接信息直接在 forwarder 插件设置页填写，不再生成 `plugin-connection.json`，已有旧文件不被删除；原有环境覆盖继续兼容，日常使用 JSON 配置。
- 更新后的 `pnpm test:signal-hub` 全部通过，包括 50 个服务端测试及 forwarder/native/local transport 和 logger 回归；启动测试直接修改 JSON，并验证 configure 不启动进程、不泄露令牌，服务启动、运维命令和退出正常。
- `pnpm test:ts`、`pnpm build --dev`、`pnpm fmt:check`、`pnpm generatePluginJson`、shell 语法检查和 `git diff --check` 通过。本轮修改文件通过排除既有相对导入及文件头问题的定向风格检查；完整 lint 的既有问题记录保留。
- 已在本机 `signal-hub/var` 执行首次 configure，确认仅生成两份 JSON，凭据没有输出或加入 Git；尚未启动生产采集与转发进程。

## Git 与范围

- 已从 `signal-hub` 创建并切到临时分支 `local`。
- 开发开始、复审后及分批发布前 fetch 所有 remote；`origin/main` 为 `d07030c0`，已被开发基线 `a276f10a` 包含，本轮无新的上游提交需要合并。
- 按用户授权分批提交并推送到 `iondex/local`：`c6354623` 为构建范围及插件更名，`cc7bcb2d` 为本地服务，`a9a3117a` 为插件 Local 模式与持久化交接。文档单独提交。没有创建 issue 或 PR，没有推送上游 `origin`。
- 界面显示 `Local` / `Remote`，持久化配置值为 `local` / `remote`，分支名为 `local`。
- 工作区另有转录开发改动；相关脚本、私有插件及共享配置中的对应改动不纳入本次提交。
- 用户已有根 `pnpm-lock.yaml` 改动保持原样，SHA-256：`79ffe60a1a390df61582a03e5496b139bd4f11734291e25e8c456107a6e1e6ca`。
- Signal-hub 有独立 workspace、依赖和 lockfile，未向根依赖加入 SQLite/模型 SDK。

## 已通过

- `pnpm test:signal-hub`：forwarder 逻辑/原生发送/本地队列、channel-logger 逻辑与 CLI/存储/HTTP 回归通过；本轮复审与追加需求后独立服务扩展至 41 个测试，全部通过。
- `pnpm test:ts`、`pnpm --dir signal-hub check`。
- `pnpm build --dev`、`pnpm buildStandalone --dev`、`pnpm buildWebStandalone --dev`。
- `pnpm buildReporterDesktop --dev`、`pnpm buildReporter --dev`；验证后恢复普通 dev 构建产物。
- `pnpm generatePluginJson`：仅两个可选插件，名称为 `forwarder`、`channel-logger`，均 `enabledByDefault: true`，另保留必需 core。
- renderer sourcemap 包含两插件与 `_api` / `_core`，以及上游主题设置页静态引用的 `clientTheme` 代码；`clientTheme` 没有注册到插件清单，profile 控制的是注册范围，并未删除上游文件或拆解其 UI 依赖。
- 文档中的初始化命令，以及新增 `signal-hub/scripts/start.sh configure` / 默认启动均在隔离临时运行目录实际执行成功；覆盖内网地址、重复配置保留 token、从其他目录执行和 SIGTERM 正常退出。
- `pnpm fmt:check`、`git diff --check`。

测试覆盖原始事务归档、观察/业务身份去重、未确认磁盘队列、错误 ACK、同账号多机器身份、防发送前响应回流、响应丢失、跨进程/备份恢复、空排除名单、路由闭环、配置分页与刷新失败、未知/nullable 消息、长 Unicode 分段、解析结果复用、HTTP 认证/隔离诊断、DingTalk HTTP 200 业务错误以及缓存离线启动。

CF remote 契约测试使用固定真实 schema：四类 nullable 输入在旧形态下被拒绝，经过当前 serializer 规范化后全部通过。复审比较固定的旧 `signal-hub` 与新 `forwarder` schema，确认除了 import 路径外相同；新增 server/guild 别名、引用回复及富消息字段测试，没有调用真实投递目标。

本轮新增回归覆盖：固定快照投递及当前安全否决、Signal 路由替换与引用上下文、期权 underlyingTicker 白名单及主/指数双目标、每次尝试记录、首次尝试后五次指数退避重试、耗尽后到期补发、对账游标轮转、route 策略拦截/冲突记录、认证后的投递查询、旧任务审计迁移和重启后补发计数。Native 新增关闭覆盖异步 configure、身份文件写入中断及有效身份保留测试。

追加覆盖：钉钉分级合并、严重故障越过普通冷却、持续故障提醒、持久化限频、只恢复已通知事件、通知请求中的恢复与级别升级、watchdog 损坏心跳与跨重启去重/持续提醒、已到期投递积压、部分目标恢复不误解除故障、按原消息定位和隔离状态查询。所有通知均使用 mock，未触达用户真实 webhook。

## 分批发布后的回归

- 从 Git 暂存区导出隔离源码，复用已安装依赖进行验证，避免工作区另一个转录任务的改动进入本次验证范围。
- `pnpm test:signal-hub` 通过，包括服务端 41 个测试及插件、native、logger 回归。新增回归加载真实 forwarder 插件，替换 Discord/IPC 依赖，覆盖 Remote → Local 和 Local → Remote 在重启前保持原模式、Local 等待 native 初始化、Local 不受通知规则限制、保留自己/排除 server 过滤及停止后忽略回调。
- `pnpm test:ts`、`pnpm build --dev`、`pnpm buildStandalone --dev`、`pnpm buildWebStandalone --dev`、`pnpm fmt:check` 通过；本次修改的 TypeScript 文件在排除既有相对导入/文件头规则的临时检查配置下通过其余风格检查。
- `pnpm generatePluginJson` 输出恰好 2 个可选插件：`forwarder`、`channel-logger`，均默认启用；另保留 5 个上游必需插件。
- 完整 `pnpm lint` 仍报告 361 个相对导入错误及 1 个既有 installer 文件头错误，没有将其记为通过。未执行真实消息投递或生产切换。

## 线上只读核对

第二轮复审没有追加线上读取。以下为此前执行的只读核对记录。

使用当前 `createConfigSync` 对 `https://forwarder.yufeng.run` 执行两次完整读取，校验成功并得到 51 条 routes、45 条 enabled、Signal 开启、42 个目标 profiles。读取覆盖所有 routes 分页、Signal 配置和目标 profiles，没有写 CF 配置、读取业务 secret、调用生产 `/forward` 或发送 Discord/模型/钉钉测试消息。

## 尚未通过或尚未执行

完整 `pnpm lint` 未通过：仍为广泛存在的 `path-alias/no-relative` 和未改动的 `scripts/runInstaller.test.mjs` 原有文件头错误。没有为消除此问题而重写上游文件或用户 lockfile。使用临时检查配置排除上述两个规则后，本次改动文件的其余风格检查已通过；项目正式 lint 仍应记为未通过。

没有实际接管生产消息、验证真实 Bot 发送权限或请求模型。生产切换需要服务端凭据、指定测试目标和实际客户端采集；Local 模式必须显式配置连接信息，不能仅凭离线测试视作已上线。

语音仅完成静态代码定位与实验设计，未进行真实客户端 join/watch、远端音轨录制或实时转录；外部语音文档抓取未取得可验证正文，未引用未经核实的发布日期/协议强制切换日期。

ACK 自动保留清理、完整二进制媒体归档、目标外观重建和人工安全状态释放工具尚未落地。过渡期兼容范围是插件 remote 向旧 CF Worker 发送；Local 不需要实现旧 Worker 消息入口。真实生产发送验收仍未执行。当前实现边界及运行方法以 `docs/signal-hub-operations.md` 为准。

## 第二轮复审与结构整理

- 审查固定范围为 `a276f10a...c1c7b5fa`；规范/结构轴 3 项 P2，需求轴 1 项 P1 与 2 项 P2，均已修复，细节见 `signal-hub-review.md`。
- `pnpm test:signal-hub` 通过：服务端扩展到 50 个测试，另有 forwarder/native/本地队列与 channel-logger 回归。覆盖接收入库即绑定配置、新路由冲突否决、切换发送身份后的 nonce 对账、到期补发公平性、旧库迁移、发送中断告警及 watchdog 状态写失败后的通知/限频。
- `pnpm test:ts`、`pnpm --dir signal-hub check`、`pnpm build --dev`、`pnpm fmt:check` 通过。改动 TypeScript 在临时配置下通过其余风格规则；正式 lint 的既有失败单独记录，未视作通过。
- 启动脚本的 configure/serve/status/backup/watchdog 在临时目录实测；非法配置在建库前失败，损坏配置不阻塞已有数据库的状态和备份，watchdog 可独立启动退出。测试使用 mock CF/Discord/钉钉，无真实投递。
- 上游重新 fetch 后没有待合并的 `origin/main` 提交。根 lockfile 的 SHA-256 保持上述原值。
- 复审期间并行转录任务提交 `56cdcb31`，本轮保留该提交及其插件注册。当前构建清单因此另含 `transcribe`；此前“仅两个可选插件”的验证适用于 `c1c7b5fa` 及更早的文字链路基线。
- 本轮可靠性修复提交为 `9a14bb73`，已推送 `iondex/local`；该批独立导出源码执行 `pnpm test:signal-hub`，48 个服务测试及插件/logger 回归通过。运行配置整理、另 2 个配置回归测试及启动文档作为下一批提交。
