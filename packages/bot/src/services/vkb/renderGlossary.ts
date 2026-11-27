// Renders VKB's /chat/context result as the text inside <glossary>.
//
// Every fact sits on its own labelled line so the chat LLM never has to guess
// what a bare value means. VKB's schema (keys, occurrence ids, dates of single
// examples, bvids, match scores) never appears. Terms keep the order they occur
// in the sentence; they are literal name hits, and the prompt tells the LLM to
// judge relevance itself. Definitions are rendered whole: their origin and
// usage clauses are what the LLM riffs on.

import type { VKBExample, VKBRiff, VKBSaying, VKBSense, VKBSenseKind, VKBSourceType, VKBTerm } from './types';

export interface GlossaryRenderOptions {
  maxExampleLen: number;
  maxRiffs: number;
}

/** Extra examples fetched from /examples for one sense, keyed by sense key. */
export type ExtraExamples = Map<string, VKBExample[]>;

const KIND_LABEL: Record<VKBSenseKind, string> = {
  concept: '概念',
  event: '事件',
  meme: '梗',
  person: '人物',
  term: '术语',
};

const SOURCE_LABEL: Record<VKBSourceType, string> = {
  comment: '评论',
  danmaku: '弹幕',
  description: '视频简介',
  subtitle: '视频字幕',
  title: '视频标题',
};

// VKB stores a reply as the raw comment text, which starts with the
// "回复 @<nickname> :" addressing prefix. The nickname is a real user's and
// carries nothing for the LLM.
const REPLY_PREFIX = /^回复\s*@[^:：]*[:：]\s*/;

export function renderGlossary(
  terms: VKBTerm[],
  riffs: VKBRiff[],
  options: GlossaryRenderOptions,
  extra: ExtraExamples = new Map(),
): string {
  const blocks = terms.map((t) => renderTerm(t, options, extra)).filter((b) => b !== '');
  if (blocks.length === 0) {
    return '';
  }
  const riffBlock = renderRiffs(riffs.slice(0, options.maxRiffs), options);
  if (riffBlock) {
    blocks.push(riffBlock);
  }
  return blocks.join('\n\n');
}

function renderTerm(term: VKBTerm, options: GlossaryRenderOptions, extra: ExtraExamples): string {
  const surface = term.surface.trim();
  if (!surface) {
    return '';
  }
  // A sense with neither a definition nor an example tells the LLM nothing
  // beyond the name it already sees.
  const senses = term.senses.filter((s) => s.definition?.trim() || s.examples.length > 0 || extra.has(s.key));
  const sayings = renderSayings(term.sayings ?? []);
  if (senses.length === 0 && sayings.length === 0) {
    return '';
  }

  const lines: string[] = [];
  if (senses.length === 1) {
    lines.push(`### ${surface}（${senseTitle(senses[0], surface)}）`);
  } else {
    lines.push(`### ${surface}`);
  }
  if (term.match === 'semantic') {
    lines.push('注意：原话里没有这个词，是按意思找到的，很可能无关。');
  }

  if (senses.length === 0) {
    lines.push('没有词条，只知道视频里有这些说法：', ...sayings);
    return lines.join('\n');
  }

  if (senses.length === 1) {
    lines.push(...senseBody(senses[0], surface, options, extra.get(senses[0].key) ?? []));
  } else {
    lines.push(`这个词有 ${senses.length} 个意思，结合对话判断说的是哪一个：`);
    senses.forEach((sense, i) => {
      lines.push('', `【意思 ${i + 1}】${senseTitle(sense, surface)}`);
      lines.push(...senseBody(sense, surface, options, extra.get(sense.key) ?? []));
    });
  }
  if (sayings.length > 0) {
    lines.push('视频里的说法：', ...sayings);
  }
  return lines.join('\n');
}

/** "梗" when the sense is named like the surface, else "人物：科比·布莱恩特". */
function senseTitle(sense: VKBSense, surface: string): string {
  const name = sense.name.trim();
  const kind = KIND_LABEL[sense.kind];
  return name && name !== surface ? `${kind}：${name}` : kind;
}

function senseBody(sense: VKBSense, surface: string, options: GlossaryRenderOptions, extra: VKBExample[]): string[] {
  const lines: string[] = [];
  const name = sense.name.trim();
  const variants = (sense.variants ?? []).filter((v) => v !== surface && v !== name);
  if (variants.length > 0) {
    lines.push(`别名：${variants.join('、')}`);
  }
  const usage = usageLine(sense);
  if (usage) {
    lines.push(usage);
  }
  const definition = sense.definition?.trim();
  if (definition) {
    lines.push(`释义${sense.definition_checked ? '' : '（未核对，可能不准）'}：${oneLine(definition)}`);
  } else {
    lines.push('释义：暂无');
  }
  const shown = new Set(sense.examples.map((e) => e.id));
  const examples = [...sense.examples, ...extra.filter((e) => !shown.has(e.id))];
  if (examples.length > 0) {
    lines.push('真实用例：');
    for (const e of examples) {
      lines.push(...renderExample(e, options, '- ', '  '));
    }
  }
  return lines;
}

function usageLine(sense: VKBSense): string {
  if (sense.cases === 0) {
    return '';
  }
  const since = sense.first_seen ? `最早见于 ${sense.first_seen}，` : '';
  const recent = sense.recent_cases_30d > 0 ? `近 30 天 ${sense.recent_cases_30d} 条` : '近 30 天没有新用例';
  return `热度：${since}共 ${sense.cases} 条用例，${recent}`;
}

function renderExample(e: VKBExample, options: GlossaryRenderOptions, lead: string, indent: string): string[] {
  const text = truncate(oneLine(e.text), options.maxExampleLen);
  const lines = [`${lead}[${SOURCE_LABEL[e.source_type]}] ${text}`];
  const reply = e.reply ? oneLine(e.reply.replace(REPLY_PREFIX, '')) : '';
  if (reply) {
    lines.push(`${indent}有人回复：${truncate(reply, options.maxExampleLen)}`);
  }
  return lines;
}

function renderSayings(sayings: VKBSaying[]): string[] {
  return sayings
    .map((s) => ({ claim: oneLine(s.claim), videos: s.videos }))
    .filter((s) => s.claim)
    .map((s) => `- ${s.claim}（${s.videos} 个视频这么说）`);
}

function renderRiffs(riffs: VKBRiff[], options: GlossaryRenderOptions): string {
  if (riffs.length === 0) {
    return '';
  }
  const lines = ['### 可以顺带接的梗（可选，不合适就不用）'];
  for (const r of riffs) {
    lines.push('', `${r.name}（常和「${r.for}」一起出现）`);
    const definition = r.definition?.trim();
    if (definition) {
      lines.push(`释义${r.definition_checked ? '' : '（未核对，可能不准）'}：${oneLine(definition)}`);
    }
    lines.push('真实用例：', ...renderExample(r.example, options, '- ', '  '));
  }
  return lines.join('\n');
}

function oneLine(s: string): string {
  return s.trim().replace(/\s+/g, ' ');
}

function truncate(s: string, max: number): string {
  if (s.length <= max) {
    return s;
  }
  return `${s.slice(0, max - 1)}…`;
}
