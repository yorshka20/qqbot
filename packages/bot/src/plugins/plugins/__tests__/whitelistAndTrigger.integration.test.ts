/**
 * Integration tests: WhitelistPlugin + MessageTriggerPlugin (+ ProactiveConversationPlugin) in pipeline order.
 * Ensures:
 * - Non-whitelist group: a bot admin can trigger a reply unless the sender is blacklisted.
 * - Non-whitelist group, anything else: whitelistDenied set by WhitelistPlugin (RECEIVE only); Lifecycle skips to COMPLETE after PREPROCESS.
 * - Whitelist group: command and message handling both work (whitelistGroup set, pipeline continues).
 * - Whitelist group + no direct trigger: postProcessOnly set by MessageTrigger; ProactiveConversationPlugin still schedules (only skips on whitelistDenied).
 */
import 'reflect-metadata';

import { afterEach, describe, expect, it, mock } from 'bun:test';
import { PromptManager } from '@/ai/prompt/PromptManager';
import { ProviderRouter } from '@/ai/routing/ProviderRouter';
import { CommandBuilder } from '@/command/CommandBuilder';
import { getContainer } from '@/core/DIContainer';
import { hasWhitelistCapability, isAdminOutsideWhitelist, isNoReplyPath } from '@/context/HookContextHelpers';
import { DITokens } from '@/core/DITokens';
import { HookMetadataMap } from '@/hooks/metadata';
import type { HookContext } from '@/hooks/types';
import { BlacklistPlugin } from '../BlacklistPlugin';
import { MessageTriggerPlugin } from '../MessageTriggerPlugin';
import { ProactiveConversationPlugin } from '../ProactiveConversationPlugin';
import { WhitelistPlugin } from '../WhitelistPlugin';
import { CommandManager } from '@/command/CommandManager';
import { DefaultPermissionChecker } from '@/permission/DefaultPermissionChecker';
import { ThreadService } from '@/conversation/thread/ThreadService';
import { ProactiveConversationService } from '@/conversation/proactive/ProactiveConversationService';
import { LLMService } from '@/ai/services/LLMService';

function makeHookContext(opts: {
  messageText: string;
  messageType?: 'private' | 'group';
  userId?: number;
  groupId?: number;
  botSelfId?: string;
  command?: { name: string; args: string[] };
  segments?: Array<{ type: string; data?: Record<string, unknown> }>;
  postProcessOnly?: boolean;
  whitelistGroup?: boolean;
  whitelistGroupCapabilities?: string[];
  noReplyTrigger?: boolean;
}): HookContext {
  const {
    messageText,
    messageType = 'group',
    userId = 456,
    groupId = 1,
    botSelfId = '123',
    command: commandOpt,
    segments = [],
    postProcessOnly,
    whitelistGroup,
    whitelistGroupCapabilities,
  } = opts;
  const command = commandOpt ? CommandBuilder.build(commandOpt.name, commandOpt.args) : undefined;
  const metadata = new HookMetadataMap();
  metadata.set('botSelfId', botSelfId);
  if (postProcessOnly !== undefined) {
    metadata.set('postProcessOnly', postProcessOnly);
  }
  if (whitelistGroup !== undefined) {
    metadata.set('whitelistGroup', whitelistGroup);
  }
  if (whitelistGroupCapabilities !== undefined) {
    metadata.set('whitelistGroupCapabilities', whitelistGroupCapabilities);
  }
  return {
    command,
    message: {
      id: 'm1',
      type: 'message',
      timestamp: Date.now(),
      protocol: 'milky',
      userId,
      groupId: messageType === 'group' ? groupId : undefined,
      messageType,
      message: messageText,
      segments,
    },
    context: {
      userMessage: messageText,
      history: [],
      userId,
      groupId: messageType === 'group' ? groupId : undefined,
      messageType,
      metadata: new Map(),
    },
    metadata,
    source: (messageType === 'private' ? 'qq-private' : 'qq-group') as import('@/conversation/sources').MessageSource,
  };
}

async function initWhitelist(
  config: { groupIds?: string[] | number[]; groups?: Array<{ id: string; capabilities?: string[] }> } = {},
) {
  getContainer().registerInstance(DITokens.PERMISSION_CHECKER, { isAdmin: () => false }, { allowOverride: true });
  const plugin = new WhitelistPlugin({
    name: 'whitelist',
    version: 'test',
    description: 'test',
  });
  plugin.loadConfig({ api: {} as never, events: {} as never }, { name: 'whitelist', enabled: true, config });
  await plugin.onInit?.();
  return plugin;
}

