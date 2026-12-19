import { describe, expect, it } from 'bun:test';
import type { PromptInjectionContext } from '@/conversation/promptInjection/types';
import { HookMetadataMap } from '@/hooks/metadata';
import type { PromptManager } from '../../PromptManager';
import { createBaselineProducer } from '../BaselineProducer';

async function renderedFragment(whitelistGroup: boolean): Promise<string | undefined> {
  const metadata = new HookMetadataMap();
  metadata.set('whitelistGroupCapabilities', ['reply']);
  if (whitelistGroup) {
    metadata.set('whitelistGroup', true);
  }
  const promptManager = {
    render: () => 'LIMITED',
    renderBasePrompt: (options: { whitelistLimitedFragment?: string }) => `base:${options.whitelistLimitedFragment}`,
  } as unknown as PromptManager;
  const ctx = { hookContext: { metadata }, introspection: false } as unknown as PromptInjectionContext;
  return (await createBaselineProducer({ promptManager }).produce(ctx))?.fragment;
}

describe('BaselineProducer whitelist-limited fragment', () => {
  it('is injected for a whitelisted group with limited capabilities', async () => {
    expect(await renderedFragment(true)).toBe('base:LIMITED');
  });

  it('is left out for an admin calling from a non-whitelisted group', async () => {
    expect(await renderedFragment(false)).toBe('base:');
  });
});
