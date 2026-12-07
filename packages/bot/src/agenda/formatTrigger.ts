import { formatIntervalTrigger } from './intervalSchedule';
import type { AgendaItem } from './types';

/** An item's trigger in the schedule.md `- 触发:` syntax (onMessage, which the file cannot express, is described). */
export function formatAgendaTrigger(
  item: Pick<
    AgendaItem,
    | 'triggerType'
    | 'cronExpr'
    | 'triggerAt'
    | 'intervalMs'
    | 'activeHours'
    | 'eventType'
    | 'watchKeywords'
    | 'watchUserId'
  >,
): string {
  switch (item.triggerType) {
    case 'cron':
      return `cron ${item.cronExpr ?? ''}`;
    case 'once':
      return `once ${item.triggerAt ?? ''}`;
    case 'interval':
      return formatIntervalTrigger({ intervalMs: item.intervalMs ?? 0, activeHours: item.activeHours });
    case 'onEvent':
      return `onEvent ${item.eventType ?? ''}`;
    case 'onMessage': {
      const parts: string[] = [];
      if (item.watchKeywords) parts.push(`关键词 ${item.watchKeywords}`);
      if (item.watchUserId) parts.push(`用户 ${item.watchUserId}`);
      return `onMessage ${parts.join(' + ')}`;
    }
  }
}
