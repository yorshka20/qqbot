import { describe, expect, it } from 'bun:test';
import type { PromptManager } from '@/ai';
import type { AgendaService } from '../AgendaService';
import { formatAgendaTrigger } from '../formatTrigger';
import { nextIntervalSlot, parseIntervalTrigger, threadEntriesForSlot } from '../intervalSchedule';
import { ScheduleFileService } from '../ScheduleFileService';

const jst = (wallClock: string) => new Date(`${wallClock}+09:00`);
const HOUR = 3_600_000;

describe('parseIntervalTrigger', () => {
  it('reads a duration and an optional window', () => {
    expect(parseIntervalTrigger('2h 09:00-23:00')).toEqual({ intervalMs: 2 * HOUR, activeHours: '09:00-23:00' });
    expect(parseIntervalTrigger('90min')).toEqual({ intervalMs: 90 * 60_000 });
  });

  it('rejects malformed input instead of guessing', () => {
    expect(parseIntervalTrigger('')).toBeNull();
    expect(parseIntervalTrigger('2 hours')).toBeNull();
    expect(parseIntervalTrigger('30s')).toBeNull();
    expect(parseIntervalTrigger('2h 9-23')).toBeNull();
    expect(parseIntervalTrigger('2h 09:00-25:00')).toBeNull();
    expect(parseIntervalTrigger('2h 09:00-23:00 extra')).toBeNull();
  });
});

describe('nextIntervalSlot', () => {
  const daytime = { intervalMs: 3 * HOUR, activeHours: '08:00-23:00' };

  it('anchors slots at the window start and counts them, end inclusive', () => {
    const slot = nextIntervalSlot(daytime, jst('2026-12-07T10:30:00'));
    expect(slot.at).toEqual(jst('2026-12-07T11:00:00'));
    expect(slot.index).toBe(2);
    expect(slot.total).toBe(6);
    expect(slot.windowStart).toEqual(jst('2026-12-07T08:00:00'));
    expect(slot.windowEnd).toEqual(jst('2026-12-07T23:00:00'));
  });

  it('picks the slot strictly after the given instant', () => {
    expect(nextIntervalSlot(daytime, jst('2026-12-07T11:00:00')).at).toEqual(jst('2026-12-07T14:00:00'));
    expect(nextIntervalSlot(daytime, jst('2026-12-07T22:00:00')).index).toBe(6);
  });

  it('skips the sleeping hours to the next window', () => {
    const slot = nextIntervalSlot(daytime, jst('2026-12-07T23:00:00'));
    expect(slot.at).toEqual(jst('2026-12-08T08:00:00'));
    expect(slot.index).toBe(1);
    expect(nextIntervalSlot(daytime, jst('2026-12-07T03:00:00')).at).toEqual(jst('2026-12-07T08:00:00'));
  });

  it('follows a window that wraps past midnight', () => {
    const night = { intervalMs: HOUR, activeHours: '22:00-02:00' };
    const slot = nextIntervalSlot(night, jst('2026-12-08T00:30:00'));
    expect(slot.at).toEqual(jst('2026-12-08T01:00:00'));
    expect(slot.index).toBe(4);
    expect(slot.total).toBe(5);
    expect(slot.windowStart).toEqual(jst('2026-12-07T22:00:00'));
  });

  it('treats no window as the whole day without a duplicate slot at midnight', () => {
    const slot = nextIntervalSlot({ intervalMs: 6 * HOUR }, jst('2026-12-07T19:00:00'));
    expect(slot.total).toBe(4);
    expect(slot.index).toBe(1);
    expect(slot.at).toEqual(jst('2026-12-08T00:00:00'));
  });
});

describe('threadEntriesForSlot', () => {
  const slot = nextIntervalSlot({ intervalMs: HOUR, activeHours: '08:00-12:00' }, jst('2026-12-07T09:30:00'));
  const entry = { at: jst('2026-12-07T09:00:00').toISOString(), round: 2, text: '第二次' };

  it('keeps the entries of the same window', () => {
    expect(threadEntriesForSlot({ windowStart: slot.windowStart.toISOString(), entries: [entry] }, slot)).toEqual([
      entry,
    ]);
  });

  it('drops a thread left over from an earlier window', () => {
    const yesterday = jst('2026-12-06T08:00:00').toISOString();
    expect(threadEntriesForSlot({ windowStart: yesterday, entries: [entry] }, slot)).toEqual([]);
    expect(threadEntriesForSlot(undefined, slot)).toEqual([]);
  });
});

describe('schedule.md interval trigger', () => {
  const service = new ScheduleFileService('/nonexistent', {} as AgendaService, {} as PromptManager);

  it('parses an interval section and formats it back to the same trigger', () => {
    const [item] = service.parseSchedule(`## 周期提醒
- 触发: \`interval 90m 09:00-21:00\`
- 用户: \`10000001\`

提醒我起来活动一下。
`);
    expect(item).toMatchObject({
      triggerType: 'interval',
      intervalMs: 90 * 60_000,
      activeHours: '09:00-21:00',
      userId: '10000001',
    });
    expect(formatAgendaTrigger(item)).toBe('interval 90m 09:00-21:00');
  });

  it('skips a section whose interval cannot be parsed', () => {
    expect(service.parseSchedule('## 坏的\n- 触发: `interval soon`\n\n做点什么。\n')).toEqual([]);
  });
});
