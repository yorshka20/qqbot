# @qqbot/cluster-ui

Agent cluster 的控制台：daemon 把它当静态文件挂在 `/`，一个人在局域网里监工一群常驻 coding agent。

它是**收件箱 + 对话**，不是管理后台。主对象是 task：一个 task 就是一条对话，planner 派生的子运行挂在它下面。打开先回答"现在有没有需要我的"（收件箱），
再回答"大家在干什么"（侧栏的对话列表；一条对话的对话 / 拓扑 / 结果三个 tab），最后才是派活和控制。常见用法：手机上看一眼有没有卡住的、回答一个问题；
第二块屏幕盯一条对话的日志；想到一件事，一句话派出去。

界面上没有 job 这个概念，也没有 ticket 页：ticket 是新任务的一个来源，以及结果区的一个链接。

## 怎么跑

daemon 读与 bot 相同的配置树，多一个 `clusterDaemon` 块（`stateDir`、`http`、`auth.token`）。

```bash
bun run packages/agent-cluster/src/daemon/main.ts                  # daemon，默认端口 3200
bun run --filter @qqbot/cluster-ui dev                             # vite，/api 和 /health 代理到 daemon
VITE_DEV_PROXY_TARGET=http://127.0.0.1:3210 bun run --filter @qqbot/cluster-ui dev
bun run build:cluster-ui                                           # 构建并装进 <clusterDaemon.stateDir>/ui，daemon 不用重启
bun test packages/cluster-ui
```

生产环境不跑 dev server：`bun run deploy` 构建并安装它，`bun run deploy --app cluster-ui` 只更新它。

第一次打开要输入 `clusterDaemon.auth.token`，存在这台设备的 `localStorage`，401 时退回输入框。

## 代码在哪

| 目录 | 内容 |
|---|---|
| `src/app/` | 外壳（侧栏 + 主区，手机上侧栏是抽屉）、快捷键、主题、钉住；`ClusterData.tsx` 是唯一的数据源；`TaskListPanel.tsx` 是对话列表，桌面在侧栏里，手机上就是首页 |
| `src/task/` | 一条对话：对话卡片流（`cards/`）、输入框、详情面板、日志、结果 tab。手机上任务头部默认收成一行（状态 + 标题），点开才显示时间、ticket、交付和操作按钮；对话里的长行（代码块、路径、URL）一律换行，不横向滚动 |
| `src/topology/` | 拓扑 tab：任务树（`TopologyTab`，节点两行：标题 / 模型 / 用时 / 已合入 / 续用次数，下一行是最近汇报或 diff 摘要；虚线「依赖」边来自 `dependsOn`），布局由 `lib/taskGraph.ts` 交给 dagre；点子运行或根节点进入这条运行的执行流程图（`RunFlow`：每次运行一个分组，其中按阶段分组、步骤自上而下，右侧是改动文件列），布局是纯函数 `lib/runFlow.ts`，点步骤在侧栏看原始记录 |
| `src/inbox/` | 收件箱：提问、失败或受阻、待查看，以及已处理归档 |
| `src/composer/` | 新任务 composer、ticket 抽屉、`submitRun` |
| `src/settings/` | 设置的六个分组：workers、templates、projects、concurrency、daemon、console |
| `src/components/` | 业务组件；`components/ui/` 是 shadcn 生成的基础组件 |
| `src/lib/` | 纯逻辑，都有单测：`routes`（路由契约）、`taskList`（对话列表分组与钉住）、`taskGraph`（拓扑图）、`home`、`stage`（状态映射）、`inbox`、`runs`（运行聚合、`resolveTemplate`、planner ticket 草稿）、`templates`（模板按角色分组、backend tag）、`planning`（规划模式与规划状态）、`conversation` / `transcript`（对话视图）、`runTrace`（把对话折成阶段 / 步骤 / 文件）、`runFlow`（执行流程图布局）、`logs`、`usage` / `model`、`window`、`timeline`、`resume`、`workers`、`daemon`、`slots`、`taskCache`（task 对话的游标与合并）、`taskStore`（它的 IndexedDB 存储） |
| `src/api.ts` `src/stream/` `src/auth/` | HTTP、SSE（fetch + ReadableStream，因为 `EventSource` 带不了 Authorization）、token |

全页一条 SSE，事件触发 `ClusterData` 刷新；轮询只在流断开时兜底，切回隐藏的页签时补一次。

