// Configuration management - main entry point

import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import type {
  ClusterDaemonSettings,
  CodingAgentConfig,
  ProjectRegistryConfig,
  TicketsConfig,
} from '@qqbot/agent-cluster';
import type { LLMTarget } from '@qqbot/llm';
import type { ImageSearchConfig, MCPConfig, RAGConfig } from '@qqbot/retrieval';
import { ConfigError, getRepoRoot, logger } from '@qqbot/shared';
import { loadConfigAuto } from './loadConfigDir';
// Import all config types
import { type AgendaConfig, type AgendaLlmLimits, DEFAULT_AGENDA_LLM_LIMITS } from './types/agenda';
import {
  type AIConfig,
  type ChatReasoningEfforts,
  type ContextMemoryConfig,
  DEFAULT_CHAT_REASONING_EFFORTS,
  type SessionProviderConfig,
} from './types/ai';
import type { BilibiliConfig, BilibiliLiveConfig } from './types/bilibili';
import type { BotSelfConfig, ClusterClientConfig, FileReadServiceConfig, StaticServerConfig } from './types/bot';
import type { CardRenderConfig } from './types/cardRender';
import type { DatabaseConfig } from './types/database';
import type { DocsPreviewConfig } from './types/docsPreview';
import type { LanRelayConfig } from './types/lanRelay';
import type { LoggingConfig } from './types/logging';
import type { MemoryConfig } from './types/memory';
import type { PluginsConfig } from './types/plugins';
import type { PortraitConfig } from './types/portrait';
import type { PromptsConfig } from './types/prompts';
import type { APIConfig, EventConfig, ProtocolConfig, ProtocolName } from './types/protocol';
import type { TTSConfig } from './types/tts';
import type { VideoKnowledgeConfig } from './types/videoKnowledge';
import type { VKBContextEngineConfig } from './types/vkbContextEngine';

// Re-export runtime/conversation config (merged from former src/config)
export { ConversationConfigService, type SessionType } from '../../conversation/ConversationConfigService';
export { updateEnabledDisabled } from './ConfigUtils';
export { GlobalConfigManager } from './GlobalConfigManager';
export { getSessionId, getSessionType } from './SessionUtils';
// Re-export all types for convenience
export type { AgendaConfig, AgendaLlmLimits } from './types/agenda';
export type {
  AIConfig,
  AutoSwitchConfig,
  ContextMemoryConfig,
  DefaultProvidersConfig,
  ModelPricingEntry,
  SessionProviderConfig,
} from './types/ai';
export type { BilibiliConfig, BilibiliLiveConfig } from './types/bilibili';
export type { BotSelfConfig, StaticServerConfig } from './types/bot';
export type { CardAppearanceMode, CardRenderConfig } from './types/cardRender';
export type { LogLevel } from './types/const';
export type { DatabaseConfig, DatabaseType, MongoDBConfig, SQLiteConfig } from './types/database';
export type { DocsPreviewConfig, DocsPreviewRootConfig } from './types/docsPreview';
export type { LanRelayConfig, LanRelayInstanceRole } from './types/lanRelay';
export type { MemoryConfig } from './types/memory';
export type { PluginsConfig } from './types/plugins';
export type {
  PortraitConfig,
  PortraitDimensionConfig,
  PortraitScoreRule,
} from './types/portrait';
export type { PromptsConfig } from './types/prompts';
export type {
  APIConfig,
  EventDeduplicationConfig,
  ProtocolConfig,
  ProtocolConnectionConfig,
  ProtocolName,
  ReconnectConfig,
} from './types/protocol';
export type { TTSConfig } from './types/tts';
export type { VideoKnowledgeConfig } from './types/videoKnowledge';
export type { VKBContextEngineConfig } from './types/vkbContextEngine';

