import 'reflect-metadata';
import { describe, expect, it } from 'bun:test';
import type { SubAgentOrchestrator } from '@/agent/SubAgentOrchestrator';
import type { PromptManager } from '@/ai';
import type { AIService } from '@/ai/AIService';
import type { LLMService } from '@/ai/services/LLMService';
import type { MessageAPI } from '@/api/methods/MessageAPI';
import type { ConversationHistoryService } from '@/conversation/history/ConversationHistoryService';
import type { Config } from '@/core/config';
import type { ProtocolName } from '@/core/config/types/protocol';
import type { HookManager } from '@/hooks/HookManager';
import type { ToolManager } from '@/tools/ToolManager';
import { type ActionHandlerContext, ActionHandlerRegistry } from '../ActionHandlerRegistry';
import { AgentLoop } from '../AgentLoop';
import type { AgendaItem } from '../types';

function makeLoop(preferredProtocol: ProtocolName, sent: Array<{ groupId: number; protocol: ProtocolName }>) {
  const messageAPI = {
    sendGroupMessage: async (groupId: number, _message: unknown, protocol: ProtocolName) => {
      sent.push({ groupId, protocol });
      return 1;
    },
  } as unknown as MessageAPI;
  const config = {
    getAPIConfig: () => ({ strategy: 'priority', preferredProtocol }),
    getBotUserId: () => 10000003,
  } as unknown as Config;
  return new AgentLoop(
    {} as LLMService,
    messageAPI,
    { appendBotMessageToSession: async () => {} } as unknown as ConversationHistoryService,
    {} as PromptManager,
    {} as ToolManager,
    {} as HookManager,
    { defaultCardAttribution: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) } as unknown as AIService,
    {} as SubAgentOrchestrator,
    config,
  );
}

const item = {
  id: 1,
  name: '测试任务',
  groupId: '10000001',
  userId: '10000002',
  triggerType: 'cron',
  intent: '',
  actionType: 'action',
  actionTarget: 'probe',
  cooldownMs: 60_000,
  maxSteps: 3,
  enabled: true,
} as unknown as AgendaItem;

describe('AgentLoop send protocol', () => {
  it('sends on the configured api.preferredProtocol and hands it to the action handler', async () => {
    const sent: Array<{ groupId: number; protocol: ProtocolName }> = [];
    const loop = makeLoop('satori', sent);
    const seen: ActionHandlerContext[] = [];
    const registry = new ActionHandlerRegistry();
    registry.register({
      name: 'probe',
      execute: async (ctx) => {
        seen.push(ctx);
        return '早上好';
      },
    });

    await loop.runAction(item, { eventType: 'cron', userId: '10000002', botSelfId: '10000003' }, registry);

    expect(seen.map((ctx) => ctx.protocol)).toEqual(['satori']);
    expect(sent).toEqual([{ groupId: 10000001, protocol: 'satori' }]);
  });
});

describe('AgentLoop interval round', () => {
  const jst = (wallClock: string) => new Date(`${wallClock}+09:00`);

  it('shows the window progress and earlier runs, then persists the delivered text', async () => {
    const prompts: string[] = [];
    const history: Array<{ target: unknown; content: string }> = [];
    const llmService = {
      getAvailableProvider: async () => undefined,
      generateWithTools: async (messages: Array<{ role: string; content: string }>) => {
        prompts.push(messages[1].content);
        return { text: '第三次提醒' };
      },
    } as unknown as LLMService;
    const loop = new AgentLoop(
      llmService,
      { sendPrivateMessage: async () => 7 } as unknown as MessageAPI,
      {
        getRecentMessagesForSession: async () => [{ isBotReply: false, userId: 10000001, content: '喝过了' }],
        appendBotMessageToSession: async (target: unknown, content: string) => {
          history.push({ target, content });
        },
      } as unknown as ConversationHistoryService,
      { render: () => '' } as unknown as PromptManager,
      { getToolsByScope: () => [], toToolDefinitions: () => [] } as unknown as ToolManager,
      {} as HookManager,
      {} as AIService,
      {} as SubAgentOrchestrator,
      {
        getAPIConfig: () => ({ strategy: 'priority', preferredProtocol: 'milky' }),
        getBotUserId: () => 10000003,
      } as unknown as Config,
    );
    const windowStart = jst('2026-12-07T09:00:00');
    const reminder = {
      id: '2',
      name: '周期提醒',
      userId: '10000001',
      triggerType: 'interval',
      intervalMs: 2 * 3_600_000,
      activeHours: '09:00-17:00',
      intent: '提醒我喝水，今天目标 2 升',
      cooldownMs: 60_000,
      maxSteps: 3,
      enabled: true,
      runThread: {
        windowStart: windowStart.toISOString(),
        entries: [
          { at: jst('2026-12-07T09:00:00').toISOString(), round: 1, text: '第一次提醒' },
          { at: jst('2026-12-07T11:00:00').toISOString(), round: 2, text: null },
        ],
      },
    } as unknown as AgendaItem;

    const delivered = await loop.run(reminder, {
      eventType: 'interval',
      userId: '10000001',
      botSelfId: '10000003',
      slot: {
        at: jst('2026-12-07T13:00:00'),
        index: 3,
        total: 5,
        windowStart,
        windowEnd: jst('2026-12-07T17:00:00'),
      },
    });

    expect(delivered).toBe('第三次提醒');
    expect(prompts[0]).toContain('任务意图: 提醒我喝水，今天目标 2 升');
    expect(prompts[0]).toContain('本时段进度: 第 3 次，共 5 次（时段 09:00–17:00，每 2 小时一次）');
    expect(prompts[0]).toContain('- 09:00 第 1 次: 第一次提醒');
    expect(prompts[0]).toContain('- 11:00 第 2 次: （未发送消息）');
    expect(prompts[0]).toContain('喝过了');
    expect(history).toEqual([{ target: { sessionType: 'user', targetId: '10000001' }, content: '第三次提醒' }]);
  });
});
