import { describe, expect, it } from 'bun:test';
import { renderGlossary } from '../renderGlossary';
import type { VKBExample, VKBRiff, VKBSense, VKBTerm } from '../types';

const options = { maxExampleLen: 40, maxRiffs: 2 };

function example(id: number, text: string, extra: Partial<VKBExample> = {}): VKBExample {
  return { id, text, source_type: 'danmaku', pub_date: '2026-11-01', ...extra };
}

function sense(overrides: Partial<VKBSense>): VKBSense {
  return {
    key: 'meme:00000001',
    name: '甲梗',
    kind: 'meme',
    definition: '测试用的梗释义。',
    definition_checked: true,
    first_seen: '2024-03',
    cases: 10,
    recent_cases_30d: 4,
    examples: [example(1, '甲梗来了')],
    ...overrides,
  };
}

function term(overrides: Partial<VKBTerm>): VKBTerm {
  return { surface: '甲梗', start: 0, match: 'alias', senses: [sense({})], ...overrides };
}

describe('renderGlossary', () => {
  it('renders a single-meaning term with header, definition and sourced examples', () => {
    const out = renderGlossary(
      [
        term({
          senses: [
            sense({
              examples: [
                example(1, '甲梗来了'),
                example(2, '楼主说\n甲梗', { source_type: 'comment', reply: '回复 @测试用户甲 :我也是甲梗' }),
              ],
            }),
          ],
        }),
      ],
      [],
      options,
    );
    expect(out).toBe(
      [
        '「甲梗」· 梗 · 2024-03 起 · 近 30 天 4 例',
        '释义：测试用的梗释义。',
        '用法：',
        '- 弹幕：甲梗来了',
        '- 评论：楼主说 甲梗',
        '  ↳ 回复：我也是甲梗',
      ].join('\n'),
    );
    expect(out).not.toContain('测试用户甲');
  });

  it('lists several meanings as ①② and marks unchecked definitions', () => {
    const out = renderGlossary(
      [
        term({
          surface: '乙',
          senses: [
            sense({ key: 'meme:1', name: '乙', definition_checked: false }),
            sense({
              key: 'person:2',
              name: '乙某人',
              kind: 'person',
              variants: ['乙', '小乙'],
              recent_cases_30d: 0,
              definition: undefined,
              examples: [],
            }),
          ],
        }),
      ],
      [],
      options,
    );
    expect(out).toContain('「乙」· 一写多义');
    expect(out).toContain('① 梗 · 2024-03 起');
    expect(out).toContain('  释义（未核对）：测试用的梗释义。');
    expect(out).toContain('② 人物「乙某人」· 又作 小乙 · 2024-03 起 · 近 30 天没人用');
    expect(out).toContain('  释义：暂无');
  });

  it('renders a sayings-only name and keeps definition-less terms', () => {
    const out = renderGlossary(
      [
        term({
          surface: '丙6',
          match: 'statement_name',
          senses: [],
          sayings: [
            { claim: '丙6 是一款游戏。', videos: 3 },
            { claim: '丙6 跳票了。', videos: 1 },
          ],
        }),
        term({ surface: '丁', senses: [sense({ name: '丁', definition: undefined })], sayings: [{ claim: '丁是个说法。', videos: 2 }] }),
      ],
      [],
      options,
    );
    expect(out).toContain('「丙6」· 无词条\n视频里的说法：「丙6 是一款游戏。」（3 个视频）；「丙6 跳票了。」（1 个视频）');
    expect(out).toContain('释义：暂无');
    expect(out).toContain('视频里的说法：「丁是个说法。」（2 个视频）');
  });

  it('flags semantic hits and never renders scores', () => {
    const out = renderGlossary([term({ match: 'semantic', start: -1, score: 0.91 })], [], options);
    expect(out).toContain('「甲梗」· 可能相关（原话里没有这个词） · 梗');
    expect(out).not.toContain('0.91');
  });

  it('appends riffs, capped by maxRiffs, and truncates long examples', () => {
    const riff = (name: string): VKBRiff => ({
      key: `meme:${name}`,
      name,
      definition_checked: false,
      definition: '可接的梗释义',
      for: '甲梗',
      via: 'same_videos',
      recent_cases_30d: 9,
      example: example(9, '很'.repeat(60)),
    });
    const out = renderGlossary([term({})], [riff('戊'), riff('己')], { maxExampleLen: 10, maxRiffs: 1 });
    expect(out).toContain('可接的梗');
    expect(out).toContain('- 「戊」接「甲梗」：可接的梗释义（未核对）');
    expect(out).toContain(`  弹幕：${'很'.repeat(9)}…`);
    expect(out).not.toContain('「己」');
  });

  it('merges extra examples without repeating ones already shown', () => {
    const extra = new Map([['meme:00000001', [example(1, '甲梗来了'), example(5, '更多甲梗')]]]);
    const out = renderGlossary([term({})], [], options, extra);
    expect(out.match(/甲梗来了/g)?.length).toBe(1);
    expect(out).toContain('- 弹幕：更多甲梗');
  });

  it('returns empty for no terms, even when riffs exist', () => {
    expect(renderGlossary([], [], options)).toBe('');
  });
});
