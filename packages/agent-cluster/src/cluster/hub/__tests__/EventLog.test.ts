import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createClusterTables } from '../../schema';
import { EventLog } from '../EventLog';

function openLog(): EventLog {
  const db = new Database(':memory:');
  createClusterTables(db);
  return new EventLog(db);
}

describe('EventLog.taskEventsAfter', () => {
  test("returns only the task's events past the cursor, oldest first", () => {
    const log = openLog();
    const first = log.append('worker_progress', 'w1', { n: 1 }, { taskId: 'task-a' });
    log.append('worker_progress', 'w2', { n: 2 }, { taskId: 'task-b' });
    const third = log.append('worker_progress', 'w1', { n: 3 }, { taskId: 'task-a' });
    const fourth = log.append('task_completed', 'w1', { n: 4 }, { taskId: 'task-a' });

    expect(log.taskEventsAfter('task-a', 0).map((e) => e.seq)).toEqual([first.seq, third.seq, fourth.seq]);
    expect(log.taskEventsAfter('task-a', third.seq).map((e) => e.data)).toEqual([{ n: 4 }]);
    expect(log.taskEventsAfter('task-a', fourth.seq)).toEqual([]);
  });
});
