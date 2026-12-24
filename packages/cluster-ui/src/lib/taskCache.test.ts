import { describe, expect, test } from 'bun:test';
import type { ClusterEventEntry } from '@qqbot/api-types';
import {
  capOutput,
  EMPTY_CONVERSATION,
  headRead,
  nextOutputRead,
  OUTPUT_MAX_BYTES,
  type TaskConversation,
  withEvents,
  withOutput,
} from './taskCache';

function event(seq: number): ClusterEventEntry {
  return { seq, timestamp: seq, createdAt: '', type: 'worker_progress', sourceWorkerId: 'w1', data: {} };
}

const held: TaskConversation = { ...EMPTY_CONVERSATION, output: 'cdef', outputFrom: 2, outputNext: 6 };

describe('withEvents', () => {
  test('puts newer events in front and skips ones already held', () => {
    const first = withEvents(EMPTY_CONVERSATION, [event(1), event(2)]);
    expect(first.events.map((e) => e.seq)).toEqual([2, 1]);
    expect(first.eventSeq).toBe(2);

    const second = withEvents(first, [event(2), event(3)]);
    expect(second.events.map((e) => e.seq)).toEqual([3, 2, 1]);
    expect(withEvents(second, [])).toBe(second);
  });
});

describe('withOutput', () => {
  test('appends a read from the held end and prepends one that ends at the held start', () => {
    expect(withOutput(held, { output: 'gh', from: 6, next: 8, size: 8 })).toMatchObject({
      output: 'cdefgh',
      outputFrom: 2,
      outputNext: 8,
    });
    expect(withOutput(held, { output: 'ab', from: 0, next: 2, size: 6 })).toMatchObject({
      output: 'abcdef',
      outputFrom: 0,
      outputNext: 6,
    });
  });

  test('replaces what is held with a read that does not touch it', () => {
    expect(withOutput(EMPTY_CONVERSATION, { output: 'xyz', from: 7, next: 10, size: 10 })).toMatchObject({
      output: 'xyz',
      outputFrom: 7,
      outputNext: 10,
    });
    expect(withOutput(held, { output: 'zz', from: 40, next: 42, size: 42 }).output).toBe('zz');
  });
});

describe('capOutput', () => {
  test('drops the start of a log past the cap and moves its offset by the bytes dropped', () => {
    const output = `丝${'a'.repeat(OUTPUT_MAX_BYTES)}`;
    const capped = capOutput({ ...EMPTY_CONVERSATION, output, outputFrom: 0, outputNext: OUTPUT_MAX_BYTES + 3 });
    expect(capped.output.length).toBe(OUTPUT_MAX_BYTES - 2);
    expect(capped.outputFrom).toBe(5);
  });
});

describe('reads', () => {
  test('the next read is the tail when nothing is held, from the held end otherwise', () => {
    expect(nextOutputRead(EMPTY_CONVERSATION, null)).toEqual({});
    expect(nextOutputRead(held, null)).toEqual({ from: 6 });
    expect(nextOutputRead(held, 6)).toBeNull();
    expect(nextOutputRead(held, 6 + OUTPUT_MAX_BYTES + 1)).toEqual({});
  });

  test('the head read fills the start of a log within the cap', () => {
    expect(headRead(held, 6)).toEqual({ from: 0, to: 2 });
    expect(headRead({ ...held, outputFrom: 0 }, 6)).toBeNull();
    expect(headRead(EMPTY_CONVERSATION, 6)).toBeNull();
  });
});
