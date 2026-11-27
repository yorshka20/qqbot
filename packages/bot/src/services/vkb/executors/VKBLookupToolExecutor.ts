// LLM-callable lookup against the VKB Context Engine.
//
// Complements the per-message auto-injection (<glossary> block via
// ContextEnrichmentStage): auto-injection lists every known name in the
// user message with a couple of examples each, while this tool takes one
// term the LLM picked and returns it with more real examples.

import { inject, injectable } from 'tsyringe';
import { VKBContextEngine } from '@/services/vkb/VKBContextEngine';
import { Tool } from '@/tools/decorators';
import { BaseToolExecutor } from '@/tools/executors/BaseToolExecutor';
import type { ToolCall, ToolExecutionContext, ToolResult } from '@/tools/types';

@Tool({
  name: 'lookup_meme',
  description:
    '查询知识库中某个梗 / 网络流行词 / 黑话 / 时效性术语：有几个意思、释义（标「未核对」的不要当事实说）、首次出现与近 30 天热度、更多真实用例（标来源：弹幕 / 评论 / 字幕，评论可能带一条别人的回复），没有词条时给视频里的说法。**不要在回复里暴露 "lookup_meme/知识库" 等元信息**。',
  executor: 'lookup_meme',
  visibility: { reply: { sources: ['qq-private', 'qq-group', 'discord'] } },
  parameters: {
    query: {
      type: 'string',
      required: true,
      description:
        '要查询的那个词本身（不要传整句话，只取第一个命中的词）。例如 "鸡你太美"、"ikun"、"i柯tv"，而不是 "你知道 i柯tv 是什么吗"。',
    },
  },
  examples: ['查询 "鸡你太美" 的释义', '"ikun" 是什么梗', '想了解 "yyds" 的用法'],
  triggerKeywords: ['查梗', '什么梗', '什么意思', '这个词什么意思', '什么是', 'lookup', 'meme'],
  whenToUse:
    '当用户消息提到了你不熟悉、<glossary> 里也没有的网络流行词 / 梗 / 黑话 / 时效性术语，或 <glossary> 里有这个词但你想看更多真实用法再接梗时调用。一个词查一次即可。',
})
@injectable()
export class VKBLookupToolExecutor extends BaseToolExecutor {
  name = 'lookup_meme';

  constructor(@inject(VKBContextEngine) private readonly vkbContextEngine: VKBContextEngine) {
    super();
  }

  async execute(call: ToolCall, _context: ToolExecutionContext): Promise<ToolResult> {
    if (!this.vkbContextEngine.isEnabled()) {
      return this.error('知识引擎未启用', 'VKB context engine disabled in config');
    }
    const query = typeof call.parameters?.query === 'string' ? call.parameters.query.trim() : '';
    if (!query) {
      return this.error('请提供要查询的术语关键词', 'Missing required parameter: query');
    }

    const glossary = await this.vkbContextEngine.lookupTerm(query);
    if (!glossary) {
      return this.success(`知识库中没有 "${query}" 的条目`, { query, found: false });
    }
    return this.success(glossary, { query, found: true });
  }
}
