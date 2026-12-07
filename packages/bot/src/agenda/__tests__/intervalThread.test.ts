import 'reflect-metadata';
import { afterEach, describe, expect, it } from 'bun:test';
import type { Config } from '@/core/config';
import type { DatabaseManager } from '@/database/DatabaseManager';
import { ActionHandlerRegistry } from '../ActionHandlerRegistry';
import { AgendaService } from '../AgendaService';
import type { AgentLoop } from '../AgentLoop';
import { InternalEventBus } from '../InternalEventBus';
import { type IntervalSlot, nextIntervalSlot } from '../intervalSchedule';
import type { AgendaEventContext, AgendaItem } from '../types';

const jst = (wallClock: string) => new Date(`${wallClock}+09:00`);

function makeService(replies: Array<string | null>) {
  const rows = new Map<string, AgendaItem>();
  const accessor = {
    find: async () => [...rows.values()],
    findById: async (id: string) => rows.get(id) ?? null,
    create: async (data: AgendaItem) => {
      const row = { ...data, createdAt: new Date(), updatedAt: new Date() };
      rows.set(row.id, row);
      return row;
    },
    update: async (id: string, data: Partial<AgendaItem>) => {
      const row = { ...(rows.get(id) as AgendaItem), ...data };
      rows.set(id, row);
      return row;
    },
    delete: async (id: string) => rows.delete(id),
  };
  const databaseManager = {
    getAdapter: () => ({ isConnected: () => true, getModel: () => accessor }),
  } as unknown as DatabaseManager;
  const seen: AgendaItem[] = [];
  const agentLoop = {
    run: async (item: AgendaItem) => {
      seen.push(item);
      return replies.shift() ?? null;
    },
  } as unknown as AgentLoop;
  const config = { getBotUserId: () => 10000003 } as unknown as Config;
  const service = new AgendaService(databaseManager, agentLoop, new InternalEventBus(), new ActionHandlerRegistry(), config);
  const fire = (item: AgendaItem, slot: IntervalSlot) =>
    (service as unknown as { fireItem(i: AgendaItem, c: AgendaEventContext): Promise<void> }).fireItem(item, {
      eventType: 'interval',
      userId: item.userId,
      botSelfId: '10000003',
      slot,
    });
  return { service, rows, seen, fire };
}

let stop: (() => void) | undefined;
afterEach(() => stop?.());

describe('AgendaService interval thread', () => {
  const spec = { intervalMs: 3_600_000, activeHours: '09:00-12:00' };

  it('appends each run to the window thread and starts over in the next window', async () => {
    const { service, rows, seen, fire } = makeService(['第一次', null, '新的一天']);
    stop = () => service.stop();
    const item = await service.createItem({
      name: '周期提醒',
      userId: '10000001',
      triggerType: 'interval',
      ...spec,
      intent: '提醒喝水',
      cooldownMs: 60_000,
      maxSteps: 3,
      enabled: true,
    });

    await fire(item, nextIntervalSlot(spec, jst('2026-12-07T08:59:00')));
    await fire(item, nextIntervalSlot(spec, jst('2026-12-07T09:30:00')));

    const today = rows.get(item.id)?.runThread;
    expect(today?.windowStart).toBe(jst('2026-12-07T09:00:00').toISOString());
    expect(today?.entries.map(({ round, text }) => ({ round, text }))).toEqual([
      { round: 1, text: '第一次' },
      { round: 2, text: null },
    ]);
    expect(seen[1].runThread?.entries).toHaveLength(1);

    await fire(item, nextIntervalSlot(spec, jst('2026-12-07T13:00:00')));

    const tomorrow = rows.get(item.id)?.runThread;
    expect(tomorrow?.windowStart).toBe(jst('2026-12-08T09:00:00').toISOString());
    expect(tomorrow?.entries.map(({ round, text }) => ({ round, text }))).toEqual([{ round: 1, text: '新的一天' }]);
  });

  it('is not held back by the cooldown, which the slots already space out', async () => {
    const { service, seen, fire } = makeService(['a', 'b']);
    stop = () => service.stop();
    const item = await service.createItem({
      name: '周期提醒',
      userId: '10000001',
      triggerType: 'interval',
      ...spec,
      intent: '提醒喝水',
      cooldownMs: 24 * 3_600_000,
      maxSteps: 3,
      enabled: true,
    });

    await fire(item, nextIntervalSlot(spec, jst('2026-12-07T08:59:00')));
    await fire(item, nextIntervalSlot(spec, jst('2026-12-07T09:30:00')));

    expect(seen).toHaveLength(2);
  });
});
