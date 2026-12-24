# Agent Cluster 设计方案

> **Status**: design spec — original implementation plan, since merged. Current behavior is defined by code under `packages/agent-cluster/src/cluster/` (the `@qqbot/agent-cluster` package; the paths in §9 predate it) and the bot-side glue in `packages/bot/src/integrations/agent-cluster/` (owner escalation, the `/api/cluster` and `/api/tickets` backends); this doc preserves the original design intent and decision rationale, and may have drifted from the implementation. When the two disagree, the code wins.
>
> 目标：在 QQ Bot 上构建一个自主运行的 worker pool，通过 ContextHub（MCP server）实现 worker 间通信与状态同步，WebUI 为主要监控面板。

---

## 1. 概述

### 1.1 核心理念

QQ Bot 作为调度平台，管理一组持续自主运行的 agent worker。worker 通过 MCP 协议连接到中央 ContextHub 进行状态同步和通信。用户通过 WebUI 监控集群状态，QQ 侧仅保留极简的控制命令和关键事件通知。

### 1.2 系统架构

```
用户（QQ/WebUI）
  → QQ Bot 调度层
    → ClusterScheduler（调度循环）
      → WorkerPool（worker 生命周期管理）
        → Worker 实例（Claude Code CLI / 其他 executor）
          ←→ ContextHub（MCP Server，中央通信枢纽）
              ├→ EventLog（增量事件流）
              ├→ LockManager（文件锁）
              ├→ MessageBox（worker 间消息）
              └→ SQLite（持久化 + WebUI 数据源）
```

### 1.3 与现有架构的关系

| 现有组件 | 角色 |
|---------|------|
| `ProjectRegistry` | 直接复用，worker 绑定到已注册项目 |
| `ClaudeCodeService` + `ClaudeToolManager` | 重构为 `ClaudeCliBackend`（WorkerBackend 的一种实现） |
| `ClaudeCodeApiServer` | 现有的 HTTP API server（非 MCP）作为参考，ContextHub 是独立的新 MCP server |
| `AgendaService` | 定时触发 Job、daily digest |
| `TodoWorkerHandler` / `RepeatingTodoWorkerHandler` | 升级为 `TodoFileSource`（TaskSource 实现） |
| `InternalEventBus` | 集群事件通知复用 |
| `DatabaseManager` | 新增 cluster 相关表 |
| API Router | 新增 `/api/cluster/*` 端点供 WebUI 使用 |

---

## 2. Worker 行为协议

### 2.1 设计原则

worker 的行为规则必须满足两个约束：
- **简单**：能写在一段 prompt 里讲清楚，不需要 worker 理解复杂的分布式系统概念
- **完备**：覆盖所有实际场景，worker 不会遇到"不知道该怎么办"的情况

### 2.2 从工作流推导动作集

一个 worker 的完整工作流：

```
启动 → 了解环境 → 声明任务 → 执行工作 → 遇到问题？→ 上报结果
```

每个阶段对应的需求：

1. **了解环境**：我需要知道当前项目状态、其他人在做什么、有没有给我的指令
2. **声明任务**：我要开始做 X 了，会碰这些文件，有没有冲突？
3. **执行中上报**：我做了什么、改了哪些文件、进展如何（同时作为心跳）
4. **同步情报**：其他人有没有改了我关心的东西？planner 有没有新指示？
5. **请求帮助**：我遇到了自己解决不了的问题，需要 planner 或人工介入
6. **完成/失败**：任务结束，汇报最终结果

分析后归纳为 **5 个 MCP tool**：

| Tool | 对应阶段 | 调用时机 |
|------|---------|---------|
| `hub_sync` | 了解环境 + 同步情报 | 任务开始前必调；执行中定期调；合并了"fetch update"的语义 |
| `hub_claim` | 声明任务 | 准备开始修改文件前调用 |
| `hub_report` | 执行中上报 + 完成/失败 | 每个有意义的步骤后调用；任务结束时带终态 |
| `hub_ask` | 请求帮助 | 遇到自己无法决策的问题时调用 |
| `hub_answer` | 回答 child 的提问 | planner 专用，只能答自己 child 的问题 |
| `hub_message` | 自由通信 | 需要通知其他 worker 或 planner 时调用 |
| `hub_subscribe` / `hub_unsubscribe` | 订阅兄弟任务的事件 | 任务依赖或关联别的 child 时，开始就调（见 §3.7） |

### 2.3 各 Tool 详细定义

#### `hub_sync`

统一的"获取外部信息"入口。合并了初始化环境感知和中途增量更新。

```
描述: 与 ContextHub 同步，获取最新的项目状态、其他 worker 的变更、给你的指令和消息。
      首次调用返回完整状态，后续调用返回增量更新。

输入:
  无必填参数（hub 通过 worker 身份自动追踪同步进度）

输出:
  updates: Array<{
    type: "file_changed"     // 其他 worker 修改了文件
         | "task_completed"  // 其他 worker 完成了任务
         | "directive"       // planner 给你的指令（必须遵守）
         | "answer"          // 对你之前 hub_ask 的回复
         | "lock_released"   // 你之前 claim 冲突的文件已释放
         | "worker_joined"   // 新 worker 加入
         | "worker_left"     // worker 退出
    from: string             // 来源 worker ID
    summary: string          // 人可读的摘要
    data?: object            // 结构化详情（文件列表、diff 摘要等）
  }>
  cluster: {                 // 集群概况
    activeWorkers: number
    pendingTasks: number
    myPendingMessages: number
  }
```

#### `hub_claim`

声明任务开始，锁定相关文件。

```
描述: 声明你要开始一个任务，锁定你预计会修改的文件。
      如果有文件被其他 worker 占用，会返回冲突信息。
      你不需要手动释放锁——hub_report 终态时自动释放。

输入:
  intent: string             // 一句话描述你要做什么
  files: string[]            // 你预计会修改的文件路径列表

输出:
  granted: boolean           // 是否可以开始
  conflicts?: Array<{
    file: string
    heldBy: string           // 占用者的 worker ID
    since: number            // 占用开始时间戳
    estimatedRelease?: number // 预计释放时间（如果有）
  }>
  suggestion?: string        // hub 的建议（比如 "建议先处理不涉及冲突文件的部分"）
```

#### `hub_report`

上报状态。不是心跳：调度层按 worker 的输出判活。`waiting` 和终态都释放锁。

`waiting` 是 worker 没事可做时的退出方式：报完就结束回合、进程退出，任务保留 worktree 槽、订阅和 session，
释放并发名额；任何投到它收件箱的东西（owner 的消息、`hub_ask` 的答案、订阅事件、child 结束）让调度层用
backend 的 session 续跑（claude `--resume`、codex `exec resume`）起一个新进程，收件箱内容作为新回合的第一段输入。
已经 `completed` / `failed` / `blocked` 的任务被人发话也会这样唤醒。退出码 0、没有终态 report、还有 child 没结束的
worker 同样按 `waiting` 处理。

**planner 续用 child（`hub_continue`）。** planner 专属工具 `hub_continue({ taskId, instruction })` 只接受自己的 child，
按 `scheduler.routeMessage` 路由：child 有 live worker 就是 `messageWorker`（route `worker`），可续跑就是 `messageTask`
（route `resume`，directive 唤醒 completed / failed / blocked / waiting 的任务），其余拒绝，planner 改 `hub_spawn`。
续跑和派发共用 `childPlaceFree`，所以受 job 的 `maxChildren` 约束，名额满时 `tryResume` 返回 `busy` 继续排队。

