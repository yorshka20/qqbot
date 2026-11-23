import type { PromptInjectionProducer } from '@/conversation/promptInjection/types';
import type { PromptManager } from '../PromptManager';

/**
 * QQ mention producer — renders `llm.mention_usage`, which teaches the `@<QQ号>` marker.
 *
 * Scoped to QQ groups because the marker only expands there: a mention has no meaning in a
 * private chat, and on another protocol the number would reach the chat as literal text.
 */
export function createMentionUsageProducer(deps: { promptManager: PromptManager }): PromptInjectionProducer {
  const fragment = deps.promptManager.render('llm.mention_usage') ?? '';
  return {
    name: 'mention-usage',
    layer: 'scene',
    priority: 21,
    applicableSources: ['qq-group'],
    produce() {
      return fragment ? { producerName: 'mention-usage', priority: 21, fragment } : null;
    },
  };
}
