// Renders VKB's /chat/context result as the text inside <glossary>.
//
// The chat LLM has no notion of VKB's schema, so keys, occurrence ids, dates,
// bvids and match scores never appear. Terms keep the order they occur in the
// sentence; they are literal name hits, and the prompt tells the LLM to judge
// relevance itself. A name with several meanings lists them as ①②….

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
  description: '简介',
  subtitle: '字幕',
  title: '标题',
};

const CIRCLED = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨', '⑩'];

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
  const head = [`「${surface}」`];
  if (term.match === 'semantic') {
    head.push('可能相关（原话里没有这个词）');
  }
  const sayings = renderSayings(term.sayings ?? []);

  if (term.senses.length === 0) {
    if (!sayings) {
      return '';
    }
    head.push('无词条');
    return [joinParts(head), sayings].join('\n');
  }

  if (term.senses.length === 1) {
    const [sense] = term.senses;
    head.push(...senseHeadParts(sense, surface));
    const lines = [joinParts(head), ...senseBody(sense, options, extra.get(sense.key) ?? [], '')];
    if (sayings) {
      lines.push(sayings);
    }
    return lines.join('\n');
  }

  head.push('一写多义');
  const lines = [joinParts(head)];
  term.senses.forEach((sense, i) => {
    lines.push(`${CIRCLED[i] ?? `(${i + 1})`} ${joinParts(senseHeadParts(sense, surface))}`);
    lines.push(...senseBody(sense, options, extra.get(sense.key) ?? [], '  '));
  });
  if (sayings) {
    lines.push(sayings);
  }
  return lines.join('\n');
}

function senseHeadParts(sense: VKBSense, surface: string): string[] {
  const name = sense.name.trim();
  const kind = KIND_LABEL[sense.kind];
  const parts = [name && name !== surface ? `${kind}「${name}」` : kind];
  const variants = (sense.variants ?? []).filter((v) => v !== surface && v !== name);
  if (variants.length > 0) {
    parts.push(`又作 ${variants.join(' / ')}`);
  }
  parts.push(`${sense.first_seen} 起`);
  parts.push(sense.recent_cases_30d > 0 ? `近 30 天 ${sense.recent_cases_30d} 例` : '近 30 天没人用');
  return parts;
}

function senseBody(sense: VKBSense, options: GlossaryRenderOptions, extra: VKBExample[], indent: string): string[] {
  const lines: string[] = [];
  const definition = sense.definition?.trim();
  if (definition) {
    lines.push(`${indent}释义${sense.definition_checked ? '' : '（未核对）'}：${oneLine(definition)}`);
  } else {
    lines.push(`${indent}释义：暂无`);
  }
  const shown = new Set(sense.examples.map((e) => e.id));
  const examples = [...sense.examples, ...extra.filter((e) => !shown.has(e.id))];
  if (examples.length > 0) {
    lines.push(`${indent}用法：`);
    for (const e of examples) {
      lines.push(...renderExample(e, options, `${indent}- `, `${indent}  `));
    }
  }
  return lines;
}

function renderExample(e: VKBExample, options: GlossaryRenderOptions, lead: string, cont: string): string[] {
  const text = truncate(oneLine(e.text), options.maxExampleLen);
  const lines = [`${lead}${SOURCE_LABEL[e.source_type]}：${text}`];
  const reply = e.reply ? oneLine(e.reply.replace(REPLY_PREFIX, '')) : '';
  if (reply) {
    lines.push(`${cont}↳ 回复：${truncate(reply, options.maxExampleLen)}`);
  }
  return lines;
}

function renderSayings(sayings: VKBSaying[]): string {
  const parts = sayings
    .map((s) => ({ claim: oneLine(s.claim), videos: s.videos }))
    .filter((s) => s.claim)
    .map((s) => `「${s.claim}」（${s.videos} 个视频）`);
  return parts.length > 0 ? `视频里的说法：${parts.join('；')}` : '';
}

function renderRiffs(riffs: VKBRiff[], options: GlossaryRenderOptions): string {
  if (riffs.length === 0) {
    return '';
  }
  const lines = ['可接的梗（常和上面的话题一起出现，用不用自己定）：'];
  for (const r of riffs) {
    const definition = r.definition?.trim();
    const gloss = definition ? `：${oneLine(definition)}${r.definition_checked ? '' : '（未核对）'}` : '';
    lines.push(`- 「${r.name}」接「${r.for}」${gloss}`);
    lines.push(...renderExample(r.example, options, '  ', '  '));
  }
  return lines.join('\n');
}

// A full-width closing bracket already separates visually: 「甲」· 梗 · 2024-03 起.
function joinParts(parts: string[]): string {
  return parts.reduce((acc, part) => (acc === '' ? part : `${acc}${acc.endsWith('」') ? '· ' : ' · '}${part}`), '');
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
