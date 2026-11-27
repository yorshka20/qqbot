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
  it('renders a single-meaning term as labelled lines with sourced examples', () => {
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
        '### 甲梗（梗）',
        '热度：最早见于 2024-03，共 10 条用例，近 30 天 4 条',
        '释义：测试用的梗释义。',
        '真实用例：',
        '- [弹幕] 甲梗来了',
        '- [评论] 楼主说 甲梗',
        '  有人回复：我也是甲梗',
      ].join('\n'),
    );
    expect(out).not.toContain('测试用户甲');
  });

  it('lists several meanings with their own fields and marks unchecked definitions', () => {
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
            }),
          ],
        }),
      ],
      [],
      options,
    );
    expect(out).toStartWith('### 乙\n这个词有 2 个意思，结合对话判断说的是哪一个：\n\n【意思 1】梗\n');
    expect(out).toContain('释义（未核对，可能不准）：测试用的梗释义。');
    expect(out).toContain('【意思 2】人物：乙某人\n别名：小乙\n热度：最早见于 2024-03，共 10 条用例，近 30 天没有新用例\n释义：暂无');
  });

  it('drops meanings with nothing to show and renders a sayings-only name', () => {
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
        term({
          surface: '丁',
          senses: [sense({ name: '丁', definition: undefined, examples: [], cases: 0, first_seen: undefined })],
        }),
      ],
      [],
      options,
    );
    expect(out).toBe(
      ['### 丙6', '没有词条，只知道视频里有这些说法：', '- 丙6 是一款游戏。（3 个视频这么说）', '- 丙6 跳票了。（1 个视频这么说）'].join(
        '\n',
      ),
    );
  });

  it('keeps a definition-less meaning that has sayings', () => {
    const out = renderGlossary(
      [term({ senses: [sense({ definition: undefined })], sayings: [{ claim: '甲梗是个说法。', videos: 2 }] })],
      [],
      options,
    );
    expect(out).toContain('释义：暂无');
    expect(out).toEndWith('视频里的说法：\n- 甲梗是个说法。（2 个视频这么说）');
  });

  it('warns on semantic hits and never renders scores', () => {
    const out = renderGlossary([term({ match: 'semantic', start: -1, score: 0.91 })], [], options);
    expect(out).toContain('### 甲梗（梗）\n注意：原话里没有这个词，是按意思找到的，很可能无关。');
    expect(out).not.toContain('0.91');
  });

  it('renders definitions whole but truncates long examples', () => {
    const long = '长'.repeat(300);
    const out = renderGlossary(
      [term({ senses: [sense({ definition: long, examples: [example(1, '很'.repeat(60))] })] })],
      [],
      { maxExampleLen: 10, maxRiffs: 2 },
    );
    expect(out).toContain(`释义：${long}`);
    expect(out).toContain(`- [弹幕] ${'很'.repeat(9)}…`);
  });

  it('appends riffs capped by maxRiffs', () => {
    const riff = (name: string): VKBRiff => ({
      key: `meme:${name}`,
      name,
      definition_checked: false,
      definition: '可接的梗释义',
      for: '甲梗',
      via: 'same_videos',
      recent_cases_30d: 9,
      example: example(9, '戊来了'),
    });
    const out = renderGlossary([term({})], [riff('戊'), riff('己')], { ...options, maxRiffs: 1 });
    expect(out).toContain(
      '### 可以顺带接的梗（可选，不合适就不用）\n\n戊（常和「甲梗」一起出现）\n释义（未核对，可能不准）：可接的梗释义\n真实用例：\n- [弹幕] 戊来了',
    );
    expect(out).not.toContain('己');
  });

  it('merges extra examples without repeating ones already shown', () => {
    const extra = new Map([['meme:00000001', [example(1, '甲梗来了'), example(5, '更多甲梗')]]]);
    const out = renderGlossary([term({})], [], options, extra);
    expect(out.match(/甲梗来了/g)?.length).toBe(1);
    expect(out).toContain('- [弹幕] 更多甲梗');
  });

  it('returns empty for no terms, even when riffs exist', () => {
    expect(renderGlossary([], [], options)).toBe('');
  });
});