export interface BotConfig {
  agenda?: AgendaConfig;
  protocols: ProtocolConfig[];
  api: APIConfig;
  events: EventConfig;
  bot: BotSelfConfig;
  plugins: PluginsConfig;
  database: DatabaseConfig;
  ai?: AIConfig;
  contextMemory?: ContextMemoryConfig;
  memory?: MemoryConfig;
  prompts: PromptsConfig;
  tts?: TTSConfig;
  mcp?: MCPConfig;
  rag?: RAGConfig;
  /** Reverse image search (the `search_image_source` tool). */
  imageSearch?: ImageSearchConfig;
  staticServer?: StaticServerConfig;
  fileReadService?: FileReadServiceConfig;
  codingAgent?: CodingAgentConfig;
  videoKnowledge?: VideoKnowledgeConfig;
  vkbContextEngine?: VKBContextEngineConfig;
  projectRegistry?: ProjectRegistryConfig;
  cluster?: Record<string, unknown>;
  /** The cluster daemon's own settings, read by `bun run cluster:start` from this same tree. */
  clusterDaemon?: ClusterDaemonSettings;
  /** A daemon elsewhere; on this host `clusterDaemon` already says where it listens. Without either, every cluster feature answers "not configured". */
  clusterClient?: ClusterClientConfig;
  /**
   * Tickets storage (file-based). When absent, falls back to
   * `<repoRoot>/tickets` for backwards compatibility. See `TicketsConfig`
   * for the full rationale.
   */
  tickets?: TicketsConfig;
  /**
   * WebUI docs preview backend (`/api/docs/*`). When absent, only the three
   * built-in roots (`docs`, `logs`, `data`, `claude-learnings`, `claude-workbook`, `kb-design`, `kb-tasks`) are
   * exposed. See `DocsPreviewConfig` for the full rationale.
   */
  docsPreview?: DocsPreviewConfig;
  /** LAN WebSocket relay (host/client); optional. */
  lanRelay?: LanRelayConfig;
  /** Avatar system (VTubeStudio driver, animation compiler, preview server). */
  avatar?: Record<string, unknown>;
  /** Persona system (state, modulation, reflection — three time scales). */
  persona?: Record<string, unknown>;
  /** Bilibili integration — currently `live` (danmaku listener → avatar bridge). */
  bilibili?: BilibiliConfig;
  /** Logging settings (optional). Currently supports per-message log filtering. */
  logging?: LoggingConfig;
  /** Keyword-driven personal portrait (radar chart) system; optional. */
  portrait?: PortraitConfig;
  /** Light/dark appearance of rendered cards; optional. */
  cardRender?: CardRenderConfig;
}

export class Config {
  private config: BotConfig;

  constructor(configPath?: string) {
    try {
      const resolvedPath = this.resolveConfigPath(configPath);
      this.config = this.loadConfig(resolvedPath);
      this.validateConfig();
    } catch (error) {
      if (error instanceof ConfigError) {
        throw error;
      }
      if (error instanceof Error) {
        throw new ConfigError(`Failed to load config: ${error.message}`);
      }
      throw new ConfigError('Failed to load config: Unknown error');
    }
  }

  /**
   * Resolve config source. Supports both single file (config.jsonc) and
   * directory (config.d/) layouts.
   *
   * Priority: constructor arg → CONFIG_PATH env → config.d/ → config.jsonc
   */
  private resolveConfigPath(configPath?: string): string {
    const candidates = [
      configPath,
      process.env.CONFIG_PATH,
      resolve(getRepoRoot(), 'config.d'),
      resolve(getRepoRoot(), 'config.jsonc'),
    ];

    for (const candidate of candidates) {
      if (!candidate) continue;
      const resolved = resolve(candidate);
      if (existsSync(resolved)) {
        return resolved;
      }
    }

    throw new ConfigError(
      `Config not found. Provide one of:\n` +
        `  1. Constructor argument: new Config('/path/to/config.d' or '/path/to/config.jsonc')\n` +
        `  2. CONFIG_PATH env var (file or directory)\n` +
        `  3. config.d/ directory in project root\n` +
        `  4. config.jsonc file in project root`,
    );
  }

  private loadConfig(configPath: string): BotConfig {
    const isDir = statSync(configPath).isDirectory();
    const merged = loadConfigAuto(configPath);
    logger.info(`[Config] Loaded config from ${isDir ? 'directory' : 'file'}: ${configPath}`);
    return merged as unknown as BotConfig;
  }