**续跑时的工作区补齐。** `WorktreePool.reopen`（pooled，且槽位不是该任务一直持有的）把任务分支 checkout 后，若分支 tip 是集成分支 tip 的祖先
（`merge-base --is-ancestor`），用 `checkout -B` 把分支移到集成分支 tip，否则不动。结果以 `WorkspaceCatchUp`
（`previousHead` / `head` / `advanced` / 至多 30 个提交 / 至多 50 个改动文件 / 没移动的 `reason`）放在 `WorkerWorkspace` 上。
`resume.md` 的 `{{WORKSPACE}}` 渲染它，连同任务上次的结束状态、`error` 和 `diffSummary`（没有补齐信息的 unpooled 任务为空）；
planner 续跑时 `{{CHILDREN}}` 列出每个 child 的状态、是否已合入、能否续用（`resumeContext.ts`）。
任务重新打开（`reopenTask`）时清掉 `acknowledgedAt`：新结果没人看过。

**重试、fork、删除（owner 的三个动作）。** 都走调度层，路由只做转发；`/tasks/:id`、`/jobs/:id` 的每个 task 带
`retry` / `fork`（`{ ok: true }` 或 `{ ok: false, reason }`），由 `retryBlocker` / `forkBlocker` 算出，控制台据此禁用按钮。

- **重试**（`POST /tasks/:id/retry`）是同一个 task 再跑，不复制。有 session 时按 `routeMessage` 走续跑：把
  `prompts/cluster/retry.md` 作为 owner 的 directive 投进收件箱（`mode: resume`），只对 failed / blocked 有效，cancelled
  不能续跑。从没拿到 session 的根任务（起进程前就失败）原地重新派发（`mode: restart`，`task_restarted` 事件），同一个
  task id、同一个 job。completed / waiting 的任务用发消息继续，不叫重试。
- **fork**（`POST /tasks/:id/fork { text? }`）新建一个 job 和根任务，`forkedFrom` 指向源任务，第一次启动用 backend 的
  `fork`（claude `--resume <id> --fork-session`，新 session id 从 stream 的 `system/init` 读）：模型看到同一段历史，
  prompt cache 接着用。为此 fork 跑在源任务用过的同一个 worktree 槽（`TaskWorkspaces.claimAt`；claude 按 cwd 找 session，
  系统提示里也有 cwd），槽被占时排队，槽没了就失败。代码起点是 `forkPoint`：源分支已并入源集成分支时取集成分支（planner
  的 child 合在那里），否则取源分支，都没有就是基线分支。`text` 作为 owner 消息进新任务的收件箱，原样就是 fork 后的第一段
  输入，不套模板：新身份由 hub 保证（`hub_report` 认当前 worker，`hub_continue` / `hub_query_task` 只认自己的 child）。
  源任务还在跑、还持有槽、没有 session、或 backend 没有 `fork`（codex、gemini）时拒绝。
- **删除**（`DELETE /tasks/:id`）只接受根任务，整个 job 一起删：`cluster_tasks` / `cluster_jobs` / 事件 / 提问 / worker 行 /
  订阅 / 收件箱 / 日志文件，广播 `task_deleted`。job 里还有没 settle 的任务时拒绝（先终止）。git 分支和 ticket 不动。

```
描述: 上报你的状态。working = 有进展的检查点；waiting = 没事可做，报完结束回合，
      等的事发生时 daemon 用同一个 session 唤醒你；completed/failed/blocked 结束任务。
      status 为 waiting 或终态时，hub 自动释放你持有的所有文件锁。

输入:
  status: "working"          // 正在进行中
        | "waiting"          // 等待中：结束回合，由事件唤醒
        | "completed"        // 任务成功完成
        | "failed"           // 任务失败
        | "blocked"          // 任务被阻塞，无法继续
  summary: string            // 这次 report 以来做了什么
  filesModified?: string[]   // 实际修改过的文件列表
  detail?: {                 // 可选的详细信息
    linesAdded?: number
    linesRemoved?: number
    testsRan?: number
    testsPassed?: number
    error?: string           // 仅 failed/blocked 时
    blockReason?: string     // 仅 blocked 时
  }

输出:
  ack: true
  directives?: string[]      // 顺带返回 planner 给你的未读指令（减少一次 sync 调用）
```

#### `hub_ask`

请求帮助或决策。异步的——不阻塞 worker 执行。

```
描述: 遇到自己无法决策的问题时调用。owner 总能看到（控制台收件箱和 QQ，经 `help_request` 事件）；
      executor 的问题同时发给它自己的 planner 一次，planner 用 `hub_answer` 回答。`escalation` 和 planner 自己的问题只到 owner。
      发出后不要停下来等回复——先跳过这个问题继续做能做的部分。
      回复会通过后续的 hub_sync 或 hub_report 的 directives 返回。

输入:
  type: "clarification"      // 任务描述有歧义
      | "decision"           // 需要架构/设计决策
      | "conflict"           // 发现和其他 worker 的工作有冲突
      | "escalation"         // 需要人工介入（会发 QQ 通知）
  question: string           // 具体问题描述
  context?: string           // 相关上下文
  options?: string[]         // 你认为可能的选项

输出:
  received: true
  askId: string              // 追踪 ID
  expectedResponseTime?: string // 预估回复时间（如 "planner 通常 1-2 分钟内回复"）
```

一个问题在被回答、或其任务终结（settle）时结束，后者把它标为 `expired`，之后不能再回答。owner 只被通知一次：daemon 用 `notifiedAt` 记录已通知，bot 重启后不会重发。

#### `hub_message`

自由形式的 worker 间通信。

```
描述: 发送消息给其他 worker 或 planner。用于主动通知，而非请求帮助。
      比如："我发现 X 模块有个 bug，和我的任务无关但你可能需要知道"。

输入:
  to: string                 // 目标 worker ID、兄弟的 task ID，或 "planner"，或 "all"（广播）
  content: string            // 消息内容
  priority: "info"           // 仅供参考
           | "warning"       // 需要注意

输出:
  delivered: true
```

### 2.4 Worker 行为规则（完整 prompt）

以下内容会注入到每个 worker 的 prompt 或项目的 CLAUDE.md 中：

```markdown
## 协作协议

你正在一个多 worker 协作环境中工作，通过 ContextHub MCP tools 与其他 worker 和 planner 通信。

### 核心规则

1. **开始任务前**
   - 调用 `hub_sync` 了解当前状态和有没有给你的指令
   - 调用 `hub_claim` 声明任务和涉及的文件
   - 如果 claim 返回冲突：先做不涉及冲突文件的部分，稍后重试 claim（最多 3 次，间隔 30 秒）
   - 3 次仍冲突：report status=blocked，说明原因，停止

2. **执行过程中**
   - 每完成一个有意义的步骤（修改完一个文件、写完一个函数、跑完一次测试），调用 `hub_report`
   - 当你修改超过 3 个文件，或执行超过 5 分钟，调用 `hub_sync` 检查外部变更
   - 如果 sync 返回了 directive，优先遵守。directive 和任务描述矛盾时，调用 `hub_ask` 请求澄清

3. **遇到问题时**
   调用 `hub_ask`，不要自己猜测，但也不要停下来等回复。继续做能做的部分。
   以下情况必须 ask：
   - 任务描述有歧义，存在多种理解
   - 需要修改不在你 claim 范围内的文件（先 claim 新文件，冲突则 ask）
   - 发现代码现状和任务预期不符
   - 需要做影响其他模块的架构决策

4. **任务结束时**
   调用 `hub_report` 并设置终态 status：
   - `completed`：任务成功，附上改动摘要
   - `failed`：任务失败，附上错误信息和失败原因
   - `blocked`：无法继续，附上阻塞原因
   不需要手动释放文件锁，hub 自动处理。

5. **绝对禁止**
   - 不 claim 就直接修改文件
   - 长时间不 report（你会被判定为失联，锁会被回收）
   - 忽略 directive（它们来自 planner，优先级高于你自己的判断）
   - 无限重试失败的操作（3 次失败就 report blocked）
```

