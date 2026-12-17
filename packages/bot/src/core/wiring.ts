// Core DI registrations: only what a class cannot declare for itself.
//
// Every other service is a @singleton() class that names its dependencies with @inject(...)
// and is built on first resolve, so it needs no entry here. What remains: values built
// outside the container, factories that assemble a registry from config, and an
// interface token.

import { PROJECT_REGISTRY_OPTIONS } from '@qqbot/agent-cluster';
import { type AIManager, BatchService } from '@qqbot/llm';
import { RETRIEVAL_OPTIONS } from '@qqbot/retrieval';
import { HealthCheckManager } from '@qqbot/shared/health';
import { createAIManager } from '@/ai/createAIManager';
import type { APIClient } from '@/api/APIClient';
import { AuditEventStore } from '@/conversation/audit/AuditEventStore';
import type { Config } from '@/core/config';
import { getContainer } from '@/core/DIContainer';
import { DITokens } from '@/core/DITokens';
import { ClusterClient } from '@/integrations/agent-cluster/ClusterClient';
import { DefaultPermissionChecker } from '@/permission';
import { createTTSManager } from '@/services/tts/createTTSManager';
import { createToolManager } from '@/tools/createToolManager';

export function registerProviders(config: Config, apiClient: APIClient): void {
  const container = getContainer();

  // Built outside the container (the Bot owns the config; the API client and the packages'
  // config slices are built from it).
  container.registerInstance(DITokens.CONFIG, config);
  container.registerInstance(DITokens.API_CLIENT, apiClient);
  container.registerInstance(PROJECT_REGISTRY_OPTIONS, config.getProjectRegistryConfig() ?? {});
  container.registerInstance(RETRIEVAL_OPTIONS, {
    mcp: config.getMCPConfig(),
    rag: config.getRAGConfig(),
    imageSearch: config.getImageSearchConfig(),
  });

  // Registries whose contents come from config or decorator metadata, assembled on build.
  container.registerSingletonFactory(DITokens.AI_MANAGER, () => createAIManager(config));
  container.registerSingletonFactory(
    DITokens.BATCH_SERVICE,
    () => new BatchService(container.resolve<AIManager>(DITokens.AI_MANAGER)),
  );
  container.registerSingletonFactory(DITokens.TOOL_MANAGER, createToolManager);
  container.registerSingletonFactory(DITokens.TTS_MANAGER, () =>
    createTTSManager(config, container.resolve(HealthCheckManager)),
  );

  container.registerAlias(DITokens.PERMISSION_CHECKER, DefaultPermissionChecker);
  // Config-gated: consumers check `isRegistered(DITokens.CLUSTER_CLIENT)` before resolving.
  if (config.getClusterClientConfig()) {
    container.registerAlias(DITokens.CLUSTER_CLIENT, ClusterClient);
  }
  // Undecorated on purpose: its options parameter exists for tests, and tsyringe builds a
  // class without constructor metadata by calling it with no arguments.
  container.registerSingleton(DITokens.AUDIT_EVENT_STORE, AuditEventStore);
}
