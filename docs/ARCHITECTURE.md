# QQ Bot Architecture Design Document

## Overview

This document describes the architecture of the QQ Bot framework, a production-ready TypeScript-based bot system built with Bun runtime. The framework supports multiple protocols (OneBot11, Milky, Satori) simultaneously, provides an AI-powered conversation pipeline, and includes a full agent cluster system for multi-worker coordination.

## Table of Contents

1. [System Overview](#system-overview)
2. [Architecture Principles](#architecture-principles)
3. [Technology Stack](#technology-stack)
4. [System Architecture](#system-architecture)
5. [Component Details](#component-details)
6. [Data Flow](#data-flow)
7. [Protocol Support](#protocol-support)
8. [Configuration](#configuration)
9. [Plugin System](#plugin-system)
10. [Hook System](#hook-system)
11. [Command System](#command-system)
12. [TTS (Text-to-Speech)](#tts-text-to-speech)
13. [AI Service](#ai-service)
14. [Tool System](#tool-system)
15. [Memory System](#memory-system)
16. [Fan-out](#fan-out)
17. [Database Layer](#database-layer)
18. [Coding Agent Service](#coding-agent-service)
19. [Cluster System](#cluster-system)
20. [MCP Surfaces](#mcp-surfaces)
21. [Error Handling](#error-handling)
22. [Development Workflow](#development-workflow)

## System Overview

### Purpose

The QQ Bot framework connects to QQ clients via LLBot (LuckyLilliaBot), a protocol forwarding layer that exposes multiple protocol endpoints simultaneously. The framework allows developers to:

- Connect to multiple protocols in parallel (Milky, OneBot11, Satori)
- Develop plugins that work across all protocols with a unified API
- Leverage protocol-specific advantages (e.g., OneBot11's rich ecosystem, Milky's modern features)
- Handle events from multiple protocols with automatic deduplication
- Run AI-powered conversations with multi-provider LLM support
- Execute LLM-callable tools with fine-grained visibility scopes
- Coordinate multi-worker agent clusters for parallel task execution

### Key Features

- **Multi-Protocol Support**: Simultaneously connect to and use multiple protocols
- **Type Safety**: Full TypeScript coverage with strict type checking
- **Event Deduplication**: Prevents duplicate event processing when same event arrives via multiple protocols
- **Protocol Abstraction**: Plugins work with unified interface, protocol details are hidden
- **AI-Powered Conversations**: Multi-provider LLM integration (OpenAI, Anthropic, DeepSeek, Doubao, Gemini, Ollama, etc.)
- **Hook Pipeline**: 14 hook points for intercepting and modifying behavior at every stage
- **Extensible Plugin System**: Easy to add new features through config-based plugins
- **Tool System**: LLM-callable tools via `@Tool()` decorator with scoped visibility
- **Memory System**: Per-user and per-group long-term memory with LLM extraction
- **Agent Cluster**: Multi-worker coordination system for parallel AI task execution
- **Automatic Reconnection**: Robust connection management with exponential backoff

## Architecture Principles

1. **Type Safety First**: Every component is fully typed with TypeScript
2. **Multi-Protocol Support**: Simultaneously support OneBot11, Milky, Satori protocols
3. **Protocol Abstraction**: Unified interface hides protocol differences from plugins
4. **Event-Driven**: All communication flows through typed events (with deduplication)
5. **Separation of Concerns**: Each layer has a single, well-defined responsibility
6. **Extensibility**: Plugin system and hook system allow adding features without modifying core
7. **Dependency Injection**: Uses `tsyringe` for DI throughout the codebase
8. **Single Bootstrap Source**: All initialization logic is in `src/core/bootstrap.ts`, reached only through `startApp()` in `src/core/app.ts`

## Technology Stack

- **Runtime**: Bun (fast JavaScript/TypeScript runtime)
- **Language**: TypeScript (full type safety with strict mode)
- **Build Tool**: Bun's built-in bundler
- **Package Manager**: Bun
- **Dependency Injection**: tsyringe
- **Code Quality**: Biome (linter/formatter)
- **Configuration**: JSONC (JSON with Comments)
- **Database**: SQLite (via bun:sqlite) or MongoDB

## System Architecture

### High-Level Architecture

```
┌─────────────────────────────────────────────────────────────┐
│                    LLBot Server                              │
│         (Protocol Forwarding Layer)                          │
│  ┌──────────┐  ┌──────────┐  ┌──────────┐                 │
│  │  Milky   │  │ OneBot11 │  │  Satori  │                 │
│  │ Endpoint │  │ Endpoint │  │ Endpoint │                 │
│  └────┬─────┘  └────┬─────┘  └────┬─────┘                 │
└───────┼─────────────┼─────────────┼─────────────────────────┘
        │             │             │
        └─────────────┴─────────────┘
                      │
        ┌─────────────▼─────────────┐
        │   ConnectionManager       │
        │  (Multi-Protocol Manager) │
        └─────────────┬─────────────┘
                      │
        ┌─────────────▼─────────────┐
        │   Protocol Adapters       │
        │  (Milky, OneBot11, Satori)│
        └─────────────┬─────────────┘
                      │
        ┌─────────────▼─────────────┐
        │   EventDeduplicator       │
        │  (Remove Duplicates)      │
        └─────────────┬─────────────┘
                      │
        ┌─────────────▼─────────────┐
        │     EventRouter           │
        │  (Route by Event Type)    │
        └─────────────┬─────────────┘
                      │
        ┌─────────────▼─────────────┐
        │   ConversationManager     │
        │  (Session Management)     │
        └─────────────┬─────────────┘
                      │
        ┌─────────────▼─────────────┐
        │   MessagePipeline         │
        │  (6-Stage Lifecycle)      │
        │  RECEIVE → PREPROCESS     │
        │  PROCESS → PREPARE        │
        │  SEND → COMPLETE          │
        └─────────────┬─────────────┘
                      │
        ┌─────────────▼─────────────┐
        │   HookManager             │
        │  (14 Hook Points)         │
        └───────────────────────────┘
```

### Layer Structure

The system is organized into the following layers:

1. **Core Layer** (`src/core/`): Bot lifecycle, connection management, configuration, DI container, bootstrap
2. **Protocol Layer** (`src/protocol/`): Protocol-specific adapters (Milky, OneBot11, Satori, Discord)
3. **API Layer** (`src/api/`): Unified API client, routing, context-based calls
4. **Event Layer** (`src/events/`): Event routing, deduplication, and handling
5. **Conversation Layer** (`src/conversation/`): ConversationManager, MessagePipeline, 6-stage lifecycle
6. **Hook Layer** (`src/hooks/`): 14 hook points for pipeline interception
7. **Command Layer** (`src/command/`): Prefix-based commands with permission levels
8. **AI Layer** (`src/ai/`): Multi-provider LLM integration, reply pipeline, image generation
9. **Agent Layer** (`src/agent/`): Sub-agent spawning and tool execution — `SubAgentManager` is the session registry (spawn limits, status, wait), `SubAgentExecutor` runs a session (and handles `spawn_subagent` by recursing into itself), `ToolRunner` runs every other tool call. Dependencies run one way (executor → manager, executor → runner). Outside the module everything goes through `SubAgentOrchestrator.run()` (spawn → execute → wait): the research tool, agenda sub-agent items, the video-analyze plugin and command, the sub-agent message triggers and `/wechat analyze`
10. **Tool Layer** (`src/tools/`): LLM-callable tools with @Tool() decorator
11. **Memory Layer** (`src/memory/`): Per-user/per-group long-term memory with LLM extraction
12. **Context Layer** (`src/context/`): HookContext building, conversation context management
13. **Database Layer** (`src/database/`): SQLite and MongoDB adapters
14. **Plugin Layer** (`src/plugins/`): Config-based plugin system
15. **Services Layer** (`src/services/`): card rendering, retrieval (search/RAG/fetch), TTS, static server
16. **Agent cluster** (`@qqbot/agent-cluster`, `packages/agent-cluster/`): the multi-worker cluster and the coding-agent CLI task layer; the chat-facing glue is `src/integrations/agent-cluster/`
17. **Message Layer** (`src/message/`): Message construction, parsing, and caching
18. **Agenda Layer** (`src/agenda/`): Scheduled and event/message-triggered task execution (`cron` / `once` / `interval` / `onEvent` / `onMessage` triggers, with optional TTL + fire-budget lifecycle; the LLM can self-register ephemeral tasks via `schedule_task` / `watch_messages` tools). An `interval` item (`interval 2h 09:00-23:00` in `data/agenda/schedule.md`) fires every interval inside a daily window in `DATE_TIMEZONE`, slots anchored at the window start (`agenda/intervalSchedule.ts`); every run's delivered text is appended to the item's `runThread`, which resets when the next window starts, and `AgentLoop` puts the window progress (run k of n) and the earlier runs' text into the prompt, so periodic reminders read as one continuing conversation. Every agenda delivery is also written to the chat's history, like any send outside the reply pipeline
19. **Fan-out Layer** (`src/fanout/`): Shared-prefix task runs — one long context, several tasks appended after it, one request envelope so every task after the first hits the provider's prefix cache (see [Fan-out](#fan-out))
20. **LAN Layer** (`src/lan/`): LAN relay and local network communication
21. **Utils Layer** (`src/utils/`): Logging, error handling, shared utilities
22. **CLI Layer** (`src/cli/`): Smoke-test, dev tooling
23. **Tests Layer** (`src/__tests__/`): Integration and unit tests

## Component Details

### Core Layer

#### Bot.ts

The main orchestrator class that coordinates all system components.

**Responsibilities:**
- Initialize and manage all system components
- Coordinate bot lifecycle (start, stop, restart)
- Provide access to ConnectionManager and Config
- Emit bot-level events (ready, error)

#### ConnectionManager.ts

Manages multiple protocol connections simultaneously.

**Responsibilities:**
- Connect to all enabled protocols in parallel
- Monitor connection health for all protocols
- Coordinate reconnection strategies across protocols
- Provide unified connection status

#### Config.ts

Manages configuration loading and validation. Supports both single-file and split-directory layouts.

**Configuration Resolution (priority order):**
1. Constructor argument: `new Config('/path/to/config.jsonc')` or `new Config('/path/to/config.d')`
2. `CONFIG_PATH` environment variable (file or directory)
3. `config.d/` directory in project root
4. `config.jsonc` file in project root

#### app.ts and bootstrap.ts

`startApp(configPath, { connect })` in `src/core/app.ts` is the one entry point: production (`src/index.ts`, `connect: true`), the smoke test and cluster-e2e (`connect: false`) and the debug CLI (`connect: true` in real mode, `false` plus a mock protocol adapter in mock mode) all call it, so the module graph, the initialization order and the shutdown path are shared code. It runs two phases and returns one `shutdown()`:

1. **`bootstrapApp()`** (`src/core/bootstrap.ts`) — everything that needs no external connection: config, API client, DI wiring, prompts, static server, the conversation system (database connect first), the event system, protocol adapter registration, plugin load and `onEnable`, then `DIContainer.verifyRequiredTokens()`.
2. **connect** (only with `connect: true`) — bot sockets, avatar, bilibili live, LAN relay, search transports, coding agent, cluster, then `pluginManager.startAll()` (plugin `onStart`).

`shutdown()` kills MCP children, stops plugins (`onStop`), the static server and every connected service, then closes the database.

#### Supervisor (production process)

In production `src/index.ts` runs as the child of the supervisor in `scripts/supervisor/` (`bun run start`), an ordinary background process on every platform; nothing is installed into the operating system. It starts the bot again whenever it exits, at most once per `restartThrottleMs` (60s), and talks to it over the IPC channel it spawns it with (`src/utils/supervisorProtocol.ts`): the supervisor sends `shutdown` to stop it, and kills its process group if it has not exited after `stopTimeoutMs` (10s); the bot sends `restart` or `deploy` (`src/core/supervisor.ts`, behind `/restart`, `/deploy` and the coding agent's `bot_command`). The bot shuts down when the channel closes, so it never outlives its supervisor, and once it has exited the supervisor kills whatever is left in its process group. A deploy runs as the supervisor's child and holds the bot stopped through the control interface (HTTP on 127.0.0.1, token in `logs/supervisor/state.json`) while it fast-forwards and installs. On macOS the supervisor has to be started from Terminal or over SSH to reach hosts on the local network (README, Production).

**Initialization sequence (bootstrap):**
```
Config → APIClient → registerProviders (core/wiring.ts) → PromptInitializer →
RetrievalService → StaticServer → CodingAgentInitializer → ConversationInitializer →
ClusterManager → EventInitializer → ProtocolAdapterInitializer →
PluginInitializer.loadPlugins() → TTSManager + AvatarService (optional) →
DIContainer.verifyRequiredTokens()
```

**Dependency injection.** DI decides *who is built first*; bootstrap only orders *side effects*.

- A service is a `@singleton()` class that names every constructor dependency with an explicit `@inject(...)` — the class itself (`@inject(HookManager)`) or a `DITokens` string. It is built on first resolve, dependencies first, so registration order is irrelevant and most services need no registration at all. Configuration values are read from the injected `Config` inside the constructor, not passed in.
- Every parameter needs its `@inject`: Biome rewrites a class used only as a type into `import type`, after which decorator metadata no longer carries it and injection breaks silently.
- `DITokens` string tokens remain for what a class cannot declare for itself: values built outside the container (`CONFIG`, `API_CLIENT`), factories that assemble a registry from config (`AI_MANAGER` via `ai/createAIManager.ts`, `TOOL_MANAGER` via `tools/createToolManager.ts`, `TTS_MANAGER` via `services/tts/createTTSManager.ts`), an interface (`PERMISSION_CHECKER`), config-gated optional services, and instances produced by startup steps (agenda, persona, SQLite stores, TTS, avatar, bilibili, cluster, event router). All of those registrations live in `core/wiring.ts` or at the startup step that creates the instance.
- To expose a `@singleton()` class under a string token use `registerAlias(token, Cls)` (`useToken`); `registerSingleton(token, Cls)` would build a second instance.
- A service module must not import its own consumers. Decorator registries (command handlers, builtin plugins, tool executors, avatar plugins) are side-effect imported by `bootstrap.ts`, not by `CommandManager` / `PluginManager`; otherwise the consumer → service → consumer cycle makes class-token injection fail with a TDZ error that depends on which module loads first.
- A service whose constructor reads the database adapter (`ConversationConfigService`) must first be resolved after `DatabaseManager.initialize()`, which is the first step of `ConversationInitializer.initialize`.
- The container is global (`getContainer()`); it is never passed as a parameter.

**Constructor injection vs. `getContainer().resolve()` at run time.** The rule: an object that the container builds, and whose dependencies already exist when it is built, receives every dependency through its constructor. It never calls `getContainer().resolve()` for them — not in the constructor, not in a method. Only these cases look dependencies up from the container at run time, and each is correct as it stands:

1. **Plugins.** `PluginManager` instantiates plugins itself (`new PluginClass(metadata)`) so they can be loaded, enabled and disabled at run time; they are deliberately kept out of the DI container. A plugin resolves what it needs in `onInit` / `onEnable`. Do not convert plugins to constructor injection.
2. **The composition root and startup steps.** `core/bootstrap.ts`, `core/app.ts`, `core/wiring.ts`, the `*Initializer` classes (Conversation, Agenda, Persona, CodingAgent, Prompt), wiring functions such as `wireClusterEscalation`, and the `cli/` scripts. Assembling objects is their job. An object a startup step constructs by hand (e.g. `AgendaService`) gets its dependencies from that step's arguments, not from the container.
3. **Registries that resolve their members by class.** `ToolManager` (executors, built lazily), `CommandManager` (handlers), `FanoutManager` (fan-outs), `AgendaInitializer` (framework action handlers). The member set is dynamic, and the container is the factory for its members.
4. **Objects the container does not build.** `AIProvider` subclasses (created by `ProviderFactory` from config) and static-server backends (created by the server's backend registry, and disabled per LAN-relay role like plugins).
5. **Run-time lookups of plugin state from core code.** `resolve(PluginManager).getPluginAs('reaction' | 'whitelist')` in `ReactToolExecutor`, `ProactiveConversationService`, `ProactiveReplyGenerationService`, `AgendaService` and `utils/whitelistCapabilities`. `PluginManager` exists only after the event system registers `EVENT_ROUTER`, later than these services, and what they read is plugin state, which belongs to the plugin side.
6. **Services that may be absent by configuration.** Config-gated startup products such as `CODING_AGENT_SERVICE`, `CLUSTER_MANAGER` and `BILIBILI_LIVE_BRIDGE`, looked up at the point of use with `isRegistered` first (agenda todo / ticket handlers, `Live2DCommandHandler`).

Anything outside these six takes its dependencies in the constructor. When a new dependency seems awkward to inject, the fix is to let DI build the object (as `AIService`'s stages and sub-services now are), not to resolve it from the container.

`bun run lint:di` (`scripts/lint/container-lookups.ts`, also run by `bun run lint` and the pre-commit hook) enforces this. Exceptions 1 and 2 are allowed by path (plugin directories, the composition root, `*Initializer.ts`, `cli/`, tests); exception 4's static-server backends are allowed by evidence instead — a module that calls `registerStaticBackend` hands the registry a factory, so no path can locate them. Every other `getContainer()` call fails the check unless the same line or the line above names its exception — `// container-lookup: <registry|not-di-built|plugin-state|optional-service|startup> <why>` — so each run-time lookup is a decision someone made, not a shortcut. Importing tsyringe's `container` directly also fails; the container is reached only through `getContainer()`.

### Protocol Layer

#### ProtocolAdapter (Abstract Base Class)

Abstract base class for all protocol implementations.

**Key Methods:**
- `normalizeEvent(rawEvent)`: Convert protocol event to unified format
- `sendAPI(context)`: Send API request using `APIContext` object
- `onEvent(callback)`: Register event handler

#### Context-Based API Calls

The `sendAPI()` method accepts an `APIContext` object. This provides:
- Access to all call information (action, params, timeout, protocol) from a single object
- Request tracking via echo ID stored in context
- Better error messages with full context information
- Extensibility without changing method signatures

### API Layer

#### APIClient.ts

Unified API client providing protocol-agnostic interface.

**Key Methods:**
- `call(action, params, protocol?, timeout)`: Make an API call
- `registerAdapter(protocol, adapter)`: Register protocol adapter
- `getAvailableProtocols()`: List available protocols

#### APIRouter.ts

Routes API calls to appropriate protocol adapter.

**Routing Strategies:**
- **Priority**: Use preferred protocol first, fallback to others
- **Round-robin**: Distribute requests across protocols
- **Capability-based**: Choose protocol based on feature support

### Event Layer

#### EventRouter.ts

Routes normalized events to appropriate handlers.

**Event Types:**
- `message`: Private and group messages
- `notice`: Notifications (member join/leave, etc.)
- `request`: Friend/group requests
- `meta_event`: Heartbeat, lifecycle events

#### EventDeduplicator.ts

Prevents duplicate event processing from multiple protocols.

**Deduplication Strategies:**
- `first-received`: Process first event, ignore duplicates
- `priority-protocol`: Process event from highest-priority protocol
- `merge`: Merge data from multiple protocol versions

#### Recalled messages (`message_recall`)

History shows what the chat shows: a recalled message stays in history, marked as withdrawn.
Milky pushes a `message_recall` notice for every recall — the bot's own (the `recall_message`
tool, a recall reaction in `MessageOperationPlugin`, `AutoRecallPlugin`) and any member's — so
that notice is the only writer of the state. `NoticeHandler` hands it to `MessageRecallRecorder`,
which sets `metadata.recalledAt` / `recalledBy` on the stored row
(`ConversationHistoryService.markMessageRecalled`, matched by session + `messageSeq`) and
updates the same entry in the live episode window (`EpisodeCacheManager.markRecalled`), whose
cached rows would otherwise keep showing it as live until the episode ends.

The entry keeps its text and carries `recalled: true`; every rendering leads it with
`[已撤回]` (`RECALLED_MARKER` via `buildHistoryEntryPrefix` for the prompt, `recallMark` for
the flat-text formats), and `base.system.txt` tells the model the marker is an annotation it
never writes. The `recall_message` tool (Milky, `qq-group` / `qq-private`) takes an excerpt of
one of the bot's own recent messages, resolves it to a unique stored message, and recalls it
through `MessageAPI.recallFromContext`; the call itself lands in `<recent_actions>` through
`AuditEventPlugin` like any tool call. A long reply split into several sends stores only the
last send's sequence number, so only that part can be recalled.

### Conversation Layer

#### ConversationManager

Manages per-session conversation state. Routes incoming message events to the `MessagePipeline` for the appropriate session.

#### MessagePipeline

Processes messages through the complete 6-stage lifecycle using `Lifecycle`.

**6-Stage Lifecycle:**

| Stage | Hook | Description |
|-------|------|-------------|
| RECEIVE | `onMessageReceived` | Message arrives, cached, initial metadata set |
| PREPROCESS | `onMessagePreprocess` | Permissions checked, filters applied |
| PROCESS | `onCommandDetected`, `onCommandExecuted` | Commands and AI tool execution |
| PREPARE | `onMessageBeforeAI`, `onAIGenerationStart`, `onAIGenerationComplete` | Reply generation |
| SEND | `onMessageBeforeSend`, `onMessageSent` | Message delivery |
| COMPLETE | `onMessageComplete` | Post-processing, history update |

Each stage can be intercepted and short-circuited via the Hook System. Message context is registered in async local storage so `PromptManager` can resolve the correct context per async chain.

### Message Layer

#### MessageBuilder.ts

Fluent API for constructing messages.

```typescript
const message = new MessageBuilder().text('Hello ').at(userId).text('!').build();
```

#### MessageParser.ts

Converts message segments to text or structured objects.

#### MessageCache

In-memory cache for recently seen messages (used for reply deduplication and reply-to resolution).

### Plugin System

#### Overview

Plugins are managed through configuration (`plugins.list`) and implemented in `src/plugins/plugins/`. They are **not** discovered by scanning the filesystem — the enabled set is determined by config.

#### PluginManager.ts

Manages plugin loading and lifecycle.

**Responsibilities:**
- Load plugins from `src/plugins/plugins/` directory (fixed path)
- Manage plugin lifecycle (init, enable/disable, start/stop)
- Provide `PluginContext` to each plugin (API client, event router)
- Track enabled/disabled plugins per config

**Plugin Loading (config-based):**
1. Read `plugins.list` from config
2. For each enabled plugin, scan `src/plugins/plugins/` for a matching file
3. Call `plugin.loadConfig(context, entry)` then `plugin.onInit()`
4. If enabled, call `plugin.onEnable()`
5. Once every connection is up, `index.ts` calls `pluginManager.startAll()` → `onStart()` of each enabled plugin; shutdown calls `stopAll()` → `onStop()` in reverse order. A plugin enabled at runtime after that starts immediately; disabling runs `onStop()` before `onDisable()`.

**Lifecycle contract:**

| Hook | Runs for | May do |
|---|---|---|
| `onInit` | every loaded plugin, enabled or not, before any connection | read config, resolve dependencies — no timers, child processes or I/O |
| `onEnable` / `onDisable` | enabled plugins | in-memory registration (commands, event listeners, fan-out tasks); each undoes the other |
| `onStart` / `onStop` | enabled plugins, once the app is connected | timers, crons, servers, startup jobs (archiving, backups, first polls); `onStop` clears every handle `onStart` created |

#### PluginBase.ts

Abstract base class for plugins.

```typescript
export abstract class PluginBase {
  readonly name: string;
  readonly version: string;
  readonly description: string;

  onInit?(): void | Promise<void>;
  onEnable(): void | Promise<void>;
  onDisable(): void | Promise<void>;
  onStart?(): void | Promise<void>;
  onStop?(): void | Promise<void>;

  protected on<T extends NormalizedEvent>(eventType: string, handler: EventHandler<T>): void;
  protected off<T extends NormalizedEvent>(eventType: string, handler: EventHandler<T>): void;

  get api(): APIClient;
  get events(): EventRouter;
}
```

#### Plugin Interface

```typescript
interface Plugin extends PluginInfo, PluginHooks {
  loadConfig(context: PluginContext, pluginEntry?: PluginConfigEntry): void;
  onInit?(): void | Promise<void>;
  onEnable?(): void | Promise<void>;
  onDisable?(): void | Promise<void>;
  onStart?(): void | Promise<void>;
  onStop?(): void | Promise<void>;
}
```

#### Plugin Context

```typescript
interface PluginContext {
  api: APIClient;    // Unified API client
  events: EventRouter; // Event router for subscribing to events
}
```

Config and other services are resolved from the DI container via `getContainer().resolve(DITokens.CONFIG)`.

#### Plugin Hooks (via decorator)

Plugins can register hook handlers using the `@Hook()` decorator:

```typescript
@Plugin({ name: 'my-plugin', version: '1.0.0', description: '...' })
export class MyPlugin extends PluginBase {
  @Hook('onMessageReceived', { priority: 10 })
  async onReceived(context: HookContext): Promise<boolean> {
    // intercept message
    return true; // return false to stop pipeline
  }
}
```

## Hook System

### Overview

The hook system provides 14 named interception points throughout the message processing pipeline. Plugins and core systems register handlers on hooks; the `HookManager` executes them in priority order.

### Core Hooks

Core hooks cover the message lifecycle:

| Hook Name | Stage | When Fired |
|-----------|-------|-----------|
| `onMessageReceived` | RECEIVE | Message arrives from protocol |
| `onMessagePreprocess` | PREPROCESS | After initial metadata enrichment |
| `onMessageBeforeSend` | SEND | Before reply is sent |
| `onMessageSent` | SEND | After reply is sent successfully |
| `onMessageComplete` | COMPLETE | After all post-processing |
| `onError` | Any | When an unhandled error occurs |

### Extended Hooks

Extended hooks are declared by subsystems at runtime:

| Hook Name | Declared By | When Fired |
|-----------|-------------|-----------|
| `onCommandDetected` | CommandSystem | When a command prefix is matched |
| `onCommandExecuted` | CommandSystem | After command handler runs |
| `onMessageBeforeAI` | GateCheckStage | Before the AI generation gate |
| `onAIGenerationStart` | GateCheckStage | After gate passes, before LLM call |
| `onAIGenerationComplete` | ResponseDispatchStage | After LLM response is ready (fires on every dispatch path, including card) |
| `onToolBeforeExecute` | ToolManager | Before a tool call executes (context copy carries `toolCall`) |
| `onToolExecuted` | ToolManager | After a tool call completes (context copy carries `toolCall` + `result`); notification-only, fired detached — the pipeline does not wait |
| `onNoticeReceived` | EventInitializer | When a notice event is routed |

### HookManager.ts

Registers hooks and executes them in priority order.

- `register(hookName, priority)`: Declare a hook point
- `addHandler(hookName, handler, priority)`: Add a handler to an existing hook
- `execute(hookName, context)`: Run all registered handlers; returns `false` if any handler short-circuits

## Command System

### Overview

The command system provides prefix-based commands (e.g., `/help`) with three permission levels: owner, admin, and user.

### CommandManager.ts

**Responsibilities:**
- Auto-register decorated commands at startup
- Parse incoming messages for command prefixes
- Check permissions before dispatch
- Manage per-group enabled/disabled state

**Command Registration (via decorator):**

```typescript
@Command({
  name: 'help',
  description: 'Show help',
  permissions: [CommandPermission.USER],
  aliases: ['h'],
})
export class HelpCommand implements CommandHandler {
  async execute(context: CommandContext): Promise<CommandResult> {
    // ...
  }
}
```

Commands use lazy instantiation — handlers are created on first execution via DI.

**Permission Levels:**
- `OWNER`: Bot owner only
- `ADMIN`: Bot admins and owner
- `USER`: Any user

### CommandSystem

Sits inside the PROCESS stage of the message lifecycle. Fires `onCommandDetected` and `onCommandExecuted` hooks around each command execution.

## TTS (Text-to-Speech)

Text-to-speech is a **bot-core capability** (not part of the LLM stack). It lives under `packages/bot/src/services/tts/` and is registered in DI as `DITokens.TTS_MANAGER` (a factory in `core/wiring.ts` that calls `createTTSManager`).

### Components

| Piece | Role |
|-------|------|
| `TTSManager` | Registry of `TTSProvider` instances, default provider (`tts.defaultProvider`), health-aware selection, and ordered fallback when the preferred or default provider is unavailable or fails a probe. `synthesize()` is the shared resolve → synthesize → mark-unhealthy → retry path used by every caller. |
| `TTSProvider` | Interface for backends (`synthesize`, optional `synthesizeStream`, optional `warmup`, optional `healthCheck`), plus a required `capabilities` descriptor (`inlineCues`, `cueVocabulary`, `prosody`). |
| `speechCues` | Renders a speech script into a backend's wire text (`renderCues`) and recovers the spoken content for history (`stripCues`). |
| `SpeakToolExecutor` | The `speak` tool — the reply LLM's voice channel. See [Voice replies](#voice-replies-speak-tool). |
| `FishAudioProvider` / `SovitsProvider` | Concrete providers; each implements `healthCheck()` (HTTP probe to the configured endpoint; SoVITS uses the same non-streaming shape as `synthesize` for POST). |
| `TtsProviderHealthAdapter` | Wraps a `TTSProvider` as `HealthCheckable`; service name is `provider.name` so `HealthCheckManager` and `TTSManager` share one namespace. |
| `TTSCommandHandler` | `/tts` command: resolves a provider via `TTSManager.resolveProvider()` (respects health), synthesizes audio, and on failure marks the provider unhealthy and retries another registered provider when possible. |

### Wiring

1. `createTTSManager()` (`services/tts/createTTSManager.ts`) builds the `TTSManager` on first resolve: it instantiates providers from `tts` config (`tts.providers[]`, or the legacy single-provider `apiKey` shape for Fish Audio), applies `tts.defaultProvider`, and calls `attachHealthManager(healthCheckManager)` so each provider is registered with `HealthCheckManager` before anyone sees the manager.
2. `ttsManager.warmup()` runs fire-and-forget in `startApp`'s connect phase for providers that support it (e.g. SoVITS cold start); a provider's `warmup()` rejects when the backend is unreachable, so the log reports the real outcome.
3. `VoiceReplyChannel.install()` (called by bootstrap) runs `registerSpeakTool()`, which registers the `speak` tool when the configured provider supports inline cues and returns the availability predicate that gates both the tool and its prompt fragment.

### Delivery cues and provider capabilities

Callers pass a **speech script**: plain text that may carry inline `[cue]`
markers (`[happy]`, `[whispering]`, `[laughing]`, `[break]`). Rendering that
script into wire text is the **provider's** job, not the caller's — otherwise
every call site would branch on the resolved backend, and the fallback path
(which can swap providers mid-call) would emit markers into a backend that
reads them aloud.

| Backend | `inlineCues` | Effect |
|---------|--------------|--------|
| Fish Audio, S2-class model (`s2*`) | `brackets` | Cues pass through; free-form descriptions allowed. |
| Fish Audio, any other model | `none` | Cues stripped. S1's `(cue)` dialect is deliberately unsupported — the project standardizes on S2. |
| GPT-SoVITS | `none` | Cues stripped (it would otherwise read them out). |

`TTSSynthesizeRequest.requireInlineCues` restricts both selection and fallback
to cue-capable backends. Callers whose text carries cues must set it: silently
delivering the words without the direction is a different message, not a
degraded one.

### Voice replies (`speak` tool)

`tts.voiceReply` exposes the reply LLM's own voice channel. The model authors a
short script with cues, optionally switches voice (`voiceMap` keys) and speed,
and the synthesized audio is sent to the current chat as a voice message —
through the same `MessageAPI.sendFromContext` egress `SendSystem` uses.

- Registered at bootstrap, not via `@Tool`: the `voice` enum and the taught cue
  vocabulary are runtime facts of the configured provider.
- Requires a cue-capable backend; QQ sources only (the Discord adapter has no
  voice-message segment).
- Per-reply quota (`maxPerReply`, metadata `voiceReplyCount`) and a spoken-length
  cap (`maxTextLength`, cues excluded) keep voice from becoming the default
  reply mode.
- The send bypasses `SendSystem`, so the executor persists the spoken text
  (cues stripped, `[语音]` prefix) via `appendBotMessageToSession` — same
  rich-media invariant as `generate_image`.
- Behavioral guidance lives in `prompts/llm/tool.voice_reply.txt`, injected by
  `VoiceReplyProducer` in the `tool` layer under the same availability
  predicate as the tool.

### Avatar package

`@qqbot/avatar` does **not** own TTS implementations. It receives the same `TTSManager` (or a minimal `AvatarTTSManager` / `AvatarTTSProvider` view in `packages/avatar/src/speech/`) for `SpeechService` and preview; utterance splitting lives in `packages/avatar/src/speech/splitIntoUtterances.ts`.

## AI Service

### Overview

`AIService` is a pure facade that delegates to specialized sub-services. It is the entry point for all AI capabilities used by `ReplySystem`. Every sub-service, stage and helper below is a DI singleton that declares its own dependencies; `AIService` only injects the ones its methods call, so a stage never has to resolve anything from the container itself.

### Sub-services

| Sub-service | Responsibility |
|-------------|---------------|
| `ReplyPipelineOrchestrator` | Normal reply generation (multi-stage pipeline) |
| `NsfwReplyService` | NSFW-mode reply generation |
| `ProactiveReplyGenerationService` | Proactive group reply generation |
| `ImageFacadeService` | Image generation (text2img, img2img, i2v) with hook lifecycle |
| `ImageRequestAssembler` | Builds the img2img payload (prompt + reference images) before a provider maps it onto its API |
| `VisionService` | Image understanding and explanation |

### Image request assembly

`ImageRequestAssembler` sits in front of every `generateImageFromImage` call. Callers pass the user prompt, every reference image taken from the triggering message and the message it replies to, and any preset ids. The assembler appends each preset's precise description to the prompt and its local images after the message images. Providers then apply their own limits: gpt-image takes up to 16; Laozhang and GeminiProvider both post the list to Gemini `generateContent` (one text part, then one inline image per reference, at most 14) with `responseModalities: IMAGE`; NovelAI denoises from the first image only.

Presets are directories under `image-presets/<id>/preset.json` at the repo root, tracked the same way as `prompts/` (`name` plus `aliases` for the chat model to match user wording, `description` sent verbatim to the image model, `images` relative to that directory). The `generate_image` tool cites them by id, in the reply turn and in a subagent: a task that names an id is a citation, the same as a user saying an alias. `/gpt2` passes every image on the message or its reply and does not take preset ids itself. The daily comic is the `comic` task of the `group_day` fan-out (see [Fan-out](#fan-out)); its schedule params list `presets`, and the task draws 1–3 images through `generate_image`, citing one of those ids per image. `comfyu/` stays separate: those files are ComfyUI node graphs for the SDXL and Wan pipelines, and the assembler treats every child directory as a subject preset. `gpt-image-2` edits omit `input_fidelity`: that model rejects the parameter and always reads image inputs at high fidelity.

### AI Reply Pipeline

The reply pipeline inside `ReplyPipelineOrchestrator` is composed of ordered stages (injected into the orchestrator's constructor, which fixes the order):

1. `GateCheckStage` — Whitelist gate, per-user budget gate, then `onMessageBeforeAI` / `onAIGenerationStart` hooks (only writer of `ctx.interrupted`)
2. `ContextResolutionStage` — Resolve referenced (quoted) message, extract images
3. `HistoryStage` — Load and compress conversation history (episode cache)
4. `ContextEnrichmentStage` — Attach memory / RAG / glossary / session memo / recent actions
5. `ProviderSelectionStage` — Select LLM provider, build tool definitions + usage instructions
6. `PromptAssemblyStage` — Build system + user messages, decide reasoning effort / tool rounds
7. `GenerationStage` — Execute LLM call with tool loop (retry with provider fallback)
8. `ResponseDispatchStage` — Fire `onAIGenerationComplete`, dispatch reply

#### Reply delivery contract

The reply-stage agentic loop separates content from control. The model has these
delivery actions with non-overlapping semantics:

- **Final text output** — always delivered (long markdown-formatted text
  auto-renders as a card image, long plain prose goes out as a forward message).
  After `send_card`, trailing text is appended as a follow-up after the card
  instead of being dropped. See [Delivery markers](#delivery-markers). The text
  becomes final when the model calls `end_turn` — in the same round or after being
  asked (see [Turn termination](#turn-termination)).
- **`send_message`** — the heads-up before a slow tool, delivered immediately,
  capped per run (`agenda.llmLimits.maxSendsPerRun`, shared across provider-fallback
  retries because the sends are real).
- **Text written alongside tool calls** — delivered immediately, before that
  round's tools run, so text the loop records as said is never dropped. It is not a
  heads-up channel; the scene prompt tells the model to leave tool rounds without
  text. `LLMService.generateWithTools` hands each tool round's text to
  `onToolRoundText` (awaited, failures swallowed) and keeps it in the loop
  transcript; `GenerationStage` sends it through `ConversationMessageSender`. A
  round that calls `end_turn` is the exception — its text is the final text and
  leaves through `ResponseDispatchStage`, after any card queued earlier in the turn.
  Only the reply flow wires the callback: agenda and proactive runs have no one
  waiting on it. It is delivered even when a `send_message` in the same round says
  the same thing.
- **`send_card`** — renders a card image and queues it on the context
  (`cardSent`); history stores the deck as readable text (`cardDeckToHistoryText`),
  never raw JSON. The footer shows the model serving the current round (`activeTarget`).
- **`speak`** — synthesizes a short voice message and sends it immediately
  (real send, like `send_message`), capped by `tts.voiceReply.maxPerReply`.
  Present only when a cue-capable TTS backend is configured and healthy. See
  [Voice replies](#voice-replies-speak-tool).
- **`end_turn`** — the only way the turn ends. The tool sets `ToolResult.endTurn`,
  which `LLMService.generateWithTools` turns into stopReason `end_turn_tool` — the
  loop exits without demanding another model response. Text in the same round is
  the final text; with no text, `ResponseDispatchStage` queues no reply at all
  (Path 0). A failed call in the same round voids it (see
  [Turn termination](#turn-termination)), and so does a turn that produced no
  content at all: an `end_turn`-only completion is a silent finish only after the
  turn has already delivered something (a tool marked `deliversContent`, delivered
  tool-round text, or held text).

Tool-round text and `send_message` both go through `ConversationMessageSender`: the target comes from
the hook context, leaked tool-call blocks are stripped and `[表情:名字]` /
`[表情：名字]` (plus `@<QQ号>` in a group) expanded through `expandInlineMarkers` as in `ReplyPrepareSystem`, and the delivered text is
persisted in canonical form via `ConversationHistoryService.appendBotMessageToSession`
— these sends bypass SendSystem, so nothing else would record them.

##### Turn termination

A loop whose tool list includes `end_turn` ends only through it. A round that writes
text and calls no tool is ambiguous — the model may have finished, or written a
heads-up and failed to emit the tool call it planned (content and `tool_calls` are
separate output channels, and a model does not reliably produce both in one
response). Treating that round as the end delivers a dangling "稍等，我查一下" as the
whole reply. So `generateWithTools` holds the text, appends it to the transcript
followed by a `[系统提示]` notice asking whether the turn is done, and lets the next
round decide:

- `end_turn` — the held text (plus that round's text) is returned as `text`, the
  final reply.
- other tools — the held text joins that round's text in `onToolRoundText`, so it is
  delivered before the tools run, as a heads-up.
- text again — held as well, and asked again.

A text-only round with no round left under `maxToolRounds` ends the turn with its
text (stopReason `max_rounds`). The scene prompt and tool descriptions have the model
call `end_turn` in the same round as the turn's last content — its final text, or a
last `send_card` / `speak` / `react` — so a round spent on `end_turn` alone, which
re-sends the whole conversation and delays the reply, happens only when it does not.
That makes `end_turn` a claim that the round's other calls went through. When one of
them fails (`executeToolCall` marks a `success: false` result with `__failed`; a thrown
call counts too), the end is void: the `end_turn` result is replaced with a notice, the
round's text is held for the final reply, and the loop continues so the model can
recover — otherwise a failed card would leave no reply at all. Loops without `end_turn`
(subagents, reflection, fanout) keep ending on the first round without tool calls.

The same claim covers content: a turn may end silently only if it has already put
something in front of the user. Tools that do so declare `deliversContent` (`send_card`,
`send_message`, `speak`, `react`, `generate_image`); `generateWithTools` also counts
text it handed to `onToolRoundText` and the text held from an earlier round. An
`end_turn`-only response from a turn that has delivered nothing is not a silent finish —
it is an empty completion, retried and then failed over like any other. This is what
keeps a provider that drops its final text (Gemini 3 thinking models leave the whole
answer in a `thought` part while the visible text stays empty) from looking exactly
like a deliberate decision to stay quiet.

#### Delivery markers

The model can steer how its text is delivered by writing a marker anywhere in it:
`/skip_card` sends the text instead of rendering it as a card (a long reply is still
forwarded), `/skip_forward` sends it directly instead of as a forward message (the
card decision is unaffected, and the group's `useForwardMsg` default is overridden
too). The two combine. `parseDeliveryMarkers` (`utils/contentMarkers.ts`) is the only
code that knows them: it returns the text with every marker removed together with the
two flags, and each path that delivers model text calls it once before deciding on card
or forward — `ResponseDispatchStage` (skip-forward becomes `explicitSendAsForward=false`),
the proactive and agenda replies, subagent results, and `ConversationMessageSender`, which
never renders cards or forwards and only drops them. `CardRenderingHelper.shouldUseCardReply`
is a length gate and does not look at markers.

Tool rounds are capped by `ai.chat.maxToolRounds` (default 5).

#### Usage controls

`ai.usage` turns on spend controls priced with `ai.modelPricing` over the rows in
`token_usage` (the numbers `/usage` reports, except the per-user cap, which also applies
`budgetMultiplier`). `token_usage` covers every completed LLM call: reply calls are rows
under the user they served; every other call (reflection, memory extraction, classifiers,
subagents, proactive replies, summaries, vision) is one row per call or tool-loop round under
the `system` user with source `system`, written by a `UsageTrackingPlugin` trace observer
(and by `VisionService`, which bypasses `LLMService`). `GenerationStage` flags its calls
`usageRecordedByCaller` so the observer skips them. `system` has no group and is never
checked against a cap. A failed call reports no usage and is not recorded. Each key is active only while set; a day is
the server's local calendar day. Text rows price uncached prompt tokens at `input`, cached
ones at `cachedInput` (only DeepSeek reports them; most of its input is cache hits) and
completion at `output`. An image row prices the same way when its provider reports token
counts — the Images API does, and gpt-image is billed on exactly those tokens — and falls
back to `perImage` for providers that report none (Gemini image, local backends).
A model with no `modelPricing` entry counts $0: `/usage` names it in a warning line (the
report's `unpricedModels`, which also lists a row without a model as `(unknown)`), and
`TokenUsageService.record` logs a warning the first time it stores one. An entry of
`{ "input": 0, "output": 0 }` counts as priced, which is how a deliberately free model
(a local backend) stays out of that list. `GET /api/usage` (`UsageBackend`) serves the `/usage`
report, and the WebUI `/stats` page reads it live.

- **Per-user cap** (`userDailyLimitUsd`, `userDailyLimitOverrides`) — `GateCheckStage` asks
  `UsageBudgetService.checkUser` after the whitelist gate and before `onMessageBeforeAI`
  (whose reply-mode classifier is itself an LLM call). An over-budget sender gets a fixed
  one-line reply and no LLM runs. Admins are never capped, but their usage is recorded.
  `/usage_reset <id>` (admin) gives one user their cap back for today through
  `UsageBudgetService.resetUser`: the day's rows are flagged `budgetWaived`, which stops
  them counting against the cap while they stay in every usage report. A `modelPricing`
  entry may set `budgetMultiplier`, which scales that model's cost for the cap only (a model
  paid for with free credit); `/usage` and the group spend steps keep the official price, so
  the cap's refusal line and `/usage_reset` quote cap amounts, which can differ from `/usage`.
- **Group spend steps** (`groupSpendStepUsd`) and **prompt alerts** (`promptAlertTokens`,
  `promptAlertCooldownMinutes`) — `UsageTrackingPlugin` records each `aiUsage` through
  `UsageNoticeService.record`, which returns the notices the row earns. A step crossing is
  read off the group's spend before and after that one row, so a group's rows are stored
  and summed one at a time. The prompt alert compares `openingPromptTokens` — the first
  round's prompt, i.e. the context the reply was asked with, which
  `LLMService.generateWithTools` reports beside the summed usage. `onAIGenerationComplete`
  fires before SEND, so the plugin holds the notices per context and sends them through
  `ConversationMessageSender` in `onMessageComplete`, after the reply.
- **`/compress`** folds the session's live episode window now, keeping the last few
  entries verbatim (`EpisodeCacheManager.compressSession`, the same fold the background
  pass runs). `/compress clear` empties the window and moves the session's context floor
  (`NormalEpisodeService.moveContextFloor`): later episodes never look back past it, which
  their 10-minute lookback would otherwise do.

Usage of research subagents and background jobs (memory extraction, summaries, the
nightly group_day fan-out, proactive analysis) is not recorded in `token_usage`, so caps and
notices cover reply generation and image generation only.

### AI Providers

The provider layer is the `@qqbot/llm` package (`packages/llm/`): the `AIProvider` contract and
capabilities, every vendor's implementation, `AIManager` / `ProviderRegistry` / `ProviderFactory`,
batch submission, and the provider config types with `LLMTarget`. A provider sends exactly the
`messages` (or `systemPrompt` + `prompt`) it is given and normalizes its vendor's wire format —
DeepSeek's DSML tool-call markup, for one, never leaves the DeepSeek providers. Choosing a provider
(`ProviderRouter`, `ProviderSelector`, `LLMService` fallback), assembling the prompt and handling the
reply stay in the bot. The bot builds `AIManager` in `ai/createAIManager.ts` and registers it in
`core/wiring.ts`.

DeepSeek models are served by three providers: `deepseek` (DeepSeek's own API), `sail` (Sail
Research) and `deepinfra` (DeepInfra). They share `DeepSeekChatProvider`, which holds the model's
contract: `reasoning_content` replayed on every assistant turn, DSML tool calls, folding of tool
rounds another provider served, the reasoning-level mapping and the truncation error. Each subclass
declares only its host's wire: the output-cap field (`max_tokens`, or Sail's
`max_completion_tokens`), which sampling fields the host accepts, and where its usage reports cache
hits. The request body and response parsing are public (`buildChatCompletionBody` /
`parseChatCompletion`) so `DeepInfraBatchAdapter` sends batch lines identical to live requests.

Batch submission is `BatchService` (Anthropic, Gemini, Doubao, DeepInfra, Sail). For DeepSeek V4.1
Flash, `cheapestProvider()` picks the first configured host in `CHEAPEST_BATCH_PROVIDERS` (Sail,
then DeepInfra). Sail batches only the Responses API: requests go inline in `POST /v1/batches`, run
on the Flex tier, and come back inline — `SailProvider.buildResponsesBody` / `parseResponsesBody`
handle that shape, single-turn only. DeepInfra's batch is the OpenAI files + batches API: a JSONL
file uploaded to `/files`, one model per file, `POST /batches`, results read back from the output
and error files.

Multi-provider support is handled by `AIManager` + `ProviderRouter`:

- OpenAI / OpenAI-compatible
- Anthropic (Claude)
- DeepSeek
- Doubao (ByteDance)
- Gemini
- Minimax
- Ollama (local)

`ProviderRouter` resolves a per-request provider from two kinds of trigger words:

- **Name prefix** — a provider name or alias (`claude`, `gpt`, `哈基米`, …) at the **start** of the message, followed by a separator (space, comma, colon).
- **Color nickname** — a color nickname such as `橙色高手` / `紫色高手`, matched **anywhere** in the message.

Nicknames are tried before prefixes, and longer nicknames before shorter ones, so `橙色高手` is never shadowed by the bare `高手`. The bare `高手` is the default nickname: it triggers a reply but names no provider, so the request falls back to the default LLM and is not treated as an explicit user choice. A name or nickname whose provider is not registered does not route; the request goes to the default LLM.

Routing only picks the provider — it never rewrites the message. The LLM receives what the user typed, trigger word included, and the QQ scene prompts (`SceneProducer`, `{{botProviderNicknames}}`) render the nickname table from `ProviderRouter.getNicknameAliasMap()` so the model knows every nickname is a way of calling it and which provider each color picks. The bare default nickname is listed with the configured `messageTrigger.wakeWords`.

#### LLM targets

An LLM is addressed as an `LLMTarget` — `{ provider, model? }` — never as a provider name with a model passed separately: a model name means nothing to another provider, so the two travel as one value through every route. An omitted model is the provider's own configured model (`ai.providers.<name>.model`); `LLMService` makes it concrete when it resolves the route, and that concrete target is what the prompt's model identity, the usage record and the card footer report. Call options carry no `model` (`LLMCallOptions` omits it).

**Card footer attribution.** The footer ("🤖 AI Assistant · <model>") names the provider and model that wrote the reply, as one `ConcreteLLMTarget` (`Required<LLMTarget>`) that every card API takes as a required argument — `CardRenderer.render`, `CardRenderingService`, `CardRenderingHelper`, `AIService.processReplyMaybeCard`. It is never rebuilt from provider config. `LLMService` reports it per round through `onProviderResolved`, and each caller carries the result of its own generation: the reply pipeline's `ctx.actualTarget`, the `activeTarget` hook metadata that `send_card` reads (recorded by `recordActiveTarget`), `ProactiveReply.servedBy`, and `SubAgentRun.servedBy`. When no model served a text (LLMService's canned "no provider" reply) it is not rendered as a card. Cards the bot builds itself (`/help`, dedup report, file preview) use `CardRenderingService.defaultAttribution()`: the default LLM target on its model. A provider's `getDefaultModel()` is required on `LLMCapability` and returns the same model the provider calls when no model is named.

`LLMService` resolves a call's route in one place (`resolveRoute`): an explicit target, else the session's override (`ProviderSelector.getSessionOverride`, which returns only an override the session set — never the default), else the default LLM (`AIManager.getDefaultLLM`). Where the route ends up on a different provider than the one requested, the requested model is dropped with it:

- **Routing by name** — a provider prefix or color nickname routes to `{ provider }`, the provider on its own model. So the default can be a cheaper model of the same provider (`"llm": { "provider": "anthropic", "model": "claude-haiku-5-5" }`) while `claude,` / `橙色高手` still reach the model configured on `ai.providers.anthropic`.
- **Health swap** — an unhealthy session/default provider is swapped to the first healthy provider in `fallbackOrder`, on that provider's own model. An explicit target is attempted even when marked unhealthy. The swap is temporary: `HealthCheckManager` re-probes every unhealthy provider (with `force`) each `ai.llmFallback.recoveryProbeIntervalMs` (default 5 minutes) until a probe succeeds, and the default route is used again from then on. TTS providers get the same recovery probe.
- **Unavailable target** — a target whose provider is not registered falls back to the default LLM.
- **Fallback** — each alternative runs on its own model. In a tool loop, a round served by a fallback provider moves the rest of the loop to it, again on its own model.

The reply pipeline resolves the answering target once, in `ProviderSelectionStage` (after the image hand-off), and the prompt, the effort decision and the generation all use it. Task LLMs (`ai.taskProviders.*`, `plugins.memory.extract`, `plugins.proactiveConversation.analysis`, `persona.reflection.llm`, sub-agent presets' `llm`) are targets too; an unset task target runs on the default LLM. `Config` rejects a bare provider string where a target belongs, at startup.

`/provider switch <capability> <provider> [model]` sets a group's persisted override in a group and the global default in a private chat; only `llm` takes a model. `/provider reset <capability>` clears the group override, or restores the configured global default.

### Reasoning effort

The pipeline speaks one provider-neutral scale (`ReasoningEffort`: `none | minimal | low | medium | high`). Each provider maps it onto the values its own API — and sometimes the target model — accepts, because the sets differ and an unsupported value is a 400. This bites hardest on fallback, where a request built for one provider is replayed on another with the same effort. Gemini and OpenAI keep a per-model table of accepted levels (`GeminiProvider.MODEL_THINKING_LEVELS`, from Google's thinking docs; `OPENAI_MODEL_REASONING_EFFORTS`, checked against the API by a network test — GPT-6.1 Sol, GPT-6.2 Sol and GPT-6 Astra take no `none`) and send the requested level or the nearest accepted one above it (`pickAcceptedReasoningLevel`). A model missing from its table runs at its own default, with a warning. DeepSeek (all three hosts, since the levels are the model's) and Groq map to their documented values (Groq per model family: non-reasoning models get no parameter at all), Anthropic maps `minimal` to `low`, and SiliconFlow sends nothing, since its only values are `high` / `max`.

Every call through `LLMService` states its effort — `LLMCallOptions` / `ToolUseCallOptions` make `reasoningEffort` required, because a call that leaves it out runs at the vendor's default, the most expensive setting on thinking models (DeepSeek: `high`). Tasks that only transform or classify text (classifiers, search decisions, image prompts, image description) ask for `none`. Summaries, proactive-join analysis, schedule parsing, subagents, agenda runs and the group-day report tasks ask for `low`. Memory extraction and consolidation and persona reflection ask for `medium`. Replies, the reply pipeline and proactive replies alike, take `ai.chat.*` (`Config.getChatReasoningEfforts`). A subagent's effort is part of its config: `low` unless the preset or the spawner sets it.

#### Output budgets

A call does not size its own output budget. Reasoning is charged against the same cap, so a budget sized for the visible answer ends in `finish_reason=length` with no content. `clampMaxTokens` resolves an unset budget to the provider's ceiling: 50k, or 20k (`PREMIUM_MAX_TOKENS_CEILING`) for OpenAI. Every provider sends that number, so output is always bounded. A provider whose API or rate makes the default too large passes a lower ceiling, and config `maxTokens` still overrides per provider but is left unset. Anthropic (messages and batches) has no policy ceiling: it asks for the model's own output limit, read once per model from the Models API (`AnthropicModelCatalog`, `GET /v1/models/{id}` → `max_tokens`, 128K on current models). The same record's `capabilities.thinking.types` decides how reasoning effort `none` turns thinking off: `{type:'disabled'}`, `{type:'between_tools'}` (Claude Sonnet 5.5), or, on a model that accepts neither (Claude Opus 5.5), adaptive thinking at effort `low`.

### Introspection per provider

Some prompt material is the bot's introspection: the persona blocks (`<persona_identity>` / `<persona_boundaries>`, `<mind_state>` / `<tone_state>` / `<persona_insight>` / `<relationship_state>`), the `[SUBTEXT:]` instruction, the subtext appended to `<recent_actions>` lines, a bot turn's recorded reasoning replayed into history (on `reasoning_content`, folded into a `<thought>` block for providers without a native channel), and the base-system text that explains those blocks and the reasoning channel. A provider declares `acceptsIntrospection` (`@qqbot/llm`, default `true`). Anthropic declares `false`: its classifier refuses prompts that replay a model's reasoning or ask for private notes in the reply (`stop_reason=refusal`, `category=reasoning_extraction`), and that category has no server-side fallback.

The decision is made once per turn, from the answering provider. `ProviderSelectionStage` sets `ReplyPipelineContext.introspection`. Without it, `PromptInjectionRegistry` skips every producer marked `introspective` (all persona producers), `BaselineProducer` renders `base.system` with the `{{#if introspection}}` sections left out, `<recent_actions>` shows the facts without the subtext, and the assembler attaches no history reasoning. `ProactiveReplyGenerationService` decides the same way from its resolved provider. Each provider therefore always gets the same fixed prefix, so its prompt cache stays stable. Switching between providers changes the prefix, but their caches never shared it.

The call carries `introspection` (`IntrospectionOptions`) into `LLMService`, which enforces it for whichever provider actually runs. A prompt assembled with introspection is never handed to a provider that refuses it: `getAlternativeProviderNames` leaves those providers out of every fallback, `GenerationStage`'s included. At the provider boundary, a provider that refuses introspection, or a call without it, gets no text reasoning on any assistant turn that has no tool calls. That covers the turn held for the `end_turn` question inside a tool loop. Tool-calling turns keep theirs: Anthropic replays them as signed thinking blocks.

### Failed calls: retry or fallback

`LLMService` accepts every provider completion through one check: a completion with neither text nor tool calls is a failed call (`EmptyCompletionError`) — no caller asks for an empty answer, and a reply stays silent only through `end_turn`. The same check covers an `end_turn`-only completion in a turn that has produced no user-visible content (see [Turn termination](#turn-termination)): it is reported as an empty completion rather than read as a deliberate silent finish. What happens next depends on whether the failure is silent:

- **Retry on the same provider, then fall back** — a silent empty completion (the provider reported success), 429 / 5xx, and socket-level blips (`isTransientLLMError`).
- **Fall back directly** — an error the provider stated, such as "no content (finish_reason=length)" or a 4xx. Trying the same request again would fail the same way.
- **Neither: a refusal** — `ProviderRefusalError` (`@qqbot/llm`): Anthropic `stop_reason=refusal` with its `stop_details` category and explanation, Gemini `finishReason` `SAFETY` / `PROHIBITED_CONTENT` / `BLOCKLIST` / `SPII` / `IMAGE_SAFETY`. The provider answered; the answer is no. It is not transient, it does not mark the provider unhealthy (it marks it healthy), and neither `LLMService` nor `GenerationStage` hands the request to another provider — that would put a different model's reply under the one the user asked for. The reply pipeline tells the chat which model declined, the category, and the explanation. That notice, like any reply-failure notice, carries `ReplyMetadata.failureNotice` and is not persisted as a bot turn (database or RAG): replayed as an assistant turn, a refusal's explanation reads as the model's own words and primes the next request toward the same refusal.

A provider reads its own stop reason, so an empty completion that reaches `LLMService` is one the provider could not explain. Partial content under a length stop is returned. A refusal fails even with text: a safety classifier halted the output, so whatever text came back is a fragment cut mid-sentence; the provider logs that fragment, the category and `recommended_model`, and throws rather than let the fragment be sent as a reply.

Anthropic recovers its own classifier declines: every request carries `fallbacks: "default"` (beta `server-side-fallback-2026-07-01`), so the API re-runs a declined request inside the same call on the model it recommends for that category (Opus 5.5 → Opus 5 / Opus 4.8, Sonnet 5.5 → Sonnet 5). The provider returns only what the serving model wrote (blocks after the last `fallback` block), logs the switch, and reports the serving model as `resolvedModel`. Categories with no server-side fallback (`reasoning_extraction`, and `bio` / `general_harms` on Sonnet 5.5) still arrive as a refusal.

Fallback tries the other registered, healthy providers in `ai.llmFallback.fallbackOrder` order (unlisted ones last), each on its own model (see [LLM targets](#llm-targets)). Each tool round is one `generate` call, so a round that fails is re-run alone and the tools from earlier rounds do not run again.

## Tool System

### Overview

LLM-callable tools are defined via the `@Tool()` decorator in `src/tools/executors/`. The `ToolManager` auto-registers all decorated tools at startup using lazy executor instantiation.

### Tool Definition

```typescript
@Tool({
  name: 'search',
  description: 'Search the web for information',
  executor: 'SearchExecutor',
  visibility: ['reply', 'subagent'],
  parameters: { ... },
})
@injectable()
export class SearchExecutor implements ToolExecutor {
  async execute(call: ToolCall, context: ToolExecutionContext): Promise<ToolResult> {
    // ...
  }
}
```

### Execution deadline (`ToolSpec.timeoutMs`)

How long a tool may run is a property of the tool, not of the framework. A tool
that is a local store read or one bounded HTTP call says nothing and gets
`DEFAULT_TOOL_TIMEOUT_MS` (10s); a tool that is slower by construction — a
Puppeteer render, a media download, an LLM pass, a batch job — declares its own
`timeoutMs` above whatever its internals already allow, so the two limits do not
race and the clearer error wins.

`ToolManager.execute` and the `execute_code` sandbox both enforce it through
`runWithToolDeadline`, which aborts via `ToolExecutionContext.signal`. Timers
bound asynchronous waits; they cannot interrupt a synchronous loop on the same
thread.

### Where a tool result goes

A tool's result has one destination: the tool message of the LLM loop that issued
the call. `LLMService.generateWithTools` awaits every call of a round before the
next provider request, so a slow tool keeps its reply thread waiting and the model
answers from the real outcome — the reply then leaves through the normal
PREPARE / SEND stages. No tool posts its result to the conversation on its own.

The pipeline itself sets no deadline on that wait; the only limits are the
provider request timeout and the tool's own `timeoutMs`. A tool that takes
minutes by construction (`generate_image`, `research` beyond a single URL,
`bilibili action=analyze`) declares a budget that fits and says in its
description roughly how long it takes, so the model sends a heads-up with
`send_message` first (see [Reply delivery contract](#reply-delivery-contract)).

A tool may still deliver its *product* directly when the product is not text the
model reasons over — `generate_image` sends the picture and returns a confirmation
the model captions. `delegate_agent_task` is the deliberate exception: a local
agent runs for minutes to tens of minutes and reports to the conversation itself,
so it returns once the task is queued.

### Visibility Scopes

| Scope | Where the tool is available |
|-------|-----------------------------|
| `reply` | Main reply generation loop |
| `subagent` | Sub-agent spawned by the bot |
| `internal` | Internal system use only |
| `agent` | A local coding agent (claude / codex / dsh CLI) over the coding-agent MCP server, run in the requesting conversation's scope. Only tools that need no reply turn; `adminOnly` tools never qualify |

### ToolManager

- `autoRegisterTools()`: Discovers all `@Tool()` decorated classes and registers them
- `executeTool(call, context, hookManager)`: Execute a tool, firing `onToolBeforeExecute` / `onToolExecuted` hooks
- Executors are created on-demand via DI (`tsyringe`)

### Service-dependency gate (`ToolSpec.available`)

A tool backed by an external service declares a cheap synchronous predicate:

```typescript
available: () => ttsManager.isProviderUsable('fish-audio')
```

`getToolsByScope()` evaluates it before any scope/admin check (so an unavailable
tool disappears from every scope, including the `execute_code` sandbox catalog),
and a predicate that throws hides only its own tool. Because it is re-evaluated
per catalog build, recovery re-adds the tool with no bookkeeping.

Registration then means "this is configured", and the predicate means "this
works right now" — the alternative, re-registering on each health transition,
turns the catalog into a cache of health that can go stale in either direction.
`ToolManager` has no `unregisterTool` for exactly this reason. The predicate must
read a cached flag (e.g. `HealthCheckManager.isServiceHealthySync`), never probe.

First consumer: `speak` (TTS backend health). Other candidates when their
services get a sync health flag: `generate_image`, `research` / `search`,
`analyze_video`, `query_database`.

### Plugin-registered tools

A plugin can register a `ToolSpec` + executor pair directly (`toolManager.registerTool` / `registerExecutor`) instead of using the `@Tool()` decorator. Use this when the tool must not exist unless the plugin is enabled in config, or when its description depends on runtime state the decorator cannot see (`SqlQueryPlugin` embeds the live table list).

Registration belongs in `onEnable()` (and its removal in `onDisable()`), like any other in-memory registration. smoke-test enables plugins exactly as configured, so it validates what `onEnable` registers.

## Memory System

### Three-tier memory model

The bot maintains three distinct memory stores that divide responsibility by writer, scope, and lifetime.

| Piece | Writer | Scope | Lifetime | Purpose |
|---|---|---|---|---|
| `AuditEventStore` (audit log) | Bot auto-hooks (`onMessageComplete` for reply/silence, `onToolExecuted` for tool calls) | Per-session | ~45min in-mem, time-pruned only (no item cap) | Factual "what I just did" ledger — reply / silence / tool actions |
| `memory/` module / `memory_note` tool | People (manual.txt) and LLM (extraction + explicit tool) | Per group / per user | Long-term (manual files + `memory_facts` rows) | Who the user IS / their preferences / group rules |
| `SessionMemoStore` / `session_memo` tool | LLM (via tool at reply stage) | Per-session | TTL or pinned; persisted to SQLite when available, in-memory otherwise | What the bot chose to remember for the next few turns/sessions (positions, temporary agreements, upcoming events) |

These three pieces are rendered into the final user message in this order: `<memory_context>` → `<rag_context>` → `<glossary>` → persona state blocks → `<session_memo>` → `<recent_actions>` → `<current_query>`. The ordering places long-term context first so the model has stable background before reading volatile items, then self-chosen short-term notes directly above recent actions, and the current query last so it is closest to the generation boundary.

### Module layout

`src/memory/` is layered; each directory depends only on the ones listed before it:

| Directory | Holds |
|---|---|
| `model/` | Scope rules and constants; no I/O |
| `storage/` | `MemoryFactStore` (the `memory_facts` rows and the only writer of them), `MemoryIndex` (Qdrant), `ManualMemoryStore` and the manual.txt format, `MemoryIndexSync` (keeps the index equal to both sources) |
| `llm/` | What memory's LLM jobs share: the JSON call and its timeout, validation of fact drafts from model output, prompt fragments |
| `consolidation/` | Candidate facts → operations on a slot: `MemoryConsolidationService`, operation parsing |
| `review/` | Due facts → keep / retire / merge: `MemoryReviewService`, due rules and decision parsing |
| `extraction/` | Chat → candidate facts, handed to consolidation: `MemoryExtractService`, the group_day task, the `memory_note` buffer |
| `retrieval/` | Reads: `MemoryRetrievalService` (reply, `get_memory`, `search_memory`), scoring, slot rendering, `<memory_context>` formatting |

### Sources of truth

Long-term memory has two layers, each with one source of truth:

| Layer | Source of truth | Written by | Reaches a reply |
|---|---|---|---|
| manual | `data/memory/{groupId}/{userId\|_global_}/manual.txt` (`ManualMemoryStore`) | people (webui or an editor); never an LLM | like auto; ranks as fully confirmed, is listed ahead of automatic facts and wins any conflict |
| auto | `memory_facts` rows (`MemoryFactStore`) | consolidation and review | always-include scopes in full, the rest by vector search |

Manual and automatic memory differ only in priority. Both reach a reply the same way, and consolidation and review resolve a conflict between them in favour of the manual line, so an automatic fact that contradicts one does not survive to be retrieved without it.

A manual file is `[scope]` headers followed by one fact per line. The unit is the line: splitting on punctuation cut names and versions such as `M.C.G.A.` or `Qwen3.5` into fragments.

The Qdrant collection `memory_{groupId}` (`MemoryIndex`) is derived from the active `memory_facts` rows and the manual lines, and never read as content. An automatic point's id is its row's id (a UUID, which Qdrant keeps as is), so search hits and hit counts map straight back to rows; a manual point's id is a UUID v5 of its slot, scope and text, so an unchanged line keeps its point and an edited line is a new one. The payload's `source` (`auto` / `manual`) tells them apart. Every row write goes through `MemoryFactStore`, which updates the row and then the index; an index failure leaves the row in place. Manual files change outside the bot's write path, so `MemoryIndexSync` watches the memory directory (started in the connect phase of `startApp`) and reconciles a slot's manual points once its file settles; a webui save goes the same way. `MemoryIndexSync.reindexGroup` makes a collection hold exactly both sources, at startup, daily, on `/memory_sync` and in `bun run memory reindex`.

### Facts

A fact has a `scope` (`core_scope` or `core_scope:subtag`; group memory: topic / rule / event / context, member memory: identity / preference / opinion / relationship / behavior / instruction), a `durability` (`stable` or `transient`) and a `status`. It leaves `active` without being deleted: `superseded` when newer information replaced or contradicted it (`supersededBy` names the replacement), `retired` when a review judged it temporary. Signals: `confirmCount` / `lastConfirmedAt` (a later extraction restated it), `hitCount` / `lastHitAt` (vector search put it into a reply), `reviewedAt`.

### Writing: consolidation

Extraction produces candidate facts per slot. A consolidation job (`MemoryConsolidationService.prepareSlot` / `applySlotAnswer`) shows the model the slot's active facts numbered, its manual facts read-only and the candidates, and applies the operations it answers with: `add`, `confirm` (a restatement: bumps `confirmCount`), `update` (one or more facts replaced by a corrected or merged one) and `delete` (contradicted). Operations are validated against the numbered facts and the slot's allowed scopes; nothing rewrites the slot wholesale. The manual facts win: a candidate that repeats or contradicts one is dropped, and an existing fact that contradicts one is corrected or deleted, as is one a manual line already covers, whether or not a candidate touched it.

Every writer goes through it: the daily `memory` task of the `group_day` fan-out (yesterday's day log with the extraction task appended), `memory_note`, MemoryTrigger, `/memory_edit`, `/memory_deep`, avatar extraction and `bun run memory backfill`. The prompt is written when the job is submitted and the answer applied when it returns; an operation naming a fact that changed in between is rejected, and a fact an operation adds takes an id derived from the job, so applying the same answer twice adds it once.

### Batch jobs

No memory code calls a model in realtime. Every memory LLM call — extraction, consolidation, review — is a row in `memory_batch_jobs` driven by `MemoryBatchQueue` (`src/memory/batch/`) through a provider batch API: `BatchService.cheapestProvider()`, Sail (Flex tier) before DeepInfra, both running DeepSeek V4.1 Flash. The row is the job's whole state, so a restart resumes it. `MemoryPlugin` ticks the queue every minute: collect finished batches (an answer is stored the moment it is fetched, since Sail may expire results minutes after first delivery), apply the fetched answers, then submit the queued jobs once the oldest has waited two minutes. An extraction answer spawns one consolidation per slot it names. A slot has at most one consolidation or review in flight, and queued consolidations of a slot are merged into one at submission. A failed request (error, expiry, unreadable answer, a batch still running after 48 hours) is queued again once and then dropped; there is no realtime fallback. Each fetched request is recorded in `token_usage` with `batch` set and priced from `ai.batchPricing[provider][model]`. Only the bot process ticks the queue: the CLI only adds jobs. Callers that answer a user (MemoryTrigger, `/memory_edit`, `/memory_deep`) wait on the job's in-process `settled` promise, so a restart in between loses that notice but not the write.

### Review

Daily, `MemoryPlugin` queues a review job for every slot holding facts unconfirmed and unreviewed past their durability's threshold (`memory.review`: transient 30 days, stable 180). The model sees the slot with those facts marked, and the slot's manual facts as the authority, and decides per fact: keep (long-lived), retire (it only held at the time, or a manual line contradicts or covers it) or merge with a fact saying the same thing. Retiring changes the status; the row stays. The same daily job reconciles each group's index.

### Reading

`MemoryRetrievalService.getMemoryForReply(groupId, userId, message)` returns the group's and the speaker's slot text: the manual and automatic facts in `memory.filter.alwaysIncludeScopes` (default instruction and rule), and the manual and automatic facts a vector search finds relevant to the message, ranked together. A searched automatic fact's final score is similarity × recency (transient facts decay from their last confirmation, stable ones do not) × a capped confirmation weight (`memory.scoring`); a manual line never decays and takes the full cap. Either must clear `memory.filter.minRelevanceScore`. The manual facts that make it are rendered first, marked as winning any conflict. Without RAG every fact is included. A private chat has no group, so `getMemoryForPrivateReply(userId, message)` reads the person's own memory from every group they have it in, selected the same way, with a fact kept in several groups appearing once; no group's own memory (rules, context) goes into a private chat. `get_memory` returns a whole slot; `search_memory` searches the group's manual and automatic facts the same way.

### Offline maintenance

`bun run memory <migrate|reindex|review|eval|backfill|stats>` (`src/cli/memory.ts`) runs the same services locally. It builds only `bootstrapCore` and the database, never `startApp`, so a long run does not fire the agenda next to the live bot. `review` and `backfill` only queue batch jobs, which the running bot submits and applies; `migrate --dry-run` runs its one batch in the foreground. `eval` prints a query's hits with similarity and final score, for tuning the threshold.

The webui memory page shows each layer from its source: `manual.txt` (editable) and every fact with its signals, where a fact can be corrected or deleted.

## Fan-out

`src/fanout/` runs several tasks on one shared context. `core/` holds the framework (`BaseFanout`, `SharedPrefixRunner`, `FanoutManager`, types); `contexts/` holds one directory per concrete shared context (`contexts/groupDay/`). DeepSeek's prefix cache compares the request from its first byte, and the tool list and `response_format` are rendered ahead of the messages, so tasks only share a cache when the whole envelope matches: provider, model, system prompt, tool list, JSON mode. The module is built so a task cannot change the envelope.

- **`BaseFanout<C>`** — the base class. A subclass is a `@singleton()` class that passes `FanoutServices` (LLM, tools, hooks, prompts, config — everything the base needs, one injected dependency) to `super` and injects only what its own context needs. It supplies `name`, `systemTemplate`, `resolveModel()` and `buildContext(target)` (the context object plus the rendered prefix). The base owns the task registry, one run per target at a time, the envelope (system prompt, and the name-sorted union of the selected tasks' tools) and the synthetic `HookContext` tools run under (the bot itself, in the target chat).
- **`FanoutTask<C, P>`** — `mode: 'live'` or `'deferred'`. A live task names the tools it may call, parses its own params, returns a suffix and handles the output. The model sees the union of the live tasks' tools; a call to a tool outside the task's own list is refused at execution time, since trimming the list per task would change the envelope. No task uses JSON mode; structured output is JSON in text. A deferred task does not run in the run: it receives the single-turn request it would have made (the run's system prompt; the prefix followed by its suffix) and runs it its own way — the `memory` task queues it as a memory batch job. It has no tools and does not touch the envelope; its report status is `deferred`.
- **`SharedPrefixRunner`** — runs tasks in name order. The first task runs alone until its first LLM round returns (that request writes the cache), then the rest start concurrently. Each task logs `fanout=… task=… promptTokens=… cachedPromptTokens=…`.
- **Registration** — `contexts/index.ts` lists every concrete fan-out (`FANOUT_CONTEXTS`). Each is a class-keyed DI singleton, and `FanoutManager` resolves every class in the list itself, the way ToolManager and CommandManager resolve their members, so nothing registers them. Triggers look a fan-out up by name through the manager; task owners resolve the class from DI (`getContainer().resolve(GroupDayFanout)`) and get the same instance.
- **Triggers** — the agenda action `fanout` (`参数: {"fanout": "group_day", "tasks": {"report": {}, "comic": {"presets": […]}, "mines": {"count": 3}, "memory": {}}}`), and `/group_report`, which runs the report task alone.

`group_day` (`GroupDayFanout`) is yesterday's chat in one group: `prompts/fanout/group_day/context.txt` renders the group name, date, code-computed stats and the day's log (`[HH:MM] nickname(userId): content`, bot replies excluded, 200-character cut, at most 2000 messages). Its LLM is the target `ai.taskProviders.groupDay`. Tasks: `report` (GroupReportPlugin — semantic JSON only; every count on the card comes from the stats), `comic` (GroupReportPlugin — calls `generate_image`), `mines` (GroupReportPlugin — picks keywords verbatim from the log and plants one-shot `onMessage` items, each checked against the day's messages), `memory` (MemoryPlugin). Plugins register their tasks in `onEnable` and drop them in `onDisable`. Prompts mirror the code: a fan-out's shared `system.txt` / `context.txt` sit in `prompts/fanout/<context>/`, and each task's suffix in `tasks/<task name>.txt`.

## Database Layer

### Overview

`DatabaseManager` creates and manages a single database adapter based on config. Two adapter types are supported.

### Adapters

| Adapter | Backend | Usage |
|---------|---------|-------|
| `SQLiteAdapter` | bun:sqlite | Default, recommended for single-instance |
| `MongoDBAdapter` | MongoDB | For distributed or multi-instance deployments |

### Initialization

```
DatabaseManager.initialize(config)
  → creates adapter (SQLiteAdapter or MongoDBAdapter)
  → adapter.connect()
  → adapter.migrate()    ← runs schema migrations automatically
```

The Agent Cluster requires SQLite — it uses the raw `bun:sqlite` `Database` handle directly for SQLite-specific operations.

### Ad-hoc read-only SQL (`SqlQueryPlugin`)

`src/plugins/plugins/SqlQueryPlugin/` exposes the database to the LLM as the admin-gated `query_database` tool (`action=describe|query`) and to the owner as `/sql`. It requires `database.type = "sqlite"` and stays inactive otherwise.

Three properties define the design:

| Concern | Mechanism |
|---|---|
| Writes | The connection is opened `readonly: true` — SQLite refuses writes itself, no statement blacklist is trusted for this |
| Runaway queries | Each statement runs in a throwaway `bun -e` child process, killed with `SIGKILL` past `timeoutMs`. bun:sqlite steps synchronously and exposes no `sqlite3_interrupt`, so an in-process query could not be cancelled and would hold the event loop |
| Statement shape | `validateSql.ts` masks literals/comments, then requires exactly one `SELECT` / `WITH` / `EXPLAIN`. This is not the write guard — it exists because a read-only connection still accepts `ATTACH`/`PRAGMA`, and because `sqlite3_prepare` silently drops everything after the first statement |

Schema introspection travels through the same read-only runner (`SELECT`s over `sqlite_master` / `pragma_table_info`), so there is no second, more-privileged path into the database.

## Coding Agent Service

The coding agent runs one-off development tasks requested from chat (`/claude …`, `/codex …`, `/dsh …`) and by agenda todo workers. The commands are the same command: one `CodingAgentPlugin` registers a command per executor, and all of them share the subcommands, the project registry, the task prompt templates (`prompts/coding-agent/`), the per-project serial queue, the MCP callback server and result delivery. They differ only in which CLI executes the task.

It is split along the package boundary: what launches and tracks a CLI process (`CodingAgentTaskManager`, `executors/`, `CodingAgentTaskStore`, `ProjectRegistry`, the stream parsers in `cli/`) is in `packages/agent-cluster/src/`; what talks to the chat (`CodingAgentService`, `CodingAgentMcpServer`, `AgentDelivery`, `AgentToolBridge`, `CodingAgentPlugin`, `CodingAgentAPIBackend`) is in `packages/bot/src/integrations/agent-cluster/`. The task manager renders prompts through a `TaskPromptTemplates` interface that the bot's `PromptManager` satisfies.

| Component | Responsibility |
|-----------|---------------|
| `CodingAgentService` | Entry point: trigger / cancel / status, delivers results to the requester |
| `CodingAgentTaskManager` | Task records, per-project queue (serial per working tree, across executors), prompt rendering, process lifecycle |
| `executors/` | `ClaudeExecutor` / `CodexExecutor` / `DshExecutor` — translate a task into a CLI invocation, including how that CLI is pointed at the MCP server with `X-Task-Id` |
| `CodingAgentMcpServer` | `bot_*` tools the running CLI calls back (see MCP Surfaces) |

Adding an executor means adding its name to `AGENT_EXECUTOR_NAMES` and an `AgentExecutor` implementation; the command, queue and prompt come with it. An executor supplies its model catalog (`listModels`: codex reads `codex debug models`; claude and dsh, whose CLIs expose no catalog to query, offer their own known ids plus `executors.<name>.models`) and recovers the final answer from stdout (`finalMessage`; claude runs in `stream-json` and dsh writes `--json` run events, so neither is silent while it works).

- **Run options** — `/codex --model <id> --effort <level> …` (also `-m` / `-e` / `--model=`). Explicit options are checked against the catalog before the task is created; a typo or an effort the model does not support is refused with the valid values. `/codex models` lists them.
- **Progress** — the agent's `bot_notify_task` `started` / `progress` reports are relayed to the requester's chat as they arrive. A `completed` / `failed` report does not change the task: the process exit is the only thing that finalizes it. The shared `prompts/coding-agent/progress-protocol.md` tells every task template when to report.
- **Watchdog** — any stdout/stderr output or MCP request carrying the task's `X-Task-Id` counts as activity. A task silent for `idleTimeout` (default 15m) or running past `timeout` (default 3h) is killed (SIGTERM, then SIGKILL) and reported as failed with the reason. Unlike the cluster there is no nudge step: the CLIs have no inbound channel to receive one.
- **History** — every message the service sends (progress, results, the agent's messages, cards and files) goes through `AgentDelivery` and is written to the session history, so the chat LLM sees what an agent reported.
- **Workspace tasks** — `taskType: 'workspace'` does whatever was asked from chat — research, a web page, a script, a document — without touching a project. `/claude <task>` / `/codex <task>` / `/dsh <task>` and the `delegate_agent_task` tool create one; only an explicit `@project` makes a `dev` task inside that repository. Each runs in its own `<YYYY-MM-DD>-<request slug>` directory under `workspaceRoot` (default `<tmpdir>/qqbot-agent-workspaces`, deliberately outside any repository because the CLIs load `CLAUDE.md` / `AGENTS.md` from parent directories), which outlives the task: the request and a running record of how it ended are written to `TASK.md` in it (`taskWorkspace.ts`). It uses `prompts/coding-agent/task.workspace.md`, and all of them share one serial queue because they spend the same subscription quota. codex gets `-c web_search="live"`; `codex exec` has no web search otherwise.
- **Task records** — every task, workspace or not, gets a record directory written synchronously by `CodingAgentTaskStore`: `TASK.md` for a person, `task.json` for the WebUI's list and detail views, `events.jsonl` for its timeline, and `stdout.log` / `stderr.log` for the raw transcript. A workspace task's record directory *is* its working directory, so the agent's output and the record sit together and nothing needs archiving; a dev task's record sits beside the workspace tasks instead, because writing logs into someone's repository is not an option. Files rather than database rows, like tickets: the volume is a handful a day, the access pattern is "newest first" and "by id" with no joins, and an operator can read the whole thing in Finder. `CodingAgentAPIBackend` serves them to the WebUI at `/api/agents/*` (status, task list, one task, its timeline, its transcript, cancel); it is read-only over the tasks — dispatch stays in chat, because only the chat knows where a result should go back to.
- **Delegation from chat** — the `delegate_agent_task` reply tool (`adminOnly`) lets the chat LLM hand a long task to an agent and end its turn; the report and any files arrive later in the same conversation. Opening it to non-admins needs an isolated execution environment first: the agent runs as the operator's account and can read the whole disk, including every credential.
- **What the agent can send** — `bot_send_message`, `bot_send_card` (a card deck rendered like `send_card`) and `bot_send_file` (workspace tasks only — a dev task's directory is a repository, which can hold secrets; the path is resolved through symlinks and must stay in the task directory; `maxFileMB`, default 30) always go to the task's requester — the agent cannot choose a recipient. `bot_command` (restart / deploy / reload) is refused to workspace tasks.
- **Bot tools** — `AgentToolBridge` offers every `agent`-scoped tool (chat history, memory, RAG) over MCP and runs it through `ToolManager.execute` with a synthetic hook context for the requester's conversation (`hooks/syntheticHookContext.ts`, shared with the subagent `ToolRunner`), so an agent only sees the requesting chat's data. Codex authenticates with the ChatGPT login only: `CODEX_API_KEY` / `OPENAI_API_KEY` are removed from its environment (`packages/agent-cluster/src/cli/codexCli.ts`), and its MCP server is registered per process with `-c mcp_servers.…` overrides rather than in `~/.codex/config.toml`. DSH authenticates in the same spirit — the default `executors.dsh.provider` is `deepseek-account`, which spends the DeepSeek Harness Desktop login under `$DSH_HOME` and needs no API key in the bot's environment — and points at the MCP server through a per-task `--patch` overlay instead of a stored profile.

## Cluster System

### Overview

The Agent Cluster (`packages/agent-cluster/src/cluster/`) enables multi-worker parallel task execution. A planner LLM decomposes high-level goals into subtasks; workers execute them concurrently with file-lock coordination via `ContextHub`.

### Key Components

| Component | Responsibility |
|-----------|---------------|
| `ClusterManager` | Top-level orchestrator; initializes all sub-components |
| `ContextHub` | Shared coordination hub — lock manager, event log, message box |
| `WorkerPool` | Spawns and manages worker subprocesses |
| `ClusterScheduler` | Assigns tasks to workers; persists task state to SQLite |
| `LockManager` | File-level lock granting/releasing for workers |
| `EventLog` | Append-only event log for cluster activity |

### Worker Backends

Workers are spawned as CLI subprocesses using one of:

| Backend | CLI Tool |
|---------|----------|
| `ClaudeCliBackend` | `claude` (Claude Code CLI) |
| `GeminiCliBackend` | `gemini` (Gemini CLI) |
| `CodexCliBackend` | `codex` (OpenAI Codex CLI) |
| `MinimaxBackend` | Minimax API |

`codex-cli` workers use the ChatGPT login only; API-key variables are stripped at spawn and the credential check (`codex login status`) rejects an API-key login.

### Task Sources

Tasks can be fed from:
- `TodoFileSource`: Reads a todo markdown file
- `QueueSource`: In-memory queue for programmatic task injection

### Worker Protocol

Workers communicate with the hub via MCP tool calls (`hub_claim`, `hub_report`, `hub_sync`, `hub_ask`, `hub_message`, `hub_subscribe`). The hub is exposed as an MCP server (`HubMCPServer`).

## MCP Surfaces

The bot talks MCP on three surfaces — once as a client, twice as a server.

| Surface | Direction | Location | Purpose |
|---|---|---|---|
| `SearxngMcpClient` | Bot is the **client** | `packages/retrieval/src/searxng/mcp/` | Spawns a stdio MCP server (`mcp-searxng`) and calls its `searxng_web_search` tool. This is not a general MCP client — it is one of SearXNG's two transports, the sibling of `SearXNGClient`'s direct HTTP. |
| `HubMCPServer` | Bot is the **server** | `packages/agent-cluster/src/cluster/hub/` | Streamable-HTTP endpoint at `/mcp`, consumed by cluster workers' CLI MCP clients. Caller identity comes from an `X-Worker-Id` header. |
| `CodingAgentMcpServer` | Bot is the **server** | `src/integrations/agent-cluster/` | Streamable-HTTP endpoint at `/mcp` on its own port, consumed by the `claude` / `codex` / `dsh` CLI that `CodingAgentTaskManager` spawns through its executor. Exposes only what the CLI cannot do for itself: `bot_notify_task` / `bot_send_message` (the channel back to the requester) and `bot_info` / `bot_command`. Caller identity comes from an `X-Task-Id` header. |

MCP earns its place only at process boundaries. Inside the bot's own reply
pipeline the `@Tool()` registry is strictly better — same-process calls need no
JSON-RPC hop — so pipeline capability is never exposed as MCP. Both server
surfaces exist because a *foreign* agent runtime (a spawned CLI) needs them.

Neither server authenticates. They bind to the IM host's LAN address because QQ
permits one logged-in host and LAN clients must reach it, and the deployment is
a trusted private network. That assumption is load-bearing: adding capability to
either server widens what any host on that network can do as the bot.

### Search transports

Search, page fetching, reverse image search and RAG are the `@qqbot/retrieval` package
(`packages/retrieval/`), which has no LLM inside: the `search` tool renders results for the model, and proactive replies run the LLM
filter-refine over them.

`SearchService` owns all three search transports and picks one from
`mcp.search.provider` + `mcp.search.mode`: `SerperClient` (provider=serper),
`SearXNGClient` (searxng + direct), or `SearxngMcpClient` (searxng + mcp).
The first two are usable on construction; the MCP one spawns a child process and
performs a handshake, so it is connected separately via
`RetrievalService.connectSearchTransports()` after the DI graph is up. Keeping
the choice in one constructor is deliberate — when the MCP transport was built
outside the service and injected back in, the gate drifted out of sync with the
provider/mode it was supposed to follow.

`ImageSearchService` follows the same provider-order shape for reverse image search
(config key `imageSearch`, SauceNAO today); the `search_image_source` tool turns a URL, an
`<image_segment>` id or the current message's picture into bytes and renders the matches.

There is deliberately no generic MCP-client layer. The tool name, the result
parser, and the `SEARXNG_*` env mapping are all SearXNG-specific, and MCP tools
are never bridged into `ToolManager`, so nothing else in the bot can consume
them. Adding a second MCP server means designing that layer against a real
second use case rather than reusing this one.

## Data Flow

### Incoming Event Flow

```
LLBot Server
    ↓ (WebSocket)
ConnectionManager
    ↓ (raw protocol messages)
Protocol Adapters (Milky, OneBot11, Satori)
    ↓ (normalize to BaseEvent)
EventDeduplicator
    ↓ (deduplicated events)
EventRouter
    ↓ (routed by type)
ConversationManager
    ↓ (per-session dispatch)
MessagePipeline
    ↓ (6-stage lifecycle with HookManager)
PluginManager → Plugins (via hook handlers)
```

### Outgoing API Flow

```
Plugin or System
    ↓ (api.call(action, params))
APIClient.call()
    ↓ (creates APIContext)
APIRouter.getAdapter(context)
    ↓ (selects protocol, stores in context)
ProtocolAdapter.sendAPI(context)
    ↓ (extracts action/params/echo from context)
Connection (WebSocket/HTTP)
    ↓
LLBot Server
    ↓ (response)
ProtocolAdapter
    ↓ (correlate via echo ID in context)
APIClient → caller
```

### AI Reply Flow

```
MessagePipeline (PREPARE stage)
    ↓
ReplySystem
    ↓
AIService.generateReply(hookContext)
    ↓
ReplyPipelineOrchestrator
    ↓  ContextResolutionStage
    ↓  GateCheckStage (onMessageBeforeAI → onAIGenerationStart)
    ↓  HistoryStage
    ↓  ContextEnrichmentStage (memory, retrieval)
    ↓  PromptAssemblyStage
    ↓  ProviderSelectionStage
    ↓  GenerationStage (LLM call + tool loop)
    ↓  ResponseDispatchStage (onAIGenerationComplete)
    ↓
Reply segments → MessagePipeline (SEND stage)
```

## Protocol Support

### Multi-Protocol Design

1. **Milky Protocol** (Primary)
   - Modern protocol design
   - Endpoint: `ws://host:3011/event`

2. **OneBot11 Protocol** (Fallback)
   - Rich ecosystem and community resources
   - Endpoint: `ws://host:3010/event`

3. **Satori Protocol** (Optional)
   - Endpoint: `ws://host:3012/event`

4. **Discord** (Optional)
   - Via `DiscordConnection`

### Event Deduplication

Since all protocols connect to the same LLBot server (same QQ account), events may arrive via multiple protocols simultaneously. `EventDeduplicator` ensures each event is processed only once.

**Deduplication window:** configurable (default 5000ms)
**Event fingerprint:** message ID + timestamp + content hash + event type

## Configuration

### Configuration File Layouts

The bot supports two layouts:

**Single file** (`config.jsonc`):
```jsonc
{
  "protocols": [ ... ],
  "database": { "type": "sqlite", "sqlite": { "path": "./data/db.sqlite" } },
  "bot": { "ownerId": 123456789 },
  "ai": { "defaultProvider": "openai", "providers": { ... } },
  "plugins": { "list": [ { "name": "echo", "enabled": true } ] }
}
```

**Split directory** (`config.d/`):
```
config.d/
├── protocols.jsonc
├── database.jsonc
├── bot.jsonc
├── ai.jsonc
└── plugins.jsonc
```

### Configuration Resolution Order

1. Constructor argument: `new Config('/path/to/config.d')` or `new Config('/path/to/config.jsonc')`
2. `CONFIG_PATH` environment variable (file or directory)
3. `config.d/` directory in project root
4. `config.jsonc` file in project root

### Key Configuration Sections

| Section | Purpose |
|---------|---------|
| `protocols` | Connection URLs and access tokens per protocol |
| `database` | Adapter type (sqlite/mongodb) and connection details |
| `bot` | Owner ID, admin IDs, self ID |
| `ai` | Default providers and API keys |
| `plugins.list` | Enabled plugins and per-plugin config |
| `prompts` | Directory for prompt templates (default: `./prompts`) |
| `memory` | Memory directory and RAG settings |
| `cluster` | Agent cluster configuration |
| `mcp` | MCP server list |

## Error Handling

### Error Types

- **ConfigError**: Configuration loading/validation errors
- **APIError**: API call failures
- **ConnectionError**: Connection-related errors

### Strategy

- **Connection Errors**: Automatic reconnection with exponential backoff
- **API Errors**: Propagated to caller with context
- **Plugin Errors**: Caught and logged; do not crash the bot
- **Pipeline Errors**: Fire `onError` hook; logged with full context
- **Configuration Errors**: Fail fast with clear error messages

## Development Workflow

### Project Structure

```
qqbot/
├── src/
│   ├── __tests__/       # Integration and unit tests
│   ├── agenda/          # Scheduled task execution
│   ├── agent/           # Sub-agent spawning and tool running
│   ├── ai/              # AI service, providers, reply pipeline
│   ├── api/             # Unified API client and routing
│   ├── cli/             # Smoke-test, dev CLI tools
│   ├── cluster/         # Agent cluster (multi-worker coordination)
│   ├── command/         # Command system with permission levels
│   ├── context/         # HookContext builder and message context storage
│   ├── conversation/    # ConversationManager, MessagePipeline, Lifecycle
│   ├── core/            # Bot, Config, ConnectionManager, DI, bootstrap
│   ├── database/        # SQLite and MongoDB adapters
│   ├── events/          # EventRouter, EventDeduplicator, handlers
│   ├── fanout/          # Shared-prefix task runs (BaseFanout, group_day)
│   ├── hooks/           # HookManager and hook types
│   ├── lan/             # LAN relay and local network communication
│   ├── memory/          # Per-user/per-group memory service
│   ├── message/         # MessageBuilder, MessageParser, MessageCache
│   ├── plugins/         # Plugin system, PluginBase, built-in plugins
│   ├── protocol/        # Protocol adapters (Milky, OneBot11, Satori, Discord)
│   ├── services/        # coding agent, card rendering, retrieval, TTS
│   ├── tools/           # Tool system with @Tool() decorator
│   ├── utils/           # Logger, error handling, shared utilities
│   └── index.ts         # Entry point
├── prompts/             # Prompt template directory
├── data/                # Runtime data (memory, SQLite DB)
├── docs/                # Architecture and design documents
├── config.jsonc         # Configuration file (local, not committed)
├── config.example.jsonc # Example configuration
├── tsconfig.json        # TypeScript config
├── package.json         # Dependencies
└── README.md            # Documentation
```

### Development Commands

```bash
# Development with hot reload + WebUI
bun run dev

# Production build and start
bun run build && bun run start

# Type checking
bun run typecheck

# Linting and formatting
bun run lint          # Check for issues
bun run lint:fix      # Auto-fix issues
bun run format        # Format code

# Testing
bun test

# Smoke test (MANDATORY before committing)
bun run smoke-test

# Debug mode with mock message sending
bun run debug
```

### Why smoke-test is Mandatory

`typecheck` and `build` only validate static types. They cannot catch runtime initialization issues such as circular imports causing TDZ errors, DI tokens referenced before registration, or missing DI bindings. The `smoke-test` boots through the same `startApp()` as production without the live connections: it loads the same module graph, enables plugins exactly as configured, waits two seconds for asynchronous startup failures (any unhandled rejection fails it) and then runs the real shutdown sequence.

### Type Safety

The entire codebase uses TypeScript with strict mode enabled:

- All functions and methods are fully typed
- Protocol events and API calls are type-safe
- Plugin interfaces are typed
- Configuration is type-checked via generated types