---

## 3. ContextHub 设计

### 3.1 定位

ContextHub 是一个独立的 HTTP/MCP server，运行在 QQ Bot 进程内部。它是所有 worker 的唯一通信枢纽，职责：

- **状态存储**：所有 worker 的 claim、report、锁状态
- **事件分发**：增量事件流，每个 worker 按自己的 cursor 消费
- **消息路由**：worker 间的消息、planner 的 directive
- **锁管理**：文件锁的创建、续期、释放、过期回收
- **数据持久化**：所有数据落 SQLite，供 WebUI 查询和审计

### 3.2 内部组件

```
ContextHub
  ├── EventLog          // 有序事件流，每条事件有递增 seq
  ├── LockManager       // 文件锁管理
  ├── MessageBox        // per-worker 消息队列
  ├── WorkerRegistry    // worker 注册信息和心跳追踪
  └── PersistenceLayer  // SQLite 读写
```

### 3.3 EventLog

所有 worker 的 report、claim、message 都会产生 event 写入 EventLog。每个 worker 维护一个 cursor（上次 sync 到哪个 seq），sync 时返回 cursor 之后的所有事件（过滤掉自己产生的）。

```typescript
interface EventEntry {
  seq: number;               // 全局递增序列号
  timestamp: number;
  type: string;              // 'file_changed' | 'task_completed' | 'directive' | ...
  sourceWorkerId: string;
  targetWorkerId?: string;   // 如果是定向事件
  data: Record<string, any>;
}
```

EventLog 容量管理：
- 内存中保留最近 N 条（如 1000 条），超出时 compact 旧事件为摘要
- 全量持久化到 SQLite `cluster_events` 表，供审计查询
- worker 的 cursor 如果落后太多（比如被 compact 掉了），sync 返回一个 `compacted_summary` 字段给出合并摘要

### 3.4 LockManager

#### 锁的生命周期

```
hub_claim 创建锁 → hub_report(working) 续期 → hub_report(终态) 释放
                                             → TTL 过期释放（兜底）
                                             → 进程退出释放（调度器通知）
```

#### 锁的类型

只有一种：**独占锁**。简化设计，不搞 shared/exclusive 区分。

#### 续期机制

- 每次 `hub_report` 自动续期该 worker 持有的所有锁
- 每次 `hub_sync` 同样自动续期
- TTL 默认 10 分钟（即 worker 10 分钟不调任何 hub tool 才会过期）

#### 冲突处理

`hub_claim` 发现冲突时：
1. 返回冲突文件列表和占用者信息
2. 不阻塞——worker 自行决定等待或跳过（按行为规则：重试 3 次后 report blocked）
3. 锁释放时写入 EventLog 的 `lock_released` 事件
4. worker 下次 `hub_sync` 时收到通知，可以重新 claim

#### 过期和异常清理

三层防护，优先级递减：

1. **进程退出清理**（最优先）：ClusterScheduler 持有 worker 进程引用，进程退出时调用 `hub.workerExited(workerId)`，立即释放该 worker 的所有锁
2. **终态 report 清理**：`hub_report(completed|failed|blocked)` 触发 `releaseAllLocks(workerId)`
3. **TTL 过期清理**（兜底）：定时扫描，过期锁释放并写入 EventLog。仅在前两层都失效时（如 QQ Bot 进程本身崩溃后重启）才触发

### 3.5 MessageBox

每个 worker 有一个消息队列。消息来源：
- 其他 worker 的 `hub_message`
- planner 对 `hub_ask` 的回复（type 为 `answer`）
- planner 主动发出的 directive

- worker 订阅的事件（type 为 `event`，见 §3.7）

消息通过 `hub_sync` 返回（合并在 `updates` 里），取出后标记已读。
也会在 `hub_report` 的返回值 `directives` 字段中顺带返回 directive 类型的消息，减少额外的 sync 调用。

### 3.6 WorkerRegistry

追踪所有已注册的 worker：

```typescript
interface WorkerRegistration {
  workerId: string;
  role: 'coder' | 'planner' | 'reviewer' | 'custom';
  project: string;          // 绑定的项目 alias
  templateName: string;     // 使用的 worker 模板
  status: 'active' | 'idle' | 'exited';
  currentTaskId?: string;
  lastSeen: number;          // 最后一次 sync/report 的时间
  syncCursor: number;        // EventLog cursor
  stats: {
    tasksCompleted: number;
    tasksFailed: number;
    totalReports: number;
    registeredAt: number;
  };
}
```

worker 首次调用任何 hub tool 时自动注册（通过 MCP 请求中的 env 传入 workerId 等信息）。

---

### 3.7 事件订阅

child 之间不经 planner 协调：worker 用 `hub_subscribe` 声明关心什么，事件发生时 hub 直接叫醒它。`SubscriptionStore` 存在
`cluster_subscriptions`，每次读都走 SQLite，重启不丢。行按订阅方 task 存：`hub_spawn` 订阅时 child 可能还没有 worker，
而 task 和 worker 一对一。worker 退出或 task 结束时删除。

```
hub_subscribe / hub_unsubscribe
输入:
  tasks?: string[]    // 同 job 的 task id：结束、合入、阻塞、汇报进展。其他 job 的一律拒绝
  files?: string[]    // 相对仓库根的路径或 glob：重叠的锁被授予或释放，或合入碰到文件
  branch?: boolean    // 集成分支有新合入
输出:
  subscriptions: { tasks, files, branch, dependsOn }
  caughtUp: number    // 仅 hub_subscribe：已发生的事立即补投的条数
```

事件经 MessageBox 投递，所以 `hub_sync` 看得到，`hub_wait` 由同一个 `onSend` 钩子叫醒，`reason` 为 `event`：

```
{ kind, taskId, branch?, summary, files? }
kind: task_merged | task_blocked | task_completed | task_failed
    | worker_progress | lock_acquired | lock_released | files_changed
```

| 事件 | 产生处 |
|---|---|
| `task_merged`、`files_changed` | `TaskWorkspaces.land` → `hub.taskMerged`；文件来自集成分支移动前后的 `git diff --name-only` |
| `task_completed`、`task_failed`、`task_blocked` | `ClusterScheduler.finalizeTask`，每个任务一次；`cancelled` 算 `task_failed` |
| `worker_progress` | `handleReport`，只有 `summary` 和 `nextSteps` |
| `lock_acquired`、`lock_released` | `LockManager` 的 `onChange`，一批文件一次；续期和自己的锁不通知 |

一次事件对一个订阅方只投一条。`tasks` 或 `branch` 命中得到 `task_merged` 和全部文件，只有 `files` 命中得到 `files_changed` 和命中的文件。
`files` 按完整列表匹配，只在输出时截到 50 个，总数在 `summary` 里。事件不带 stdout。

还没有 worker 的 task 收件地址是 `task:<id>`，worker 启动时 `hub.bindWorker` 把未读转给它。这段时间只收结果类事件，进展和锁到那时已过期。

`hub_spawn` 的 `subscribe` 替 child 预订阅。其中 `tasks` 是 plan 的 `depends_on`：child 排队到依赖全部合入才启动（§4.7），从第一次 `hub_sync`
读到合入了什么。依赖以 `completed` 之外的状态结束时 child 被取消，planner 的 `hub_wait` 被叫醒。`files` 和 `branch` 不挡启动。

## 4. WorkerPool 和调度器

### 4.1 WorkerPool

管理 worker 实例的生命周期：