  /**
   * Cross-field validation for the lanRelay block. Disabled blocks pass
   * through untouched (every field is optional in that case). When enabled,
   * the role-dependent fields are required so we can fail loudly at boot
   * rather than at first use.
   *
   * Phase 2 also requires:
   *   - clientId + publicAddress for client mode (dispatch model needs them)
   *   - defaultReplyTarget on host for client sendToUser fallback
   */
  private validateLanRelayConfig(lr: LanRelayConfig | undefined): void {
    if (!lr?.enabled) {
      return;
    }
    if (!lr.instanceRole) {
      throw new ConfigError('lanRelay.instanceRole is required when lanRelay.enabled is true');
    }
    if (!lr.token || String(lr.token).trim() === '') {
      throw new ConfigError('lanRelay.token is required when lanRelay.enabled is true');
    }
    if (lr.instanceRole === 'host') {
      if (lr.listenPort == null || Number.isNaN(Number(lr.listenPort))) {
        throw new ConfigError('lanRelay.listenPort is required when lanRelay.instanceRole is host');
      }
    }
    if (lr.instanceRole === 'client') {
      if (!lr.connectUrl || String(lr.connectUrl).trim() === '') {
        throw new ConfigError('lanRelay.connectUrl is required when lanRelay.instanceRole is client');
      }
      if (!lr.clientId || String(lr.clientId).trim() === '') {
        throw new ConfigError(
          'lanRelay.clientId is required when lanRelay.instanceRole is client (Phase 2 dispatch model)',
        );
      }
      if (!lr.publicAddress || String(lr.publicAddress).trim() === '') {
        throw new ConfigError(
          'lanRelay.publicAddress is required when lanRelay.instanceRole is client (no auto-detection)',
        );
      }
    }
  }

  /**
   * Every LLM route in `ai` is one `{ provider, model? }` object. A bare provider string
   * (the format before LLM routes became targets) fails here: read as a target it has no
   * provider, and the call would silently fall back to some other LLM.
   */
  private validateLLMTargets(ai: AIConfig | undefined): void {
    const check = (path: string, value: unknown): void => {
      if (value === undefined) {
        return;
      }
      const provider = typeof value === 'object' && value !== null ? (value as Partial<LLMTarget>).provider : undefined;
      if (typeof provider !== 'string' || !provider) {
        throw new ConfigError(
          `${path} must be an LLM target { "provider": "...", "model"?: "..." }, got ${JSON.stringify(value)}`,
        );
      }
    };
    check('ai.defaultProviders.llm', ai?.defaultProviders?.llm);
    for (const [key, value] of Object.entries(ai?.taskProviders ?? {})) {
      if (key !== 'subagent') {
        check(`ai.taskProviders.${key}`, value);
      } else if (!Array.isArray(value)) {
        throw new ConfigError(
          `ai.taskProviders.subagent must be an array of LLM targets, got ${JSON.stringify(value)}`,
        );
      } else {
        for (const [i, target] of value.entries()) {
          check(`ai.taskProviders.subagent[${i}]`, target);
        }
      }
    }
  }

  private validateConfig(): void {
    if (!Array.isArray(this.config.protocols)) {
      throw new ConfigError('protocols must be an array');
    }

    const enabledProtocols = this.config.protocols.filter((p) => p.enabled);
    const lr = this.config.lanRelay;
    const clientRelayOnly = lr?.enabled === true && lr.instanceRole === 'client';
    if (enabledProtocols.length === 0 && !clientRelayOnly) {
      throw new ConfigError('At least one protocol must be enabled (unless lanRelay.enabled + instanceRole client)');
    }

    this.validateLanRelayConfig(lr);
    this.validateLLMTargets(this.config.ai);

    // Bot-initiated sends (agenda) have no inbound message to take a protocol from.
    const preferredProtocol = this.config.api?.preferredProtocol;
    if (!this.config.protocols.some((p) => p.name === preferredProtocol)) {
      throw new ConfigError(
        `api.preferredProtocol must name a configured protocol (got ${preferredProtocol === undefined ? 'nothing' : `"${preferredProtocol}"`})`,
      );
    }

    // Validate each protocol config
    for (const protocol of this.config.protocols) {
      // Discord manages its own connection via discord.js; url/apiUrl are not needed.
      if (protocol.name === 'discord') {
        if (!protocol.connection.accessToken) {
          throw new ConfigError('Discord protocol must have connection.accessToken (bot token)');
        }
        continue;
      }
      if (!protocol.connection.url || !protocol.connection.apiUrl) {
        throw new ConfigError(`Protocol ${protocol.name} must have connection.url and connection.apiUrl`);
      }
    }
  }

  getConfig(): BotConfig {
    return this.config;
  }

  /**
   * Bot's own QQ user id as number for API use (e.g. forward message).
   * Parsed from config.bot.selfId; 0 if missing or invalid.
   */
  getBotUserId(): number {
    const raw = this.config?.bot?.selfId;
    if (raw == null || raw === '') {
      return 0;
    }
    const n = typeof raw === 'number' ? raw : parseInt(String(raw), 10);
    if (Number.isNaN(n) || n <= 0) {
      return 0;
    }
    return n;
  }

