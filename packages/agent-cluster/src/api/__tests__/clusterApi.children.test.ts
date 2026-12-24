import { describe, expect, test } from 'bun:test';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ClusterTaskDetail, ClusterTaskOutputResponse } from '@qqbot/api-types';
import type { ClusterManager } from '../../cluster/ClusterManager';
import type { TaskRecord } from '../../cluster/types';
import type { ProjectRegistry } from '../../codingAgent/ProjectRegistry';
import { ClusterApi } from '../clusterApi';

const ROOT_ID = 'planner-1';

function childTask(id: string): TaskRecord {
  return {
    id,
    jobId: 'job-1',
    project: 'demo',
    description: id,
    status: 'completed',
    source: 'planner',
    createdAt: '2026-11-07T08:00:00.000Z',
    parentTaskId: ROOT_ID,
  } as unknown as TaskRecord;
}

function apiWithChild(announced: unknown[], liveDependsOn: string[]): ClusterApi {
  const cluster = {
    isStarted: () => true,
    getScheduler: () => ({
      findTask: (id: string) => ({ id, jobId: 'job-1', status: 'running', output: 'live stdout' }),
      getChildTasks: () => [childTask('child-1')],
      routeMessage: () => ({ kind: 'refused', reason: 'stub' }),
      retryBlocker: () => 'stub',
      forkBlocker: () => null,
    }),
    getHub: () => ({
      eventLog: {
        query: () => announced,
        taskEventsAfter: (taskId: string, afterSeq: number) => [{ seq: afterSeq + 1, taskId }],
      },
      subscriptions: {
        of: () => ({ tasks: [], files: [], branch: false, dependsOn: liveDependsOn }),
      },
    }),
  };
  return new ClusterApi(cluster as unknown as ClusterManager, {} as ProjectRegistry);
}

async function taskDetail(api: ClusterApi): Promise<ClusterTaskDetail> {
  const path = `/api/cluster/tasks/${ROOT_ID}`;
  const response = await api.handle(path, new Request(`http://hub${path}`));
  return (await response?.json()) as ClusterTaskDetail;
}

describe('GET /api/cluster/tasks/:id children', () => {
  test('carries the plan dependencies of a child that already ended', async () => {
    // The child ended, so SubscriptionStore.dropTask removed its rows: only the event keeps them.
    const announced = [{ data: { subscriptions: { tasks: ['task-a'], files: [], branch: false, dependsOn: ['task-a'] } } }];
    const detail = await taskDetail(apiWithChild(announced, []));
    expect(detail.children?.[0]?.dependsOn).toEqual(['task-a']);
  });

  test('falls back to the live subscriptions of a child that is still running', async () => {
    const detail = await taskDetail(apiWithChild([], ['task-b']));
    expect(detail.children?.[0]?.dependsOn).toEqual(['task-b']);
  });

  test("leaves out a running task's stdout, which /output serves by byte offset", async () => {
    const detail = await taskDetail(apiWithChild([], []));
    expect(detail.status).toBe('running');
    expect(detail.output).toBeUndefined();
  });

  test('lists only the events past `after`', async () => {
    const path = `/api/cluster/tasks/${ROOT_ID}/events`;
    const response = await apiWithChild([], []).handle(path, new Request(`http://hub${path}?after=41`));
    expect(await response?.json()).toEqual([{ seq: 42, taskId: ROOT_ID }]);
  });

  test('reports no dependencies when it never had any', async () => {
    const announced = [{ data: { subscriptions: { tasks: [], files: ['src/**'], branch: false, dependsOn: [] } } }];
    const detail = await taskDetail(apiWithChild(announced, []));
    expect(detail.children?.[0]?.dependsOn).toEqual([]);
  });
});

describe('GET /api/cluster/tasks/:id/output?from=&to=', () => {
  function apiReading(logPath: string | undefined): ClusterApi {
    const cluster = {
      isStarted: () => true,
      getScheduler: () => ({ findTask: (id: string) => ({ id, logPath }) }),
    };
    return new ClusterApi(cluster as unknown as ClusterManager, {} as ProjectRegistry);
  }

  async function output(api: ClusterApi, search = ''): Promise<ClusterTaskOutputResponse> {
    const url = new URL(`http://hub/api/cluster/tasks/task-b/output${search}`);
    const response = await api.handle(url.pathname, new Request(url.toString()));
    return (await response?.json()) as ClusterTaskOutputResponse;
  }

  test('reads on from a cursor, so a reader only downloads what was appended', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'task-output-cursor-'));
    const log = join(dir, 'out.log');
    writeFileSync(log, 'first\n');

    const first = await output(apiReading(log));
    expect(first).toEqual({ output: 'first\n', from: 0, next: 6, size: 6 });

    appendFileSync(log, 'second\n');
    const second = await output(apiReading(log), `?from=${first.next}`);
    expect(second).toEqual({ output: 'second\n', from: 6, next: 13, size: 13 });

    expect(await output(apiReading(log), `?from=${second.next}`)).toEqual({ output: '', from: 13, next: 13, size: 13 });
    rmSync(dir, { recursive: true, force: true });
  });

  test('reads the range before a cached part with `to`, and cuts a long range at 8 MiB', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'task-output-range-'));
    const log = join(dir, 'out.log');
    const body = `start${'y'.repeat(9 * 1024 * 1024)}end`;
    writeFileSync(log, body);

    const head = await output(apiReading(log), '?from=0&to=5');
    expect(head.output).toBe('start');

    const long = await output(apiReading(log), '?from=0');
    expect(long.output.length).toBe(8 * 1024 * 1024);
    expect(long.next).toBe(8 * 1024 * 1024);
    expect(long.size).toBe(body.length);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('GET /api/cluster/tasks', () => {
  test('lists summaries: no stdout, report files or metadata, and a clipped description and diff summary', async () => {
    const task = {
      ...childTask('task-c'),
      description: 'd'.repeat(5000),
      diffSummary: '3 files changed\n+ a long diff body',
      output: 'final message',
      filesModified: ['src/a.ts'],
      metadata: '{"rawEvents":[]}',
    };
    const cluster = {
      isStarted: () => true,
      getScheduler: () => ({
        getActiveTasks: () => [task],
        routeMessage: () => ({ kind: 'refused', reason: 'stub' }),
        retryBlocker: () => 'stub',
        forkBlocker: () => null,
      }),
    };
    const api = new ClusterApi(cluster as unknown as ClusterManager, {} as ProjectRegistry);
    const response = await api.handle('/api/cluster/tasks', new Request('http://hub/api/cluster/tasks'));
    const [row] = (await response?.json()) as Record<string, unknown>[];
    expect(row.id).toBe('task-c');
    expect(row.output).toBeUndefined();
    expect(row.filesModified).toBeUndefined();
    expect(row.metadata).toBeUndefined();
    expect(row.description).toBe(`${'d'.repeat(1000)}…`);
    expect(row.diffSummary).toBe('3 files changed');
  });
});
