// Inline markers the model writes in reply text, expanded into real segments before sending.

import { expandFaceMarkers } from './qqFace';
import type { AtSegment, MessageSegment, TextSegment } from './types';

/**
 * `@<QQ号>` is the canonical text form of a mention in both directions: inbound rendering
 * (`MilkyMessageSegmentParser`, `MessageParser`), the marker the model writes, and what
 * `extractTextFromSegments` puts into history.
 *
 * The lookbehind keeps an e-mail address (`name@163.com`) or a chained `@@` from matching;
 * CJK text directly before the `@` is not a word character, so `你好@10000001` still matches.
 * The digit bounds and range are Milky's `ZUin` (10001–4294967295); a number outside it would
 * fail the whole send, so it stays text.
 */
const MENTION_MARKER = /(?<![\w.@])@(\d{5,10})(?!\d)/g;
const MIN_UIN = 10001;
const MAX_UIN = 4294967295;

export interface InlineMarkerOptions {
  /** A mention only exists in a group chat; in a private chat `@<QQ号>` stays text. */
  mentions: boolean;
}

export interface InlineMarkerExpansion {
  segments: MessageSegment[];
  /** Face names the model used that resolve to nothing; dropped from the text, worth logging. */
  unresolvedFaces: string[];
}

/** Expand `[表情:名字]` into face segments and, when enabled, `@<QQ号>` into at segments. */
export function expandInlineMarkers(text: string, options: InlineMarkerOptions): InlineMarkerExpansion {
  const { segments, unresolved } = expandFaceMarkers(text);
  return {
    segments: options.mentions ? segments.flatMap(expandMentionsInSegment) : segments,
    unresolvedFaces: unresolved,
  };
}

function expandMentionsInSegment(segment: MessageSegment): MessageSegment[] {
  if (segment.type !== 'text') {
    return [segment];
  }
  const text = segment.data.text;
  const out: MessageSegment[] = [];
  let cursor = 0;
  for (const match of text.matchAll(MENTION_MARKER)) {
    const uin = Number(match[1]);
    if (uin < MIN_UIN || uin > MAX_UIN) {
      continue;
    }
    const index = match.index ?? 0;
    if (index > cursor) {
      out.push({ type: 'text', data: { text: text.slice(cursor, index) } } satisfies TextSegment);
    }
    out.push({ type: 'at', data: { qq: match[1] } } satisfies AtSegment);
    cursor = index + match[0].length;
  }
  if (cursor === 0) {
    return [segment];
  }
  if (cursor < text.length) {
    out.push({ type: 'text', data: { text: text.slice(cursor) } });
  }
  return out;
}
