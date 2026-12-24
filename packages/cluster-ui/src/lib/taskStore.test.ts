import 'fake-indexeddb/auto';
import { describe, expect, test } from 'bun:test';
import type { ClusterEventEntry, ClusterTaskDetail, ClusterTaskOutputResponse } from '@qqbot/api-types';
import { createTaskStore, openTaskCacheDatabase, type TaskReader } from './taskStore';

function event(seq: number): ClusterEventEntry {
  return {
    seq,
    timestamp: seq,
    createdAt: new Date(seq).toISOString(),
    type: 'worker_progress',
    sourceWorkerId: 'w1',
    data: { seq },
    taskId: 'task-a',
  };
}

/** A daemon with one task whose log and events grow; it records every read it serves. */
function fakeDaemon() {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const state = { log: '', events: [] as ClusterEventEntry[] };
  const reads: string[] = [];
  const reader: TaskReader = {
    async eventsAfter(_taskId, after) {
      reads.push(`events>${after}`);
      return state.events.filter((e) => e.seq > after);
    },
    async output(_taskId, range): Promise<ClusterTaskOutputResponse> {
      reads.push(`output ${range.from ?? 'tail'}${range.to === undefined ? '' : `-${range.to}`}`);
      const bytes = encoder.encode(state.log);
      const to = Math.min(range.to ?? bytes.length, bytes.length);
      const from = range.from ?? Math.max(0, to - 4);
      return { output: decoder.decode(bytes.subarray(from, to)), from, next: to, size: bytes.length };
    },
  };
  return { state, reads, reader };
}

let dbCount = 0;
const freshDatabase = () => openTaskCacheDatabase(`test-${++dbCount}`);

describe('createTaskStore', () => {
  test('a second sync reads only what came after the first', async () => {
    const daemon = fakeDaemon();
    daemon.state.log = 'abc';
    daemon.state.events = [event(1), event(2)];
    const store = createTaskStore(daemon.reader, freshDatabase());

    await store.sync('task-a');
    expect(store.get('task-a').events.map((e) => e.seq)).toEqual([2, 1]);
    expect(store.get('task-a').output).toBe('abc');

    daemon.state.log = 'abcdef';
    daemon.state.events.push(event(3));
    await store.sync('task-a');

    expect(daemon.reads).toEqual(['events>0', 'output tail', 'events>2', 'output 3']);
    expect(store.get('task-a').events.map((e) => e.seq)).toEqual([3, 2, 1]);
    expect(store.get('task-a').output).toBe('abcdef');
    expect(store.get('task-a').synced).toBe(true);
  });

  test('a new page view starts from what IndexedDB held and asks only for the rest', async () => {
    const daemon = fakeDaemon();
    daemon.state.log = 'abc';
    daemon.state.events = [event(1)];
    const database = freshDatabase();
    await createTaskStore(daemon.reader, database).sync('task-a');

    daemon.state.log = 'abcd';
    daemon.state.events.push(event(2));
    daemon.reads.length = 0;
    const reopened = createTaskStore(daemon.reader, database);
    await reopened.sync('task-a');

    expect(daemon.reads).toEqual(['events>1', 'output 3']);
    expect(reopened.get('task-a').output).toBe('abcd');
    expect(reopened.get('task-a').events.map((e) => e.seq)).toEqual([2, 1]);
  });

  test('the task record is kept with the conversation and shown again on the next page view', async () => {
    const daemon = fakeDaemon();
    daemon.state.log = 'abc';
    const database = freshDatabase();
    const store = createTaskStore(daemon.reader, database);
    await store.sync('task-a');
    const detail = { id: 'task-a', status: 'completed', output: 'final message' } as ClusterTaskDetail;
    await store.setDetail('task-a', detail);
    expect(store.get('task-a').detail).toEqual(detail);

    const reopened = createTaskStore(daemon.reader, database);
    await reopened.sync('task-a');
    expect(reopened.get('task-a').detail).toEqual(detail);
    expect(reopened.get('task-a').output).toBe('abc');
  });

  test('compacted reads, shorter than their byte range, reload with their offsets and read on from the file cursor', async () => {
    const reads: string[] = [];
    const log = { size: 100 };
    const reader: TaskReader = {
      async eventsAfter() {
        return [];
      },
      async output(_taskId, range) {
        const from = range.from ?? 0;
        reads.push(`output ${range.from ?? 'tail'}`);
        return { output: `[${from}-${log.size}]`, from, next: log.size, size: log.size };
      },
    };
    const database = freshDatabase();
    await createTaskStore(reader, database).sync('task-a');
    log.size = 250;
    await createTaskStore(reader, database).sync('task-a');

    const reopened = createTaskStore(reader, database);
    await reopened.sync('task-a');
    expect(reads).toEqual(['output tail', 'output 100', 'output 250']);
    expect(reopened.get('task-a')).toMatchObject({ output: '[0-100][100-250]', outputFrom: 0, outputNext: 250 });
  });

  test('the whole-log view fills in the start the tail read left out', async () => {
    const daemon = fakeDaemon();
    daemon.state.log = 'start-and-end';
    const database = freshDatabase();
    const store = createTaskStore(daemon.reader, database);

    await store.sync('task-a');
    expect(store.get('task-a').output).toBe('-end');

    await store.sync('task-a', 'full');
    expect(store.get('task-a').output).toBe('start-and-end');
    expect(store.get('task-a').outputFrom).toBe(0);

    const reopened = createTaskStore(daemon.reader, database);
    await reopened.sync('task-a');
    expect(reopened.get('task-a').output).toBe('start-and-end');
  });

  test('a size signal reads the log only for a task on screen', async () => {
    const daemon = fakeDaemon();
    daemon.state.log = 'ab';
    const store = createTaskStore(daemon.reader, freshDatabase());
    await store.sync('task-a');
    daemon.reads.length = 0;

    daemon.state.log = 'abcd';
    store.noteOutput('task-a', 4);
    expect(daemon.reads).toEqual([]);

    const grown = new Promise<void>((resolve) => {
      const stop = store.subscribe('task-a', () => {
        if (store.get('task-a').output === 'abcd') {
          stop();
          resolve();
        }
      });
    });
    const keep = store.subscribe('task-a', () => {});
    store.noteOutput('task-a', 4);
    await grown;
    keep();
    expect(daemon.reads).toEqual(['events>0', 'output 2']);
  });

  test('a forgotten task leaves nothing behind', async () => {
    const daemon = fakeDaemon();
    daemon.state.log = 'abc';
    daemon.state.events = [event(1)];
    const database = freshDatabase();
    const store = createTaskStore(daemon.reader, database);
    await store.sync('task-a');
    await store.forget('task-a');

    expect(store.get('task-a').output).toBe('');
    daemon.reads.length = 0;
    await createTaskStore(daemon.reader, database).sync('task-a');
    expect(daemon.reads).toEqual(['events>0', 'output tail']);
  });

  test('works without IndexedDB, in memory only', async () => {
    const daemon = fakeDaemon();
    daemon.state.log = 'abc';
    const store = createTaskStore(daemon.reader, null);
    await store.sync('task-a');
    expect(store.get('task-a').output).toBe('abc');
  });
});
