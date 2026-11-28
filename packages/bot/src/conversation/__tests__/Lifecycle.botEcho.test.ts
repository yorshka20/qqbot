import 'reflect-metadata';
import { describe, expect, it } from 'bun:test';
import type { HookManager } from '@/hooks/HookManager';
import { HookMetadataMap } from '@/hooks/metadata';
import type { HookContext } from '@/hooks/types';
import { Lifecycle } from '../Lifecycle';
import { ProcessStageInterceptorRegistry } from '../ProcessStageInterceptor';

const BOT_ID = '10000001';
const USER_ID = '10000002';

function makeContext(userId: string, text: string): HookContext {
  const metadata = new HookMetadataMap();
  metadata.set('botSelfId', BOT_ID);
  return {
    message: {
      id: 'm1',
      type: 'message',
      timestamp: Date.now(),
      protocol: 'milky',
      userId: Number(userId),
      groupId: 20000001,
      messageType: 'group',
      message: text,
      segments: [{ type: 'text', data: { text } }],
    },
    context: {
      userMessage: text,
      history: [],
      userId: Number(userId),
      groupId: 20000001,
      messageType: 'group',
      metadata: new Map(),
    },
    source: 'qq-group',
    metadata,
  } as unknown as HookContext;
}

function makeLifecycle(): Lifecycle {
  const hookManager = { execute: async () => true } as unknown as HookManager;
  return new Lifecycle(hookManager, new ProcessStageInterceptorRegistry());
}

describe('Lifecycle command routing for bot echoes', () => {
  const reply = '对比如下：\n/nai [user] — Generate image\n/help [user] — Show available commands.';

  it('never routes the echo of a bot-sent message as a command', async () => {
    const context = makeContext(BOT_ID, reply);
    await makeLifecycle().execute(context);
    expect(context.command).toBeUndefined();
  });

  it('still routes the same text from a user', async () => {
    const context = makeContext(USER_ID, reply);
    await makeLifecycle().execute(context);
    expect(context.command?.name).toBe('nai');
  });
});