```typescript
interface WorkerPool {
  start(): Promise<void>;       // 启动 pool，开始调度循环
  stop(): Promise<void>;        // 停止所有 worker，清理资源
  pause(): Promise<void>;       // 暂停领取新任务，当前任务跑完
  resume(): Promise<void>;

  // 手动操作
  spawnWorker(template: string, project: string, task: TaskRecord): Promise<WorkerInstance>;
  killWorker(workerId: string): Promise<void>;

  // 状态查询
  getStatus(): ClusterStatus;
  getWorkers(): WorkerInstance[];
}
```

### 4.2 WorkerInstance

```typescript
interface WorkerInstance {
  id: string;                    // 'worker-a3f2'
  templateName: string;          // 'claude-sonnet'
  project: string;               // 项目 alias
  process: ChildProcess | null;  // 底层进程引用
  status: 'starting' | 'running' | 'idle' | 'stopping' | 'exited';
  currentTask: TaskRecord | null;
  startedAt: number;
  lastReport: number;            // 最后一次 hub_report 的时间
}
```

### 4.3 WorkerBackend

不同类型 executor 的统一接口：

```typescript
interface WorkerBackend {
  name: string;
  spawn(config: WorkerSpawnConfig): Promise<ChildProcess>;
}

interface WorkerSpawnConfig {
  workerId: string;
  taskPrompt: string;
  projectPath: string;
  mcpConfigPath: string;       // 动态生成的 MCP config，指向 ContextHub
  env: Record<string, string>;
  timeout: number;
}
```

初期只实现 `ClaudeCliBackend`（从现有 `ClaudeToolManager.executeTask` 提取），后续可扩展 `OllamaBackend`、`ShellBackend` 等。

### 4.4 ClusterScheduler

核心调度循环，持续运行：

```typescript
class ClusterScheduler {
  // 主循环
  async run(): Promise<void> {
    while (this.running) {
      // 1. 从 TaskSources 收集待办任务
      const candidates = await this.collectTasks();

      // 2. 过滤掉正在处理的、不满足前置条件的
      const actionable = this.filterActionable(candidates);

      // 3. 按优先级排序
      const sorted = this.prioritize(actionable);

      // 4. 分配给空闲 worker 或创建新 worker
      for (const task of sorted) {
        if (!this.canSpawnMore()) break;
        const template = this.selectTemplate(task);
        await this.workerPool.spawnWorker(template, task.project, task);
      }

      // 5. 检查 worker 健康（超时检测、进程退出检测）
      await this.healthCheck();

      // 6. 等待下一个调度周期
      await sleep(this.config.schedulingInterval);
    }
  }
}
```

### 4.5 TaskSource

worker 从哪里获取任务：

```typescript
interface TaskSource {
  name: string;
  poll(project: ProjectInfo): Promise<TaskCandidate[]>;
}
```

初期实现两种：
- **TodoFileSource**：扫描项目的 `todo.md`，解析出待办项（从 `TodoWorkerHandler` 逻辑提取）
- **QueueSource**：手动提交的任务队列（通过 QQ 命令或 WebUI 提交）

### 4.6 Planner 作为特殊 Worker

planner 也是一个 worker，但行为不同：

- **长驻运行**：不像 coder 做完一个任务就退出，planner 持续在线监控
- **额外 MCP tool**：`hub_dispatch`（向调度器请求启动新的 coder worker）、`hub_directive`（给特定 worker 发指令）
- **触发时机**：
  - 新 Job 创建时，planner 负责拆解为具体 task
  - child 发出 `hub_ask` 时，它的 planner 收到一次，能答就 `hub_answer`
  - coder 完成任务后，planner 审查结果，决定是否需要后续工作

planner 的额外 MCP tools：

```
hub_dispatch:
  描述: 请求调度器启动一个新的 coder worker 来执行任务
  输入:
    project: string
    taskDescription: string
    files: string[]           // 预计涉及的文件
    workerTemplate?: string   // 可选指定 worker 模板
    priority?: number

hub_directive:
  描述: 向特定 worker 发送指令（worker 必须遵守）
  输入:
    to: string                // 目标 worker ID
    content: string           // 指令内容
```

---

### 4.7 Worktree 池与集成分支

同一项目的 worker 不共用一份检出：共用 git index、看得见彼此的半成品、互相触发 pre-commit，planner 只能串行。
每个项目有一个固定大小的 worktree 池（`cluster/workspace/WorktreePool.ts`），分支与合入由
`cluster/workspace/TaskWorkspaces.ts` 负责。

**槽位**

- 路径 `<worktreeRoot>/<project>/wt-<8 位随机 hex>`，所有项目、所有用途的 worktree 都在这一个根目录下，名字格式也只有这一种，
  槽的用途只记在 `cluster_worktree_slots.kind`。`clusterDaemon.worktreeRoot` 默认 `~/.qqbot/worktrees`：放在任何检出之外，
  从槽里往上找东西的工具（模块解析、CLI 找项目文件）才不会走进主检出。配置值 `~` 会展开，其余必须是绝对路径（相对路径会落进仓库，拒绝）。
  首次使用时 `git worktree add`，之后一直复用，`node_modules` 留在槽里。启动时的 gc 只删根下**名字是 `wt-<8 位 hex>` 且没有槽记录**的目录：
  根被配错时，池不会删掉任何不是它建的东西。
  lockfile 与上次安装时不同才跑安装命令（项目的 `install`，默认按 `type` 取 `bun install` / `npm install`）。
- **知识库**：项目检出里的 `_kb` 若是符号链接（git-ignored，`info/exclude` 由所有 worktree 共享），每次确保槽时在槽里建同目标的 `_kb` 链接
  （缺失就建，指向别处就替换；项目检出没有 `_kb` 则什么也不做）。槽重置用 `git clean -fd`（不带 `-x`），ignored 的链接因此保留。
- **文档属于交付**：executor 把受影响的仓库内文档和代码放进同一个 commit，summary 末尾附「文档要点」。每个 job 只有一个 kb 写入者：
  有 planner 时是 planner（交付门里的文档门：核对 child 的文档，写 workbook / learnings / roadmap，只 `git add` 自己写过的路径提交 kb 仓库，不 push，
  commit hash 写进最终 summary）；直接派遣、没有 planner 父任务的 executor 自己写（首轮 prompt 按 `parentTaskId` 选 `prompts/cluster/docs-child-executor.md`
  或 `docs-standalone-executor.md`）。planner 的 Edit / Write 只限 `_kb/` 内。plan 的 frontmatter `workbook` 字段让 child 的 commit body 能写 `See workbook …`。
  没有 `_kb` 时写入者在 summary 里写「本项目无 kb」并保留「文档要点」。
- **kb 同步**：kb 仓库的 push 由 bot 的 agenda action `kb_sync`（或 `bun run kb:sync [路径]`）完成，不经过 LLM（`cluster/kbGitSync.ts`，
  与 `cluster_tickets_sync` 共用 `cluster/gitRepoSync.ts`）：fetch → 按顶层目录各提交一个 checkpoint（`<project>: sync: checkpoint from <host>`，根文件归 `kb`）
  → rebase 到上游 → push。rebase 期间 `index.md merge=union` 生效（经 `core.attributesFile` 只作用于这次 rebase，不改 kb 仓库配置），各会话往同一份索引
  头部加行的冲突因此自动并集合并；其他冲突放弃 rebase、保留本地 commit、报出冲突文件。仓库里有进行中的 rebase / merge / cherry-pick 时什么也不做。
- 大小：项目的 `worktrees`，默认 `min(cluster.maxConcurrentWorkers, projects.<alias>.maxWorkers, 已启用 executor 的 maxConcurrent 之和)`。
  不是 git 仓库或 `worktrees: 0` 的项目没有池，worker 跑在项目目录里。