  getEnabledProtocols(): ProtocolConfig[] {
    return this.config.protocols.filter((p) => p.enabled).sort((a, b) => a.priority - b.priority);
  }

  /**
   * Protocols that should actually open IM connections.
   * LAN relay clients skip all IM protocols while keeping a full config file.
   */
  getProtocolsToConnect(): ProtocolConfig[] {
    const lr = this.config.lanRelay;
    if (lr?.enabled && lr.instanceRole === 'client') {
      return [];
    }
    return this.getEnabledProtocols();
  }

  getLanRelayConfig(): LanRelayConfig | undefined {
    return this.config.lanRelay;
  }

  isLanRelayClientMode(): boolean {
    const lr = this.config.lanRelay;
    return lr?.enabled === true && lr.instanceRole === 'client';
  }

  isLanRelayHostMode(): boolean {
    const lr = this.config.lanRelay;
    return lr?.enabled === true && lr.instanceRole === 'host';
  }

  /**
   * Phase 2 role-based filter: returns true if the named plugin should be
   * skipped at PluginInitializer time on this instance. Honors the role-
   * scoped `lanRelay.client.disabledPlugins` / `lanRelay.host.disabledPlugins`
   * lists. Returns false if LAN relay is disabled (no filtering).
   */
  isPluginDisabledByRole(pluginName: string): boolean {
    const lr = this.config.lanRelay;
    if (!lr?.enabled || !lr.instanceRole) {
      return false;
    }
    const roleCfg = lr.instanceRole === 'host' ? lr.host : lr.client;
    return roleCfg?.disabledPlugins?.includes(pluginName) === true;
  }

  /**
   * Phase 2 role-based filter: returns true if the named service block
   * should be skipped at bootstrap time on this instance.
   */
  isServiceDisabledByRole(serviceName: string): boolean {
    const lr = this.config.lanRelay;
    if (!lr?.enabled || !lr.instanceRole) {
      return false;
    }
    const roleCfg = lr.instanceRole === 'host' ? lr.host : lr.client;
    return roleCfg?.disabledServices?.includes(serviceName) === true;
  }

  /**
   * Backend module ids StaticServer should omit — **only** from `lanRelay.host` /
   * `lanRelay.client` → `disabledStaticBackends` in config (valid ids are the registry's, listed in `core/staticBackends.ts`).
   */
  getDisabledStaticBackendIds(): string[] {
    const lr = this.config.lanRelay;
    if (!lr?.enabled || !lr.instanceRole) {
      return [];
    }
    const roleCfg = lr.instanceRole === 'host' ? lr.host : lr.client;
    const ids = new Set<string>();
    for (const raw of roleCfg?.disabledStaticBackends ?? []) {
      const id = raw?.trim();
      if (id) {
        ids.add(id);
      }
    }
    return [...ids].sort();
  }

  getProtocolConfig(name: ProtocolName): ProtocolConfig | undefined {
    return this.config.protocols.find((p) => p.name === name);
  }

  getAPIConfig(): APIConfig {
    return this.config.api;
  }

  getEventConfig(): EventConfig {
    return this.config.events;
  }

  getLoggingConfig(): LoggingConfig | undefined {
    return this.config.logging;
  }

  getPluginsConfig() {
    return this.config.plugins;
  }

  /**
   * Get plugin config by name
   */
  getPluginConfig(pluginName: string): any | undefined {
    const plugin = this.config.plugins.list.find((p) => p.name === pluginName);
    return plugin?.config;
  }

  /**
   * Get enabled plugin names
   */
  getEnabledPluginNames(): string[] {
    return this.config.plugins.list.filter((p) => p.enabled).map((p) => p.name);
  }

  getDatabaseConfig(): DatabaseConfig {
    if (!this.config.database) {
      throw new ConfigError('Database configuration is required. Please set "database" in config file.');
    }
    return this.config.database;
  }

  getAIConfig(): AIConfig | undefined {
    return this.config.ai;
  }

  getChatReasoningEfforts(): ChatReasoningEfforts {
    const chat = this.config.ai?.chat;
    return {
      reasoningEffort: chat?.reasoningEffort ?? DEFAULT_CHAT_REASONING_EFFORTS.reasoningEffort,
      toolReasoningEffort: chat?.toolReasoningEffort ?? DEFAULT_CHAT_REASONING_EFFORTS.toolReasoningEffort,
      quickReasoningEffort: chat?.quickReasoningEffort ?? DEFAULT_CHAT_REASONING_EFFORTS.quickReasoningEffort,
    };
  }

