import { describe, expect, it } from 'bun:test';
import { extractTextFromSegments } from '@/ai/utils/imageUtils';
import { expandInlineMarkers } from './inlineMarkers';

const group = { mentions: true };

describe('expandInlineMarkers', () => {
  it('turns @<QQ号> into an at segment in a group', () => {
    expect(expandInlineMarkers('@10000001 你看这个', group).segments).toEqual([
      { type: 'at', data: { qq: '10000001' } },
      { type: 'text', data: { text: ' 你看这个' } },
    ]);
  });

  it('expands a mention right after CJK text and alongside a face', () => {
    expect(expandInlineMarkers('问问@10000002[表情:微笑]', group).segments).toEqual([
      { type: 'text', data: { text: '问问' } },
      { type: 'at', data: { qq: '10000002' } },
      { type: 'face', data: { id: '14' } },
    ]);
  });

  it('expands several mentions', () => {
    const { segments } = expandInlineMarkers('@10000001 和 @10000002', group);
    expect(segments.filter((s) => s.type === 'at')).toHaveLength(2);
  });

  it('keeps @<QQ号> as text in a private chat', () => {
    expect(expandInlineMarkers('@10000001 你好', { mentions: false }).segments).toEqual([
      { type: 'text', data: { text: '@10000001 你好' } },
    ]);
  });

  it('leaves e-mail addresses, short numbers and out-of-range numbers as text', () => {
    for (const text of ['发到 test@163.com', '@1234', '@10000', '@99999999999', '@@10000001']) {
      expect(expandInlineMarkers(text, group).segments).toEqual([{ type: 'text', data: { text } }]);
    }
  });

  it('round-trips through history rendering', () => {
    const text = '@10000001 好的[表情:微笑]';
    expect(extractTextFromSegments(expandInlineMarkers(text, group).segments)).toBe(text);
  });
});
