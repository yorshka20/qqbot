import { describe, expect, test } from 'bun:test';
import type { ClusterEventEntry } from '@qqbot/api-types';
import {
  EMPTY_CONVERSATION,
  headRead,
  mergePieces,
  nextOutputRead,
  OUTPUT_MAX_BYTES,
  type TaskConversation,
  withEvents,
  withOutput,
  withPieces,
} from './taskCache';

function event(seq: number): ClusterEventEntry {
  return { seq, timestamp: seq, createdAt: '', type: 'worker_progress', sourceWorkerId: 'w1', data: {} };
}

const held: TaskConversation = withPieces(EMPTY_CONVERSATION, [{ from: 2, next: 6, text: 'cdef' }]);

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

describe('compacted pieces', () => {
  test('keep the file offsets of a read whose text is shorter than its range', () => {
    const appended = withOutput(held, { output: 'g', from: 6, next: 40, size: 40 });
    expect(appended).toMatchObject({ output: 'cdefg', outputFrom: 2, outputNext: 40 });
    expect(nextOutputRead(appended, 50)).toEqual({ from: 40 });
  });

  test('drop whole pieces from the start, only while the rest still spans the cap', () => {
    const MiB = 1024 * 1024;
    let conversation = withPieces(EMPTY_CONVERSATION, [
      { from: 0, next: MiB, text: 'a' },
      { from: MiB, next: 8 * MiB, text: 'b' },
    ]);
    conversation = withOutput(conversation, { output: 'c', from: 8 * MiB, next: 8 * MiB + 10, size: 8 * MiB + 10 });
    expect(conversation.pieces.map((piece) => piece.text)).toEqual(['a', 'b', 'c']);

    conversation = withOutput(conversation, { output: 'd', from: 8 * MiB + 10, next: 9 * MiB, size: 9 * MiB });
    expect(conversation.output).toBe('bcd');
    expect(conversation.outputFrom).toBe(MiB);
    expect(headRead(conversation, 9 * MiB)).toBeNull();
  });

  test('merge neighbours up to a size, and never across a gap', () => {
    const merged = mergePieces(
      [
        { from: 0, next: 4, text: 'a' },
        { from: 4, next: 8, text: 'b' },
        { from: 8, next: 20, text: 'c' },
        { from: 30, next: 32, text: 'd' },
      ],
      10,
    );
    expect(merged).toEqual([
      { from: 0, next: 8, text: 'ab' },
      { from: 8, next: 20, text: 'c' },
      { from: 30, next: 32, text: 'd' },
    ]);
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
    expect(headRead(withPieces(EMPTY_CONVERSATION, [{ from: 0, next: 6, text: 'abcdef' }]), 6)).toBeNull();
    expect(headRead(EMPTY_CONVERSATION, 6)).toBeNull();
  });
});