  /**
   * Whether to use skills for reply generation (default: true).
   */
  getUseSkills(): boolean {
    return this.config.ai?.useSkills !== false;
  }

  /**
   * Get session-level provider configuration
   */
  getSessionProviderConfig(sessionId: string): SessionProviderConfig | undefined {
    const aiConfig = this.config.ai;
    if (!aiConfig?.sessionProviders) {
      return undefined;
    }

    return aiConfig.sessionProviders[sessionId];
  }

  getContextMemoryConfig(): ContextMemoryConfig | undefined {
    return this.config.contextMemory;
  }

  getAgendaLlmLimits(): AgendaLlmLimits {
    return { ...DEFAULT_AGENDA_LLM_LIMITS, ...this.config.agenda?.llmLimits };
  }

  getMemoryConfig(): MemoryConfig {
    return { ...this.config.memory, dir: this.config.memory?.dir ?? 'data/memory' };
  }

  getPromptsConfig(): PromptsConfig {
    if (!this.config.prompts) {
      throw new ConfigError('Prompts configuration is required. Please set "prompts" in config file.');
    }
    return this.config.prompts;
  }

  getTTSConfig(): TTSConfig | undefined {
    return this.config.tts;
  }

  getPortraitConfig(): PortraitConfig | undefined {
    return this.config.portrait;
  }

  getMCPConfig(): MCPConfig | undefined {
    return this.config.mcp;
  }

  getRAGConfig(): RAGConfig | undefined {
    return this.config.rag;
  }

  /** The SauceNAO key may come from the config or from SAUCENAO_API_KEY; the config wins. */
  getImageSearchConfig(): ImageSearchConfig {
    const config = this.config.imageSearch;
    const apiKey = config?.saucenao?.apiKey || process.env.SAUCENAO_API_KEY;
    return { ...config, saucenao: { ...config?.saucenao, apiKey } };
  }

  getStaticServerConfig(): StaticServerConfig | undefined {
    return this.config.staticServer;
  }

  getFileReadServiceConfig(): FileReadServiceConfig | undefined {
    return this.config.fileReadService;
  }

  getCodingAgentConfig(): CodingAgentConfig | undefined {
    return this.config.codingAgent;
  }

  getVideoKnowledgeConfig(): VideoKnowledgeConfig | undefined {
    return this.config.videoKnowledge;
  }

  getVKBContextEngineConfig(): VKBContextEngineConfig | undefined {
    return this.config.vkbContextEngine;
  }

  getClusterConfig(): Record<string, unknown> | undefined {
    return this.config.cluster;
  }

  /** `clusterClient`, or, when the daemon runs on this host from the same config tree, its `clusterDaemon` port and token. */
  getClusterClientConfig(): ClusterClientConfig | undefined {
    if (this.config.clusterClient) {
      return this.config.clusterClient;
    }
    const daemon = this.config.clusterDaemon;
    if (!daemon?.auth?.token) {
      return undefined;
    }
    return { url: `http://127.0.0.1:${daemon.http?.port ?? 3200}`, token: daemon.auth.token };
  }

  getAvatarConfig(): Record<string, unknown> | undefined {
    return this.config.avatar;
  }

  getPersonaConfig(): Record<string, unknown> | undefined {
    return this.config.persona;
  }

  /**
   * Access the bilibili live config block. Returns `undefined` when the
   * section is absent or `live.enabled=false`, so callers can gate without
   * re-reading the flag.
   */
  getBilibiliLiveConfig(): BilibiliLiveConfig | undefined {
    const live = this.config.bilibili?.live;
    if (!live?.enabled) return undefined;
    return live;
  }

  getProjectRegistryConfig(): ProjectRegistryConfig | undefined {
    return this.config.projectRegistry;
  }

  /**
   * Resolve the absolute path to the tickets directory. Relative paths in
   * `tickets.dir` are resolved against the repo root. Missing config →
   * `<repoRoot>/tickets` (legacy default).
   */
  getTicketsDir(): string {
    const raw = this.config.tickets?.dir?.trim();
    if (!raw) return resolve(getRepoRoot(), 'tickets');
    return resolve(getRepoRoot(), raw);
  }

  getDocsPreviewConfig(): DocsPreviewConfig | undefined {
    return this.config.docsPreview;
  }

  getCardRenderConfig(): CardRenderConfig | undefined {
    return this.config.cardRender;
  }
}