- **planner 有自己的槽**，不占 executor 的名额，也不安装依赖。planner 在 `hub_wait` 里一直持有租约，
  和 executor 共用一个池的话，等待中的 planner 会占住自己的 child 需要的槽。
- 主检出永远不是槽。`worktreeRoot` 可以被配到主检出内部，所以槽里的 git 命令都带 `GIT_CEILING_DIRECTORIES`：
  丢了 `.git` 文件的槽会让 git 报错，而不是向上找到主检出再 `checkout -f`。
- 租约存在 `cluster_worktree_slots`，daemon 重启后被接管的 worker 继续持有；worker 已不在的，启动时结算并归还。
  没有空槽时任务留在 pending 队列，**有槽归还时立即派发**，不等调度 tick。

**分支**

- job 的集成分支 `cluster/<job 前 8 位>`，从项目的 `baseBranch`（默认 `origin/HEAD`，没有就取项目检出当前分支）切出。
- 任务分支 `cluster/<job 前 8 位>-<task 前 8 位>`，从集成分支当前最新提交切出。不能写成 `cluster/<job>/<task>`：
  git 把 ref 存成路径，一个分支不能同时是另一批分支的目录。
- 任务分支合入后保留，方便逐个 child 看 diff。

**结算**

`hub_report(completed)` 到达时 worker 进程还活着，还可能继续提交，所以结算等进程退出。`finalizeTask` 看到任务持有槽且
worker 还在时只落库，退出时再走一次；这之前 `hub_wait` 不醒，job 计数不动。结算依次：

1. `git status --porcelain` 非空就把文件列表写进任务结果（`output` 和 `diffSummary`），这些改动不进分支，随槽位重置丢失。
2. 任务 `completed` 且分支有新提交时合入集成分支：能快进就快进，否则 `git merge-tree --write-tree` 算出结果、
   `commit-tree` 生成合并提交。没有 worktree 持有目标分支时 `update-ref` 移动它；有 worktree 持有时在那里 `merge --ff-only`，
   工作区跟着更新，那里未提交的改动和合入重叠时 git 拒绝，任务转 `blocked`，改动原样保留。冲突时没有东西要清理。
   需要 git 2.38 以上。同一集成分支的合入串行。
   以 `waiting` 结束回合不经过这里：槽位和分支留给唤醒后的同一个 session，什么都不合入。所以 executor 的 prompt
   （`executor-system.md`「交付：什么才算做完」）规定做完就 commit 并报 `completed`，不为等验收报 `waiting`。
3. 冲突时任务转 `blocked`，`error` 写冲突文件和 git 的说明，发 `task_blocked` 事件；任务分支原样保留，planner 可以 spawn
   一个 executor 在自己的分支上 `git merge` 它来解决。
4. 结算的是 job 的根任务且仍是 `completed` 时，把集成分支合入 `baseBranch`，用同一个合入函数，同名分支的合入串行。
   这一步排在集成分支的合入队列之后（在飞的 child 合入先落），并且只在 job 的其它任务都已结算（没有在跑、在落、在排队等依赖的）时进行，
   否则根任务转 `blocked` 并列出它们。被检出的 base 分支用 `--ff-only --no-autostash` 在那个检出里快进；该检出正在 rebase 这条分支时拒绝。
   **这一步才是 job 的终点**：合入成功记 `job.landedAt` 和 `job_landed` 事件；没有改动就不合入；冲突或被检出拒绝时根任务转
   `blocked`，job 记 `failed`，工作留在集成分支上。根任务失败或被取消时不合入。不 push，推送远端是 owner 的事。
5. 槽位 `checkout -f --detach` + `clean -fd` 后归还。清不干净的槽直接删掉，下次租用时重建。

`hub_spawn` 带 `subscribe.tasks` 的 child 留在 pending，直到依赖都已结算且 `completed`：`tryDispatch` 开头检查，`finalizeTask` 末尾再派发一轮。
它因此从已含依赖改动的集成分支切出。依赖失败时它被取消，不占槽。

**发布**

项目可配 `publish`：每次合入成功后，在项目的 publish worktree 里运行（`kind = publish` 的槽，detached 到刚合入的分支，
child 是集成分支，job 收尾是 `baseBranch`；lockfile 变化时同样安装）。它不占槽、不阻塞结算，同项目串行。日志 `<stateDir>/assignments/<taskId>.publish.log`，结果记为
`task_published` / `task_publish_failed` 事件。

job 合入失败时 `job.landError` 记原因，根任务 `blocked`。`POST /api/cluster/jobs/:id/land` 重跑这一步，成功后根任务回到 `completed`、job 回到
`completed`、计数修正；只接受合入失败的 job 和没有 `baseBranch` 的旧 job。控制台在任务标题下显示这个状态和“合入主分支”按钮。

**清理**

daemon 启动时和 `bun run cluster:gc`（`--dry-run` 只列出）都会删除池不认领的 worktree：超出配置大小的空闲槽、不在 `worktreeRoot`
里的空闲槽、已注销项目的槽、根目录下没有记录的目录。被租用的槽和池内的空闲槽都保留，可以在 daemon 运行时执行。
换了 `worktreeRoot` 不用迁移：旧位置的槽空闲时被删掉，新任务在新位置建槽。

**并发**

并发只数正在运行的进程。全局 `maxConcurrentWorkers`、模板 `maxConcurrent` 由 `WorkerPool.canSpawnMore` 判断，已结束的 worker 不在
`workers` 表里；job 的 `maxChildren`（`POST /jobs` 带上，通常来自 ticket）是同时在跑的 child 上限，`childPlaceFree` 只数
`claimed` / `running` 的 child。失败、取消、受阻的 child 立刻让出名额，排队的 child 由 `finalizeTask` 末尾的派发补上。
没有累计配额：planner 不用数，也不用为补刀问 owner。`GET /status` 的 `workers` 和 `maxConcurrentWorkers` 是控制台显示的唯一来源。

## 5. 配置

### 5.1 配置文件

新增 `agent-cluster.yaml`（或合并到现有 `config.yaml` 的新 section）：

```yaml
cluster:
  enabled: true
  schedulingInterval: 30s
  maxConcurrentWorkers: 6

  # ContextHub 配置
  hub:
    port: 3200
    host: 127.0.0.1
    lockTTL: 600s              # 文件锁过期时间
    eventLogMaxSize: 1000      # 内存中保留的最大事件数

  # Worker 模板
  workerTemplates:
    claude-sonnet:
      type: claude-cli
      command: claude
      args:
        - '--print'
        - '--dangerously-skip-permissions'
        - '--output-format'
        - 'text'
        - '--model'
        - 'sonnet'
      maxConcurrent: 4
      timeout: 600s
      capabilities: [code, test, docs, refactor]
      costTier: medium

    claude-opus:
      type: claude-cli
      command: claude
      args:
        - '--print'
        - '--dangerously-skip-permissions'
        - '--output-format'
        - 'text'
        - '--model'
        - 'opus'
      maxConcurrent: 1
      timeout: 900s
      capabilities: [architecture, complex-refactor, review, planning]
      costTier: high

  # 项目的集群配置（叠加在 ProjectRegistry 之上）
  projects:
    qqbot:
      maxWorkers: 3
      taskSources:
        - type: todo-file
          path: todo.md
          pollInterval: 5m
        - type: queue
      workerPreference: claude-sonnet
      plannerTemplate: claude-opus  # 可选：为该项目指定 planner

  # 通知策略
  notifications:
    qq:
      events: [job-failed, escalation, daily-digest]
      digestTime: "22:00"
      target:
        type: user
        id: "${BOT_OWNER_QQ}"    # 你的 QQ 号
    webui:
      events: [all]

  # 静默时段（可选）
  quietHours:
    enabled: false
    start: "09:00"
    end: "18:00"
    timezone: Asia/Tokyo
```

