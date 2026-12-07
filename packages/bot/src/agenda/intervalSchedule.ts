// Interval trigger: fire every `intervalMs` inside a daily active window (DATE_TIMEZONE wall clock).
//
// Slots are anchored at the window start (start, start + interval, ... up to the window end),
// so they are the same after a restart and the k-th slot of a window is always the same
// clock time. A window whose end is earlier than its start wraps past midnight; no window,
// or start == end, is the whole day with the end excluded (it is the next day's start).

import { dateInTimezone, formatDateTimeShort, parseDuration } from '@qqbot/shared';
import type { AgendaRunEntry, AgendaRunThread } from './types';

const MINUTES_PER_DAY = 24 * 60;
const ACTIVE_HOURS_RE = /^([01]?\d|2[0-4]):([0-5]\d)-([01]?\d|2[0-4]):([0-5]\d)$/;

export interface IntervalSpec {
  intervalMs: number;
  /** `HH:MM-HH:MM`; absent means the whole day */
  activeHours?: string;
}

/** One firing of an interval item: which slot of which window it is */
export interface IntervalSlot {
  at: Date;
  /** 1-based position of this slot in its window */
  index: number;
  /** Number of slots the window holds */
  total: number;
  windowStart: Date;
  windowEnd: Date;
}

/** Parse the `interval <duration> [HH:MM-HH:MM]` trigger body. Returns null when malformed. */
export function parseIntervalTrigger(body: string): IntervalSpec | null {
  const [durationRaw, activeHours, ...rest] = body.trim().split(/\s+/);
  if (!durationRaw || rest.length > 0) {
    return null;
  }
  let intervalMs: number;
  try {
    intervalMs = parseDuration(durationRaw);
  } catch {
    return null;
  }
  if (intervalMs < 60_000) {
    return null;
  }
  if (activeHours !== undefined && !parseActiveHours(activeHours)) {
    return null;
  }
  return activeHours ? { intervalMs, activeHours } : { intervalMs };
}

/** `HH:MM-HH:MM` → minutes since midnight. 24:00 is allowed as an end. */
export function parseActiveHours(raw: string): { startMin: number; endMin: number } | null {
  const m = raw.trim().match(ACTIVE_HOURS_RE);
  if (!m) {
    return null;
  }
  const startMin = Number(m[1]) * 60 + Number(m[2]);
  const endMin = Number(m[3]) * 60 + Number(m[4]);
  if (startMin >= MINUTES_PER_DAY || endMin > MINUTES_PER_DAY) {
    return null;
  }
  return { startMin, endMin };
}

export function formatIntervalTrigger(spec: IntervalSpec): string {
  const minutes = spec.intervalMs / 60_000;
  const duration = Number.isInteger(minutes) ? `${minutes}m` : `${Math.round(spec.intervalMs / 1000)}s`;
  return spec.activeHours ? `interval ${duration} ${spec.activeHours}` : `interval ${duration}`;
}

/** The first slot strictly after `after`. */
export function nextIntervalSlot(spec: IntervalSpec, after: Date): IntervalSlot {
  const window = spec.activeHours ? parseActiveHours(spec.activeHours) : null;
  const startMin = window?.startMin ?? 0;
  const endMin = window?.endMin ?? 0;
  const fullDay = startMin === endMin % MINUTES_PER_DAY;
  const lengthMin = fullDay ? MINUTES_PER_DAY : (endMin - startMin + MINUTES_PER_DAY) % MINUTES_PER_DAY;
  const lengthMs = lengthMin * 60_000;
  // A slot exactly at the end of a full-day window is the next window's first slot.
  const total = fullDay ? Math.ceil(lengthMs / spec.intervalMs) : Math.floor(lengthMs / spec.intervalMs) + 1;

  // A wrapping window that started yesterday may still be open, hence the -1 offset.
  for (let dayOffset = -1; dayOffset <= 2; dayOffset++) {
    const day = formatDateTimeShort(new Date(after.getTime() + dayOffset * 86_400_000)).slice(0, 10);
    const windowStart = dateInTimezone(day, `${pad2(Math.floor(startMin / 60))}:${pad2(startMin % 60)}:00`);
    const elapsed = after.getTime() - windowStart.getTime();
    const k = elapsed < 0 ? 0 : Math.floor(elapsed / spec.intervalMs) + 1;
    if (k < total) {
      return {
        at: new Date(windowStart.getTime() + k * spec.intervalMs),
        index: k + 1,
        total,
        windowStart,
        windowEnd: new Date(windowStart.getTime() + lengthMs),
      };
    }
  }
  throw new Error(`No interval slot found after ${after.toISOString()}`);
}

/** Entries of `thread` that belong to the window `slot` is in; a thread from an earlier window is stale. */
export function threadEntriesForSlot(thread: AgendaRunThread | undefined, slot: IntervalSlot): AgendaRunEntry[] {
  if (!thread || thread.windowStart !== slot.windowStart.toISOString()) {
    return [];
  }
  return thread.entries;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}