每个 task 的对话（事件和 worker stdout）由 `lib/taskStore.ts` 持有：内存里一份给视图，IndexedDB 里一份跨页面加载（最多 200 个 task、256 MiB，按最近打开淘汰）。
事件按 seq、stdout 按字节偏移各带一个游标，打开或刷新时只读游标之后的部分；`task_output` 只带文件大小，正在显示的 task 才去读新增的字节。
task 的完整记录（`/tasks/:id`）只在打开它时读，和对话一起存进 store；列表（`ClusterData`）里只有摘要（`ClusterTaskSummary`），
task 页的正文要等完整记录到了才显示。完整记录不跟着每次刷新重读，只在这个 task 或它的 child 的列表行变了时重读
（`recordKey`，不算 `usage`：运行中每一轮都在变，页面从列表行取它）。列表本身每次刷新都读，没变的由 daemon 回 304。对话和日志视图解析 stdout 的最后 256 KB，执行流程图要整份（最近 8 MiB），缺的开头一次补齐。daemon 下发的是压缩过的行，文字比字节范围短，所以 stdout 按读回来的块（`pieces`，各带文件里的字节偏移）存，内存和 IndexedDB 一一对应，超出上限时只整块丢开头。没有 IndexedDB 时（测试、隐私模式）只在内存里。

路由（`react-router`，浏览器 history，daemon 对未知路径回退到 `index.html`）：

| 路径 | 页面 |
|---|---|
| `/` | 首页（手机上是对话列表） |
| `/inbox` | 收件箱 |
| `/t/:taskId` | 一条对话（根运行） |
| `/t/:taskId/w/:workerId` | 对话下的一条子运行；`:workerId` 是子运行的 task id，不是 worker id |
| `/settings/:group` | 设置分组 |

查询参数：`tab`（`chat` / `topology` / `result`）、`new`（打开 composer）、`ticket` 和 `file`（打开 ticket 抽屉）、`view`（`run`：拓扑 tab 显示这条运行自己的执行流程图，子运行页面默认如此）、`log`（全屏日志）、`created`（composer 为 planner 新建的 ticket id，对话头部显示）。

快捷键：`j` `k` 上下、`Enter` 打开、`n` 新任务、`a` 聚焦回答框、`/` 搜索、`Esc` 返回上一级（浮层打开时只关浮层）。
钉住的对话记在这台设备的 `localStorage`，显示在对话列表顶部。

对话列表：已钉住在最上面，其余每个 project 一组（按名字排序，可折叠），组内先是活跃的、再是 7 天内结束的，更早的收在组内折叠的「更早」里；
搜索时所有分组展开。daemon 那边按页给出 job 历史，「加载更早」再取一页。

对话头部的动作：**重试**在同一个 task 上再跑（续跑它自己的 session；从没拿到 session 的根任务原地重新派发），不复制；
**Fork** 从这条运行此刻的 session 复制出一条新对话（新 job，同一个工作区槽，复用 prompt cache），可附一句指示；
**删除**只对根任务，连同子运行、提问和日志一起删，job 里还有运行没结束时不可用。按钮不可用时 tooltip 写着 daemon 给的原因。
新任务的模板下拉按 planner / executor 分组，每项带 backend tag（`claude-cli` 显示为 `claude`）和模型名。

## 设计 token

全部在 `src/index.css`：`:root` 是深色，`:root[data-theme="light"]` 是浅色，`@theme inline` 把它们映射给 Tailwind。
`@theme` 里清空了 Tailwind 的默认色板，所以 `bg-red-500` 不生成任何样式：颜色只用 `bg-surface`、`text-ink`、`text-failed` 这类 token，
以及 shadcn 的语义名（`bg-background`、`text-muted-foreground`……，它们指向同一批变量，深浅主题只翻一处）。字号和圆角沿用 Tailwind 的名字，值在 `@theme` 里重定义。

字体是 IBM Plex Sans / Plex Mono 的 latin 子集，打进产物，离线可用。Plex 没有中文字形，中文走系统字体。

字号 scale（`text-*`），逐档用处：

| token | 值 | 用处 |
|---|---|---|
| `text-24` | 24px | 运行详情标题（唯一） |
| `text-18` | 18px | List 与页面标题、收件箱「等了 N 分钟」 |
| `text-16` | 16px | 列表行标题、拓扑运行节点标题、时间线终态标签 |
| `text-15` | 15px | 正文散文（`body` 的基准） |
| `text-14` | 14px | 次要信息：元信息行、按钮、表单 label |
| `text-13` | 13px | 三级信息与等宽：时间戳、pid、sessionId、日志正文 |
| `text-12` | 12px | 状态胶囊文字、时间尺注记 |

终端（日志面板）在浅色模式下仍然是深底：`bg-log-bg` / `text-log-ink`。
`max-w-measure`（44rem）是阅读宽度。