> 实际落地的配置是 `config.d/cluster.jsonc`（JSONC，被 gitignore），上面的 YAML 只是结构示意。

### 5.2 凭证注入

每个 backend 认哪个环境变量是**固定的**，写错变量名不会报配置错误，只会在 spawn
时以 vendor 的 401 形式暴露：

| 模板 `type` | 认证环境变量 | 备注 |
|---|---|---|
| `claude-cli` | `ANTHROPIC_API_KEY` | 模板不写 `env` 时从 `process.env` 继承；也可走 CLI 自身的登录态 |
| `minimax-cli` | `ANTHROPIC_API_KEY` | backend 另行注入 MiniMax 的 `ANTHROPIC_BASE_URL` |
| `deepseek-cli` | `ANTHROPIC_AUTH_TOKEN` | **不是** `_API_KEY`，见 `DeepseekBackend.ts` |
| `codex-cli` | 无（只用 ChatGPT 登录） | `codex login` 的 ChatGPT 登录态；`CODEX_API_KEY` / `OPENAI_API_KEY` 在 spawn 时被剔除，模板 `env` 不要写 OpenAI key |
| `gemini-cli` | `GEMINI_API_KEY` | 或 `GOOGLE_API_KEY` + project |

`config.d/ai.jsonc` 里 `ai.providers.*` 的 key 与 cluster 模板的 key 是**两套独立配置**，
不会互相同步。轮换 key 时两边都要改，否则会出现「bot 聊天正常但 worker 全部起不来」。

### 5.3 凭证/模型失效的排查顺序

worker 在 spawn 后**几秒内**退出、且 stdout 为空或只有一行报错时，几乎都是模板参数问题
而非任务问题。三类根因，按以下顺序排除：

1. **模型名不被 CLI 接受** — `claude --model sonnet-5` 这类不存在的名字会让 CLI 打印
   "It may not exist or you may not have access to it" 后立刻 exit 1，表现为 2 秒内
   零输出退出。合法名字有两种写法：短别名（`sonnet` / `opus`）和 API 完整 id
   （`claude-sonnet-5`），**两者不能混拼**。改模板后用
   `claude --print --model <name> "ping"` 单独验证一次再投产。
2. **key 本身失效** — 直接打 vendor 的模型列表端点验证，不要靠 CLI 的报错猜：
   `curl -s -o /dev/null -w '%{http_code}' https://api.anthropic.com/v1/models -H "x-api-key: $K" -H "anthropic-version: 2023-06-01"`；
   Gemini 用 `https://generativelanguage.googleapis.com/v1beta/models?key=$K`；
   OpenAI 用 `https://api.openai.com/v1/models`。
3. **codex 不是 ChatGPT 登录** — codex worker 只允许 ChatGPT 登录。`codex login status`
   输出 `Logged in using an API key` 或 `Not logged in` 时，凭据检查直接判失败，修复方式是
   `codex logout` 后 `codex login` 选 ChatGPT。注意 `codex exec` 会让环境变量 `CODEX_API_KEY`
   **压过** ChatGPT 登录（`OPENAI_API_KEY` 则不会），所以 backend 在 spawn 时把这两个变量都剔除，
   保证 worker 不会意外按 key 计费。该登录同时是用户交互式 `codex` 的凭证。

### 5.4 Worker 健康检查（Worker health check）

两层检查，静态在前、凭据检查在后。**两层都不消耗 token**：

1. **静态检查**（`WorkerTemplateHealthCheck.ts`）— 只验证 binary 是否在 PATH 上、必需的
   环境变量是否存在，不实际起进程。便宜但盲区大：CLI 登录过期、key 被吊销、base URL 配错、
   模板 pin 了账号没权限的模型，都验证不出来，只有真实任务派发失败时才会暴露。
2. **凭据检查**（`WorkerProbe.ts` 的 `probeWorkerTemplates()`）— 对每个 enabled 且通过静态
   检查的模板调用 `WorkerBackend.verifyCredentials()`。由 backend 按**它那个 CLI 自己的凭据
   解析顺序**取出实际生效的凭据，再打一次供应商的模型元数据端点（不是推理端点）。probe 不
   接入 ContextHub / WorkerRegistry / TaskRecord，不产生任务记录。

**为什么不起真实 agent turn**：agent CLI 每次调用都会把完整 system prompt + tool schema
一并发给模型——codex 实测一次 `codex exec` 固定 11.8k input token 换回 9 个 output token，与
prompt 多短无关。所以带 prompt 的 spawn 会按 enabled 模板数在每次集群启动时产生付费调用，而它
能多证明的只有「CLI harness 本身能跑通」这个近乎静态的属性，已由第 1 层的 binary 检查覆盖。
凭据是否有效才是会随时间变化、值得每次启动都查的那一半。`claude auth status` 是例外：它是
CLI 自己的本地子命令，不进模型，用来回答订阅登录是否还在，同时不让探针去复刻 CLI 的凭证存储。

各 backend 的检查方式（端点选择是实测结论，不能想当然按 wire format 类推）：

| backend | 端点 | 凭据来源 |
|---|---|---|
| `codex-cli` | `codex login status`（本地子命令，不进模型，输出在 stderr）。只有 `Logged in using ChatGPT` 通过，API key 登录判失败 | `<CODEX_HOME>/auth.json` 的 ChatGPT 登录态 |
| `claude-cli` | 有 key 时 `GET {ANTHROPIC_BASE_URL}/v1/models`；订阅登录时跑 `claude auth status --json`（本地子命令，不进模型）。`loggedIn: true` 即可用 | `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN`，都没有则 `claude auth login` 的登录态 |
| `minimax-cli` | 复用 claude-cli 的检查，base URL 换成 MiniMax 的 `/anthropic` façade（该 façade 实现了 `/v1/models`） | `ANTHROPIC_API_KEY` |
| `deepseek-cli` | `GET https://api.deepseek.com/models`——**原生端点**，因为 DeepSeek 的 `/anthropic` façade 对 `/v1/models` 返回 404 | `ANTHROPIC_AUTH_TOKEN` |
| `gemini-cli` | `GET /v1beta/models/<model>` | `GEMINI_API_KEY` / `GOOGLE_API_KEY` |

只有能对「某个具体模型」给出确定答复的供应商（OpenAI / Gemini）才把模型权限计入成败；返回
模型清单的那几家只判定鉴权，因为清单里是带日期的完整 id，而模板通常 pin 的是别名，拿不到
清单里不等于不可用。

`verifyCredentials` 返回的 `credentialSource` 只报**凭据来源**（如 `codex login status: ChatGPT`、
`env.ANTHROPIC_API_KEY`），不含凭据本身；CLI 状态输出里带的账号或脱敏 key 也不会被回显。

配置项 `cluster.healthCheck`：

```yaml
cluster:
  healthCheck:
    probeOnStartup: true    # 集群启动时自动跑一次凭据检查
    probeTimeout: 10s       # 单个模板的供应商请求超时
```

`probeOnStartup` 为 true 时，`ClusterManager.start()` 在 `this.started = true` 之后**非阻塞**
地 fire-and-forget 一次 `probeWorkerTemplates()`（`runStartupProbe()`）—— 集群启动不等待
probe 结果。probe 有失败项时，通过 `AdminAlertService` 把失败列表以私聊消息推给 bot owner；
`ClusterManager` 本身不直接依赖 QQ/MessageAPI（保持 cluster 模块协议无关，参见
`ClusterEscalation.ts` 顶部的分层说明），实际投递由 `bootstrap.ts` 通过
`clusterManager.setHealthAlertNotifier(cb)` 注入。