async function initMessageTrigger(config: { wakeWords?: string[] } = {}) {
  const container = getContainer();
  const promptManager = new PromptManager();
  container.registerInstance(DITokens.PROMPT_MANAGER, promptManager, { allowOverride: true });
  container.registerInstance(
    ProactiveConversationService,
    { getGroupPreferenceKeys: () => [], isGroupSuppressed: () => false },
    { allowOverride: true },
  );
  container.registerInstance(ThreadService, { hasActiveThread: () => false }, { allowOverride: true });
  container.registerInstance(
    LLMService,
    { generateLite: async () => ({ text: 'true' }) },
    { allowOverride: true },
  );
  container.registerInstance(DITokens.CONFIG, { getAIConfig: () => undefined }, { allowOverride: true });
  container.registerInstance(
    ProviderRouter,
    new ProviderRouter({ getProviderForCapability: () => ({ isAvailable: () => true }) } as never),
    { allowOverride: true },
  );
  const plugin = new MessageTriggerPlugin({
    name: 'messageTrigger',
    version: 'test',
    description: 'test',
  });
  plugin.loadConfig({ api: {} as never, events: {} as never }, { name: 'messageTrigger', enabled: true, config });
  await plugin.onInit?.();
  return plugin;
}

describe('Whitelist + MessageTrigger integration', () => {
  afterEach(() => {
    getContainer().clear();
  });

  describe('non-whitelist group: whitelistDenied set, pipeline skips to COMPLETE', () => {
    it('sets whitelistDenied so command and message are not processed', async () => {
      const whitelist = await initWhitelist({ groupIds: ['999'] });
      const trigger = await initMessageTrigger();

      const groupId = 1;
      const contextCmd = makeHookContext({
        messageText: '/echo',
        groupId,
        command: { name: 'echo', args: [] },
      });
      const contextMsg = makeHookContext({
        messageText: 'hello',
        groupId,
      });

      whitelist.onMessageReceived(contextCmd);
      expect(contextCmd.metadata.get('whitelistDenied')).toBe(true);
      expect(contextCmd.metadata.get('postProcessOnly')).toBeUndefined();

      await trigger.onMessagePreprocess(contextCmd);
      expect(contextCmd.metadata.get('whitelistDenied')).toBe(true);

      whitelist.onMessageReceived(contextMsg);
      expect(contextMsg.metadata.get('whitelistDenied')).toBe(true);
      expect(contextMsg.metadata.get('postProcessOnly')).toBeUndefined();

      await trigger.onMessagePreprocess(contextMsg);
      expect(contextMsg.metadata.get('whitelistDenied')).toBe(true);
      expect(contextMsg.metadata.get('postProcessOnly')).toBe(true);
    });
  });

  describe('non-whitelist group: only a bot admin can call the bot', () => {
    const OWNER = 10000001;
    const ADMIN = 10000002;
    const USER = 10000003;
    const atBot = [{ type: 'at', data: { qq: 123 } }];

    type BlacklistConfig = { userIds?: number[]; groups?: Record<string, number[]> };
    const blacklistingAdmin: BlacklistConfig[] = [{ userIds: [ADMIN] }, { groups: { '1': [ADMIN] } }];

    async function run(
      opts: Partial<Parameters<typeof makeHookContext>[0]>,
      blacklistConfig: BlacklistConfig = {},
    ) {
      const blacklist = new BlacklistPlugin({ name: 'blacklist', version: 'test', description: 'test' });
      blacklist.loadConfig(
        { api: {} as never, events: {} as never },
        { name: 'blacklist', enabled: true, config: blacklistConfig },
      );
      await blacklist.onInit();
      const whitelist = await initWhitelist({ groups: [{ id: '999' }] });
      const trigger = await initMessageTrigger({ wakeWords: ['wakebot'] });
      getContainer().registerInstance(
        DITokens.PERMISSION_CHECKER,
        new DefaultPermissionChecker({
          getConfig: () => ({ bot: { owner: String(OWNER), admins: [String(ADMIN)] }, protocols: [] }),
        } as never),
        { allowOverride: true },
      );
      const context = makeHookContext({ messageText: 'hello', ...opts });
      blacklist.onMessageReceived(context);
      whitelist.onMessageReceived(context);
      await trigger.onMessagePreprocess(context);
      return context;
    }

    it.each([OWNER, ADMIN])('lets an @bot message from owner/admin %d reach the reply path', async (userId) => {
      const context = await run({ userId, segments: atBot });
      expect(isNoReplyPath(context)).toBe(false);
      expect(context.metadata.get('replyTriggerType')).toBe('at');
      expect(context.metadata.get('whitelistGroup')).toBeUndefined();
    });

    it('lets an admin run a command by @bot', async () => {
      const context = await run({ userId: ADMIN, segments: atBot, command: { name: 'echo', args: [] } });
      expect(isNoReplyPath(context)).toBe(false);
    });

    const textTriggers: Array<[string, string, string | undefined]> = [
      ['wakebot 你好', 'wakeWordConfig', undefined],
      ['claude 你好', 'providerName', 'anthropic'],
      ['gpt 你好', 'providerName', 'openai'],
      ['gemini 你好', 'providerName', 'gemini'],
      ['紫色高手 你好', 'providerName', 'gemini'],
    ];

    it.each(textTriggers)('lets an admin trigger a reply with "%s"', async (messageText, type, providerName) => {
      const context = await run({ userId: ADMIN, messageText });
      expect(isNoReplyPath(context)).toBe(false);
      expect(context.metadata.get('replyTriggerType')).toBe(type as 'providerName');
      expect(context.metadata.get('resolvedProviderPrefix')?.providerName).toBe(providerName);
    });

    it.each(textTriggers)('denies an ordinary user saying "%s"', async (messageText) => {
      expect((await run({ userId: USER, messageText })).metadata.get('whitelistDenied')).toBe(true);
    });

    it('denies an ordinary user who @s the bot', async () => {
      expect((await run({ userId: USER, segments: atBot })).metadata.get('whitelistDenied')).toBe(true);
    });

    it('stays silent on admin chatter and gives it no unprompted capability', async () => {
      const context = await run({ userId: ADMIN });
      expect(isNoReplyPath(context)).toBe(true);
      expect(isAdminOutsideWhitelist(context)).toBe(true);
      for (const capability of ['proactive', 'echo', 'subagent', 'reaction']) {
        expect(hasWhitelistCapability(context, capability)).toBe(false);
      }
    });

    it('ignores an admin command that does not @ the bot', async () => {
      const context = await run({ userId: ADMIN, messageText: '/echo', command: { name: 'echo', args: [] } });
      expect(isNoReplyPath(context)).toBe(true);
    });

    it.each(blacklistingAdmin)(
      'keeps a blacklisted admin denied (%j)',
      async (blacklistConfig) => {
        const context = await run({ userId: ADMIN, segments: atBot }, blacklistConfig);
        expect(context.metadata.get('whitelistDenied')).toBe(true);
        expect(isNoReplyPath(context)).toBe(true);
      },
    );
  });

  describe('whitelist group: command and message handling work', () => {
    it('command is not blocked (whitelistGroup set, pipeline continues to PROCESS)', async () => {
      const whitelist = await initWhitelist({ groupIds: ['1'] });
      const trigger = await initMessageTrigger();

      const context = makeHookContext({
        messageText: '/echo',
        groupId: 1,
        command: { name: 'echo', args: [] },
      });

      whitelist.onMessageReceived(context);
      expect(context.metadata.get('postProcessOnly')).toBeUndefined();
      expect(context.metadata.get('whitelistDenied')).toBeUndefined();
      expect(context.metadata.get('whitelistGroup')).toBe(true);

      await trigger.onMessagePreprocess(context);
      expect(context.metadata.get('postProcessOnly')).toBeUndefined();
      expect(context.command?.name).toBe('echo');
      expect(context.command?.args).toEqual([]);
    });

    it('message with trigger is not blocked (replyTriggerType set, pipeline can run)', async () => {
      const whitelist = await initWhitelist({ groupIds: ['1'] });
      const trigger = await initMessageTrigger({ wakeWords: ['wakebot'] });

      const context = makeHookContext({
        messageText: 'wakebot 你好',
        groupId: 1,
      });

      whitelist.onMessageReceived(context);
      expect(context.metadata.get('postProcessOnly')).toBeUndefined();
      expect(context.metadata.get('whitelistGroup')).toBe(true);

      await trigger.onMessagePreprocess(context);
      expect(context.metadata.get('postProcessOnly')).toBeUndefined();
      expect(context.metadata.get('replyTriggerType')).toBe('wakeWordConfig');
      expect(context.metadata.get('contextMode')).toBe('normal');
    });

    it('message @bot is not blocked (replyTriggerType at, pipeline can run)', async () => {
      const whitelist = await initWhitelist({ groupIds: ['1'] });
      const trigger = await initMessageTrigger();
      const botSelfId = '123';

      const context = makeHookContext({
        messageText: 'hello',
        groupId: 1,
        botSelfId,
        segments: [{ type: 'at', data: { qq: 123 } }],
      });

      whitelist.onMessageReceived(context);
      expect(context.metadata.get('postProcessOnly')).toBeUndefined();
      expect(context.metadata.get('whitelistGroup')).toBe(true);

      await trigger.onMessagePreprocess(context);
      expect(context.metadata.get('postProcessOnly')).toBeUndefined();
      expect(context.metadata.get('replyTriggerType')).toBe('at');
      expect(context.metadata.get('contextMode')).toBe('normal');
    });
  });

  describe('whitelist group + no trigger: postProcessOnly set, proactive still schedules', () => {
    it('after Whitelist + MessageTrigger, ProactiveConversationPlugin schedules (whitelistDenied false)', async () => {
      const whitelist = await initWhitelist({ groupIds: ['1'] });
      const trigger = await initMessageTrigger();
      const scheduleForGroup = mock(() => {});
      const container = getContainer();
      const promptManager = new PromptManager();
      promptManager.registerTemplate({
        name: 'acg.trigger',
        namespace: 'preference',
        content: 'hello',
      });
      container.registerInstance(DITokens.PROMPT_MANAGER, promptManager, { allowOverride: true });
      container.registerInstance(
        ProactiveConversationService,
        {
          getGroupPreferenceKeys: () => [],
          setGroupConfig: () => {},
          setAnalysisProvider: () => {},
          setGroupSuppressed: () => {},
          isGroupSuppressed: () => false,
          scheduleForGroup,
        },
        { allowOverride: true },
      );
      container.registerInstance(ThreadService, { getActiveThread: () => null }, { allowOverride: true });
      container.registerInstance(CommandManager, { register: () => {} } as never, { allowOverride: true });

      const proactive = new ProactiveConversationPlugin({
        name: 'proactiveConversation',
        version: 'test',
        description: 'test',
      });
      proactive.loadConfig(
        { api: {} as never, events: {} as never },
        { name: 'proactiveConversation', enabled: true, config: { groups: [{ groupId: '1', preferenceKey: 'acg' }] } },
      );
      await proactive.onInit?.();

      const context = makeHookContext({ messageText: 'say hello please', groupId: 1 });
      whitelist.onMessageReceived(context);
      expect(context.metadata.get('whitelistDenied')).toBeUndefined();
      expect(context.metadata.get('whitelistGroup')).toBe(true);

      await trigger.onMessagePreprocess(context);
      expect(context.metadata.get('postProcessOnly')).toBe(true);
      expect(context.metadata.get('replyTriggerType')).toBeUndefined();

      proactive.onMessageComplete(context);
      expect(scheduleForGroup).toHaveBeenCalled();
    });
  });

  describe('limited-permission group (command only): command works, reply path blocked', () => {
    it('command message is not blocked; non-command with trigger gets postProcessOnly (no reply capability)', async () => {
      const whitelist = await initWhitelist({
        groups: [{ id: '1', capabilities: ['command'] }],
      });
      const trigger = await initMessageTrigger({ wakeWords: ['wakebot'] });

      const contextCmd = makeHookContext({
        messageText: '/echo',
        groupId: 1,
        command: { name: 'echo', args: [] },
      });
      whitelist.onMessageReceived(contextCmd);
      expect(contextCmd.metadata.get('whitelistGroup')).toBe(true);
      expect(contextCmd.metadata.get('whitelistGroupCapabilities')).toEqual(['command']);

      await trigger.onMessagePreprocess(contextCmd);
      expect(contextCmd.metadata.get('postProcessOnly')).toBeUndefined();
      expect(contextCmd.command?.name).toBe('echo');

      const contextMsg = makeHookContext({
        messageText: 'wakebot 你好',
        groupId: 1,
      });
      whitelist.onMessageReceived(contextMsg);
      await trigger.onMessagePreprocess(contextMsg);
      expect(contextMsg.metadata.get('postProcessOnly')).toBe(true);
      expect(contextMsg.metadata.get('replyTriggerType')).toBeUndefined();
    });
  });

  describe('group 123456: reply + proactive only (no command, reaction, echo, subagent)', () => {
    const GROUP_ID = 123456;

    it('whitelist sets capabilities [reply, proactive] for group 123456', async () => {
      const whitelist = await initWhitelist({
        groups: [{ id: '123456', capabilities: ['reply', 'proactive'] }],
      });
      const context = makeHookContext({ messageText: 'hello', groupId: GROUP_ID });
      whitelist.onMessageReceived(context);
      expect(context.metadata.get('whitelistDenied')).toBeUndefined();
      expect(context.metadata.get('whitelistGroup')).toBe(true);
      expect(context.metadata.get('whitelistGroupCapabilities')).toEqual(['reply', 'proactive']);
      expect(whitelist.getGroupCapabilities('123456')).toEqual(['reply', 'proactive']);
    });

    it('@bot message gets reply path (reply capability); replyTriggerType set', async () => {
      const whitelist = await initWhitelist({
        groups: [{ id: '123456', capabilities: ['reply', 'proactive'] }],
      });
      const trigger = await initMessageTrigger();
      const context = makeHookContext({
        messageText: 'hello',
        groupId: GROUP_ID,
        botSelfId: '123',
        segments: [{ type: 'at', data: { qq: 123 } }],
      });
      whitelist.onMessageReceived(context);
      await trigger.onMessagePreprocess(context);
      expect(context.metadata.get('postProcessOnly')).toBeUndefined();
      expect(context.metadata.get('replyTriggerType')).toBe('at');
    });

    it('command message gets postProcessOnly (no command capability); PROCESS skipped', async () => {
      const whitelist = await initWhitelist({
        groups: [{ id: '123456', capabilities: ['reply', 'proactive'] }],
      });
      const trigger = await initMessageTrigger();
      const context = makeHookContext({
        messageText: '/echo',
        groupId: GROUP_ID,
        command: { name: 'echo', args: [] },
      });
      whitelist.onMessageReceived(context);
      await trigger.onMessagePreprocess(context);
      expect(context.metadata.get('postProcessOnly')).toBe(true);
      expect(context.command?.name).toBe('echo');
    });

    it('proactive can schedule (proactive capability)', async () => {
      const _whitelist = await initWhitelist({
        groups: [{ id: '123456', capabilities: ['reply', 'proactive'] }],
      });
      const scheduleForGroup = mock(() => {});
      const container = getContainer();
      const promptManager = new PromptManager();
      promptManager.registerTemplate({ name: 'acg.trigger', namespace: 'preference', content: 'hello' });
      container.registerInstance(DITokens.PROMPT_MANAGER, promptManager, { allowOverride: true });
      container.registerInstance(
        ProactiveConversationService,
        {
          getGroupPreferenceKeys: () => [],
          setGroupConfig: () => {},
          setAnalysisProvider: () => {},
          setGroupSuppressed: () => {},
          isGroupSuppressed: () => false,
          scheduleForGroup,
        },
        { allowOverride: true },
      );
      container.registerInstance(ThreadService, { getActiveThread: () => null }, { allowOverride: true });
      container.registerInstance(DITokens.CONFIG, { getAIConfig: () => ({}) }, { allowOverride: true });
      container.registerInstance(CommandManager, { register: () => {} } as never, { allowOverride: true });
      const proactive = new ProactiveConversationPlugin({
        name: 'proactiveConversation',
        version: 'test',
        description: 'test',
      });
      proactive.loadConfig(
        { api: {} as never, events: {} as never },
        {
          name: 'proactiveConversation',
          enabled: true,
          config: { groups: [{ groupId: '123456', preferenceKey: 'acg' }] },
        },
      );
      await proactive.onInit?.();

      const context = makeHookContext({
        messageText: 'say hello',
        groupId: GROUP_ID,
        postProcessOnly: true,
        whitelistGroup: true,
        whitelistGroupCapabilities: ['reply', 'proactive'],
        noReplyTrigger: true,
      });
      proactive.onMessageComplete(context);
      expect(scheduleForGroup).toHaveBeenCalled();
    });
  });
});