按需触发同样的凭据检查：`/cluster health [template]`（`template` 省略时检查全部 enabled
模板）。该命令即使集群未 `start()` 也能跑 —— 检查只依赖 config + 已注册的 backend，两者
在构造函数阶段就绪。

---

## 6. 数据持久化

### 6.1 新增 SQLite 表

#### `cluster_jobs`

```sql
CREATE TABLE cluster_jobs (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  description TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',  -- pending | running | completed | failed | cancelled
  createdAt TEXT NOT NULL,
  startedAt TEXT,
  completedAt TEXT,
  taskCount INTEGER DEFAULT 0,
  tasksCompleted INTEGER DEFAULT 0,
  tasksFailed INTEGER DEFAULT 0,
  metadata TEXT                            -- JSON: 额外信息
);
```

#### `cluster_tasks`

```sql
CREATE TABLE cluster_tasks (
  id TEXT PRIMARY KEY,
  jobId TEXT NOT NULL,
  project TEXT NOT NULL,
  description TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',  -- pending | claimed | running | completed | failed | blocked | cancelled
  workerId TEXT,
  workerTemplate TEXT,
  source TEXT,                             -- 'todo-file' | 'queue' | 'planner'
  createdAt TEXT NOT NULL,
  claimedAt TEXT,
  startedAt TEXT,
  completedAt TEXT,
  output TEXT,                             -- worker 的最终输出
  error TEXT,
  filesModified TEXT,                      -- JSON array
  diffSummary TEXT,                        -- JSON: { additions, deletions }
  metadata TEXT,                           -- JSON
  branch TEXT,                             -- 任务自己的分支；跑在项目检出里的任务没有
  worktreePath TEXT,                       -- worker 所在的槽
  mergedAt TEXT                            -- 合入集成分支的时间
);
```

`cluster_jobs` 另有 `integrationBranch`。槽位状态在 `cluster_worktree_slots`（`project`、`slot`、`kind`、`path`、`taskId`、`leasedAt`、
`lockHash`），`taskId` 非空即被租用，`lockHash` 是这个槽上次安装时的 lockfile 哈希。见 §4.7。

#### `cluster_events`

```sql
CREATE TABLE cluster_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  timestamp INTEGER NOT NULL,
  type TEXT NOT NULL,
  sourceWorkerId TEXT,
  targetWorkerId TEXT,
  data TEXT NOT NULL,                      -- JSON
  jobId TEXT,
  taskId TEXT
);

CREATE INDEX idx_cluster_events_worker ON cluster_events(sourceWorkerId, seq);
CREATE INDEX idx_cluster_events_type ON cluster_events(type, seq);
```

#### `cluster_locks`

```sql
CREATE TABLE cluster_locks (
  filePath TEXT PRIMARY KEY,
  workerId TEXT NOT NULL,
  taskId TEXT,
  claimedAt INTEGER NOT NULL,
  lastRenewed INTEGER NOT NULL,
  ttl INTEGER NOT NULL                     -- 毫秒
);
```

#### `cluster_subscriptions`

```sql
CREATE TABLE cluster_subscriptions (
  taskId TEXT NOT NULL,                    -- 订阅方的 task
  jobId TEXT NOT NULL,
  kind TEXT NOT NULL,                      -- task | file | branch
  target TEXT NOT NULL,                    -- task id / 路径或 glob / 空
  dependency INTEGER NOT NULL DEFAULT 0,   -- 1 = 该 task 合入前订阅方不启动
  createdAt INTEGER NOT NULL,
  PRIMARY KEY (taskId, kind, target)
);
```

#### `cluster_help_requests`

```sql
CREATE TABLE cluster_help_requests (
  id TEXT PRIMARY KEY,
  workerId TEXT NOT NULL,
  taskId TEXT,
  type TEXT NOT NULL,                      -- clarification | decision | conflict | escalation
  question TEXT NOT NULL,
  context TEXT,
  options TEXT,                            -- JSON array
  status TEXT NOT NULL DEFAULT 'pending',  -- pending | answered | expired
  answer TEXT,
  answeredBy TEXT,                         -- worker ID 或 'human'
  createdAt TEXT NOT NULL,
  answeredAt TEXT
);
```

---

## 7. WebUI API

挂在现有 API Router 上，所有路由前缀 `/api/cluster/`。

### 7.1 端点列表

```
GET  /api/cluster/status           → 集群总览，含 `worktrees`：每项目的池大小和被租用的槽
GET  /api/cluster/workers          → worker 列表和状态
GET  /api/cluster/jobs             → job 列表（分页、过滤）
GET  /api/cluster/jobs/:id         → 单个 job 详情，含 `integrationBranch`；内存窗口（7 天）外的 job 从数据库读；`tasks` 是摘要
GET  /api/cluster/tasks            → 未结束的 task 的摘要（`ClusterTaskSummary`）
GET  /api/cluster/tasks/:id        → 单个 task 的完整记录，含 `branch` / `worktreePath` / `mergedAt`，有活跃订阅时含 `subscriptions`；running 时不带 `output`
GET  /api/cluster/tasks/:id/events → 该 task 的事件，新的在前；`?after=<seq>` 只给 seq 更大的，旧的在前
GET  /api/cluster/tasks/:id/output → worker stdout 文件的一段：`?from=&to=` 字节偏移，不给 `from` 是文件末尾 256 KiB；完整的 JSON 行去掉没人看的字段（thinking 的 `signature`、redacted thinking 的 `data`、图片 base64、Claude Code 的 `tool_use_result` 副本），被切开的行原样
GET  /api/cluster/events           → 全局事件流（分页）
GET  /api/cluster/locks            → 当前活跃的文件锁
GET  /api/cluster/help             → 待处理的 help request 列表
```

列表只给摘要：`/tasks`、`/jobs/:id` 的 `tasks` 和 `/tasks/:id` 的 `children` 不带 `output` / `filesModified` / `metadata`，
`description` 截到前 1 000 字、`diffSummary` 只留第一行；worker 列表的 `lastReportSummary` / `boundTaskSummary` 截到 280 字。
控制台每次刷新都读这些列表，完整记录只在打开某个 task 时读 `/tasks/:id`。worker 的 stdout 只在日志文件里，
不在 `metadata` 里另存解析副本。

`/api/cluster/*` 和 `/api/tickets/*` 的 JSON GET 带 `ETag`（响应体的哈希）和 `Cache-Control: private, no-cache`
（`api/entityTag.ts`，在 `ClusterDaemon.mountRoutes` 里套在每个路由外面）：浏览器留着响应体，每次读都带 `If-None-Match`
重新验证，没变就是没有响应体的 304。控制台每个集群事件都重读一遍列表，大多数列表（worker、历史、提问、锁）两次之间不变。
SSE 只发通知不发数据：`init` 是空对象，`task_output` 只带文件大小，客户端收到后按上面的路由去读。

```
POST /api/cluster/jobs             → 创建 job（手动提交）
POST /api/cluster/pause            → 暂停调度
POST /api/cluster/resume           → 恢复调度
POST /api/cluster/workers/:id/kill → 终止指定 worker
POST /api/cluster/tasks/:id/kill   → 取消指定 task（未派发到 worker 的任务也可取消）
POST /api/cluster/jobs/:id/kill    → 取消 job 下所有未终态的 task
POST /api/cluster/tasks/:id/retry  → 同一个 task 再跑：续跑自己的 session，没有 session 时原地重新派发
POST /api/cluster/tasks/:id/fork   → { text? }，新根任务，session 从这个 task 复制
DELETE /api/cluster/tasks/:id      → 删除根任务和它的整个 job

POST /api/cluster/help/:id/answer  → 回复 help request（人工介入）

GET  /api/cluster/stream           → SSE 实时事件流（WebUI 实时面板）
```

### 7.2 SSE 事件流

`/api/cluster/stream` 返回 Server-Sent Events，WebUI 通过 EventSource 订阅：

```
event: worker_status
data: {"workerId":"worker-a3f2","status":"running","task":"优化 ProviderRouter"}

event: task_completed
data: {"taskId":"task-001","summary":"修改了 3 个文件","duration":180}

event: help_request
data: {"askId":"ask-001","type":"decision","question":"是否应该修改 public API？"}

event: lock_change
data: {"file":"src/X.ts","action":"locked","by":"worker-b1c3"}

event: task_subscribed
data: {"taskId":"task-002","jobId":"job-001","subscriptions":{"tasks":["task-001"],"files":[],"branch":false,"dependsOn":["task-001"]}}
```

`task_deleted`（`{ taskId, jobId }`）在删除一个根任务后广播。

`task_output`（`{ taskId, workerId, bytes }`）在 worker stdout 增长时最多每 2 秒发一次，只带文件大小，不带内容。

**增量读取。** 一个 task 的两部分都只增不改：事件的 seq 单调增长、写库后 `append` 才返回；stdout 文件跨多次运行只追加，
删除 task 时才删。所以两者各有一个游标：事件是最大的 seq（`/events?after=`），stdout 是字节偏移（`/output?from=`，
响应的 `next` 就是下一次的 `from`，偏移总落在 UTF-8 字符之间，一次最多 8 MiB）。控制台把每个 task 的事件和 stdout
（最多 8 MiB，超出丢开头）连同两个游标存在 IndexedDB（`cluster-ui/src/lib/taskStore.ts`），再打开同一个 task 先显示存下的，
只向 daemon 要游标之后的部分；`task_output` 只让正在显示的 task 去读新增的字节。

`task_subscribed` 带变更后的完整订阅集合，客户端直接替换。订阅行随 worker 退出删除，同名事件留在 `/tasks/:id/events`，已结束任务的依赖边从那里读。

---

## 8. QQ 侧交互

极简，只保留控制命令和关键通知。

### 8.1 命令

```
/cluster                       → 一行状态摘要
/cluster start <project>       → 启动项目的 agent 集群
/cluster stop [project]        → 停止集群（指定项目或全部）
/cluster pause / resume        → 暂停/恢复调度
/cluster task <project> "描述" → 手动提交任务到队列
/cluster health [template]     → 检查 worker 模板的供应商凭据（见 5.4）
```

### 8.2 通知（默认静默，仅关键事件）

- **job-failed**：Job 失败，附上失败原因
- **escalation**：worker 请求人工介入
- **daily-digest**（每日 22:00）：

```
📊 Agent Cluster 日报
完成 15 任务 | 失败 2 | 修改 47 文件
qqbot: 10 任务，game-engine: 5 任务
⚠️ 2 个失败任务需审查 → WebUI 查看
```

---

## 9. 实施计划

### Phase 1：基础框架

**目标**：能从配置启动 ContextHub + 手动 dispatch 单个 Claude Code worker + worker 能和 hub 通信

1. 新增 `src/cluster/` 目录结构：
   ```
   src/cluster/
     ├── ContextHub.ts              // MCP server + 事件分发
     ├── EventLog.ts                // 有序事件流
     ├── LockManager.ts             // 文件锁管理
     ├── MessageBox.ts              // per-worker 消息队列
     ├── WorkerRegistry.ts          // worker 注册信息
     ├── ClusterScheduler.ts        // 调度循环
     ├── WorkerPool.ts              // worker 生命周期管理
     ├── backends/
     │   └── ClaudeCliBackend.ts    // Claude Code CLI executor
     ├── sources/
     │   ├── TaskSource.ts          // 接口定义
     │   ├── TodoFileSource.ts      // todo.md 解析
     │   └── QueueSource.ts         // 手动队列
     ├── config.ts                  // 配置 schema + 解析
     └── types.ts                   // 共享类型定义
   ```

2. 实现 ContextHub（HTTP server，暴露 5 个 MCP tool endpoint）
3. 实现 WorkerPool + ClaudeCliBackend（从现有 `ClaudeToolManager.executeTask` 提取核心逻辑）
4. 新增 SQLite migration
5. 新增 `DITokens.CLUSTER_MANAGER`，注册到 DI 容器
6. 配置解析 + 初始化流程

**验证标准**：通过 QQ 命令手动 dispatch 一个 worker，worker 能连接 hub、调用 sync/claim/report，hub 能记录事件，worker 完成后锁自动释放。

### Phase 2：调度循环 + TaskSource

**目标**：集群能自主运行，自动从 todo.md 获取任务并分配 worker

1. 实现 ClusterScheduler 主循环
2. 实现 TodoFileSource（从 `TodoWorkerHandler` 提取 todo 解析逻辑）
3. 实现 QueueSource
4. 集成 AgendaService 触发调度（cron 启动、停止）
5. worker 健康检查（超时检测、进程退出通知 hub 清理锁）

**验证标准**：配置 qqbot 项目的 todo-file source，scheduler 自动扫描 todo.md，创建 task，分配 worker，worker 自主完成任务。

### Phase 3：Planner + 多 worker 协作

**目标**：planner worker 能拆解 Job 为多个 task，多个 coder worker 并行执行，通过 hub 协调

1. 实现 planner 的额外 MCP tool（`hub_dispatch`, `hub_directive`）
2. 实现 Job 拆解流程（planner 输出结构化的 task 列表）
3. 实现 `hub_ask` → planner 自动应答链路
4. 冲突检测和 worker 间文件协调
5. worker 行为规则 prompt 模板

**验证标准**：提交一个复杂 Job（如"重构 X 模块"），planner 拆分为 3 个 task，3 个 coder 并行执行，遇到文件冲突时自动协调。

### Phase 4：WebUI + 通知

**目标**：完整的监控和审计能力

1. API 路由实现（`/api/cluster/*`）
2. SSE 事件流
3. QQ 通知集成（daily digest via AgendaService cron）
4. WebUI 前端页面（如果有独立 WebUI 项目的话）

**验证标准**：WebUI 能实时展示 worker 状态、查看任务历史、响应 help request。

---

## 10. 关键设计决策记录

1. **ContextHub 作为独立 HTTP server 运行在 bot 进程内**，而不是独立进程。理由：共享 SQLite、共享 DI 容器、减少部署复杂度。如果未来 hub 负载过高可以拆出去。

2. **Worker 通过 MCP tool call（HTTP）通信**，而不是 WebSocket。理由：Claude Code 的 tool-use loop 天然是请求-响应模式，不需要推送能力。worker 通过轮询 `hub_sync` 获取更新。

3. **锁的粒度是文件级别，生命周期绑定 task**。理由：比方法级锁简单得多，比项目级锁灵活得多。绝大多数情况下同一个 task 内修改的文件是确定的。

4. **Planner 也是 worker，不是独立系统**。理由：统一管理、统一通信协议、统一监控。只是有额外的 MCP tool 和不同的行为模式。

5. **默认静默，WebUI 为主**。理由：集群持续运行时，频繁 QQ 消息是噪音。关键信息（失败、需要人工介入）才发 QQ。

6. **配置文件驱动 + 动态 dispatch**。理由：常规运行用配置文件定义的 worker 模板和项目绑定；特殊情况可以通过 QQ/WebUI 手动提交任务覆盖。
