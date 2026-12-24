import type { ClusterEventEntry, ClusterTaskDetail, ClusterTaskOutputResponse } from '@qqbot/api-types';
import { type DBSchema, type IDBPDatabase, openDB } from 'idb';
import {
  EMPTY_CONVERSATION,
  headRead,
  mergePieces,
  nextOutputRead,
  type OutputPiece,
  type TaskConversation,
  withEvents,
  withOutput,
  withPieces,
} from './taskCache';

/** How much of the log a view needs: the tail for the conversation and log, the whole for the run flow. */
export type SyncMode = 'tail' | 'full';

export interface TaskSnapshot extends TaskConversation {
  /** False until the first read from the daemon in this page view has landed. */
  synced: boolean;
  /** The task's whole record as last read; lists carry only a summary of it. */
  detail?: ClusterTaskDetail;
}

export interface TaskReader {
  eventsAfter(taskId: string, after: number): Promise<ClusterEventEntry[]>;
  output(taskId: string, range: { from?: number; to?: number }): Promise<ClusterTaskOutputResponse>;
}

interface TaskMeta {
  taskId: string;
  eventSeq: number;
  outputFrom: number;
  outputNext: number;
  touchedAt: number;
  detail?: ClusterTaskDetail;
}

interface StoredEvent {
  taskId: string;
  seq: number;
  event: ClusterEventEntry;
}

/** One held piece of a task's log; ordered by `from`, a task's chunks are its `pieces`. */
interface OutputChunk extends OutputPiece {
  taskId: string;
}

export interface TaskCacheSchema extends DBSchema {
  tasks: { key: string; value: TaskMeta; indexes: { touchedAt: number } };
  events: { key: [string, number]; value: StoredEvent };
  output: { key: [string, number]; value: OutputChunk };
}

export type TaskCacheDatabase = IDBPDatabase<TaskCacheSchema>;

const DB_NAME = 'cluster-ui-tasks';
/** Tasks kept on disk; the least recently opened go first. */
const MAX_STORED_TASKS = 200;
/** Log bytes kept on disk over all tasks. */
const MAX_STORED_BYTES = 256 * 1024 * 1024;
/** Tasks kept in memory once no view shows them. */
const MAX_IDLE_IN_MEMORY = 20;
/** A log appended to in many small reads has its pieces joined when loaded… */
const MAX_CHUNKS = 64;
/** …into pieces of up to this much of the log, so the cap still drops the start in small steps. */
const MERGED_PIECE_BYTES = 1024 * 1024;

export function openTaskCacheDatabase(name = DB_NAME): Promise<TaskCacheDatabase> | null {
  if (typeof indexedDB === 'undefined') {
    return null;
  }
  return openDB<TaskCacheSchema>(name, 1, {
    upgrade(db) {
      db.createObjectStore('tasks', { keyPath: 'taskId' }).createIndex('touchedAt', 'touchedAt');
      db.createObjectStore('events', { keyPath: ['taskId', 'seq'] });
      db.createObjectStore('output', { keyPath: ['taskId', 'from'] });
    },
  });
}

function rangeOf(taskId: string): IDBKeyRange {
  return IDBKeyRange.bound([taskId, Number.NEGATIVE_INFINITY], [taskId, Number.POSITIVE_INFINITY]);
}

function metaOf(taskId: string, conversation: TaskConversation, detail: ClusterTaskDetail | undefined): TaskMeta {
  return {
    taskId,
    eventSeq: conversation.eventSeq,
    outputFrom: conversation.outputFrom,
    outputNext: conversation.outputNext,
    touchedAt: Date.now(),
    detail,
  };
}

export interface TaskStore {
  get(taskId: string): TaskSnapshot;
  subscribe(taskId: string, listener: () => void): () => void;
  /** Bring the task up to date: only events past its cursor and log bytes past its offset are read. */
  sync(taskId: string, mode?: SyncMode): Promise<void>;
  /** Keep the task's whole record, read from `/tasks/:id`, so the task opens at once next time. */
  setDetail(taskId: string, detail: ClusterTaskDetail): Promise<void>;
  /** The worker's stdout reached `bytes`; a task on screen reads the new part. */
  noteOutput(taskId: string, bytes: number): void;
  forget(taskId: string): Promise<void>;
  /** Drop the least recently opened tasks past the disk budget. */
  prune(): Promise<void>;
}

/**
 * Each task's conversation, held in memory for the views and in IndexedDB across page loads. A
 * task opened again shows what was held at once, and the daemon is asked only for what came after.
 */
export function createTaskStore(reader: TaskReader, database: Promise<TaskCacheDatabase> | null): TaskStore {
  const db = database?.catch(() => null) ?? Promise.resolve(null);
  const snapshots = new Map<string, TaskSnapshot>();
  const listeners = new Map<string, Set<() => void>>();
  const loading = new Map<string, Promise<void>>();
  const syncing = new Map<string, Promise<void>>();
  const queued = new Map<string, SyncMode>();
  const generation = new Map<string, number>();
  const unsynced: TaskSnapshot = { ...EMPTY_CONVERSATION, synced: false };

  function get(taskId: string): TaskSnapshot {
    return snapshots.get(taskId) ?? unsynced;
  }

  function set(taskId: string, next: TaskSnapshot): void {
    snapshots.delete(taskId);
    snapshots.set(taskId, next);
    for (const listener of listeners.get(taskId) ?? []) {
      listener();
    }
  }

  function evictIdle(): void {
    let idle = [...snapshots.keys()].filter((taskId) => !listeners.get(taskId)?.size);
    while (idle.length > MAX_IDLE_IN_MEMORY) {
      const [oldest, ...rest] = idle;
      snapshots.delete(oldest);
      idle = rest;
    }
  }

  function subscribe(taskId: string, listener: () => void): () => void {
    const set = listeners.get(taskId) ?? new Set();
    listeners.set(taskId, set);
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) {
        listeners.delete(taskId);
        evictIdle();
      }
    };
  }

  async function readStored(taskId: string): Promise<(TaskConversation & { detail?: ClusterTaskDetail }) | null> {
    const store = await db;
    if (!store) {
      return null;
    }
    const tx = store.transaction(['tasks', 'events', 'output'], 'readonly');
    const [meta, events, chunks] = await Promise.all([
      tx.objectStore('tasks').get(taskId),
      tx.objectStore('events').getAll(rangeOf(taskId)),
      tx.objectStore('output').getAll(rangeOf(taskId)),
    ]);
    if (!meta) {
      return null;
    }
    const held = chunks.map(({ from, next, text }) => ({ from, next, text }));
    const pieces = held.length > MAX_CHUNKS ? mergePieces(held, MERGED_PIECE_BYTES) : held;
    const conversation = {
      ...withPieces({ ...EMPTY_CONVERSATION, events: events.map((stored) => stored.event).reverse() }, pieces),
      eventSeq: meta.eventSeq,
      detail: meta.detail,
    };
    if (pieces !== held) {
      void rewriteOutput(taskId, conversation);
    }
    return conversation;
  }

  /** Read the task from disk once per page view, unless the daemon got there first. */
  function ensureLoaded(taskId: string): Promise<void> {
    if (snapshots.has(taskId)) {
      return Promise.resolve();
    }
    const pending = loading.get(taskId);
    if (pending) {
      return pending;
    }
    const load = readStored(taskId)
      .catch(() => null)
      .then((stored) => {
        loading.delete(taskId);
        if (stored && !snapshots.has(taskId)) {
          set(taskId, { ...stored, synced: false });
        }
      });
    loading.set(taskId, load);
    return load;
  }

  async function rewriteOutput(
    taskId: string,
    conversation: TaskConversation & { detail?: ClusterTaskDetail },
  ): Promise<void> {
    const store = await db;
    if (!store) {
      return;
    }
    const tx = store.transaction(['tasks', 'output'], 'readwrite');
    const output = tx.objectStore('output');
    await output.delete(rangeOf(taskId));
    await Promise.all(conversation.pieces.map((piece) => output.put({ taskId, ...piece })));
    await tx.objectStore('tasks').put(metaOf(taskId, conversation, get(taskId).detail ?? conversation.detail));
    await tx.done;
  }

  /** Write what one read changed: new events, and the pieces of the log it added or dropped. */
  async function persist(
    taskId: string,
    before: TaskConversation,
    after: TaskConversation,
    events: ClusterEventEntry[],
  ): Promise<void> {
    const store = await db;
    if (!store) {
      return;
    }
    const tx = store.transaction(['tasks', 'events', 'output'], 'readwrite');
    const writes: Promise<unknown>[] = [tx.objectStore('tasks').put(metaOf(taskId, after, get(taskId).detail))];
    for (const event of events) {
      if (event.seq > before.eventSeq) {
        writes.push(tx.objectStore('events').put({ taskId, seq: event.seq, event }));
      }
    }
    if (after.pieces !== before.pieces) {
      const output = tx.objectStore('output');
      const kept = new Set(after.pieces);
      for (const piece of before.pieces) {
        if (!kept.has(piece)) {
          writes.push(output.delete([taskId, piece.from]));
        }
      }
      const held = new Set(before.pieces);
      for (const piece of after.pieces) {
        if (!held.has(piece)) {
          writes.push(output.put({ taskId, ...piece }));
        }
      }
    }
    await Promise.all([...writes, tx.done]);
  }

  async function apply(
    taskId: string,
    mine: number,
    events: ClusterEventEntry[],
    read: ClusterTaskOutputResponse | null,
  ): Promise<TaskConversation | null> {
    if (generation.get(taskId) !== mine) {
      return null;
    }
    const before = get(taskId);
    const withNewEvents = withEvents(before, events);
    const after = read ? withOutput(withNewEvents, read) : withNewEvents;
    set(taskId, { ...after, synced: true });
    await persist(taskId, before, after, events).catch(() => {});
    return after;
  }

  async function runSync(taskId: string, mode: SyncMode): Promise<void> {
    const mine = generation.get(taskId) ?? 0;
    generation.set(taskId, mine);
    await ensureLoaded(taskId);
    let current: TaskConversation | null = get(taskId);
    const [events, read] = await Promise.all([
      reader.eventsAfter(taskId, current.eventSeq),
      reader.output(taskId, nextOutputRead(current, null) ?? {}),
    ]);
    current = await apply(taskId, mine, events, read);
    let size = read.size;
    // One read carries at most 8 MiB; a log that grew more while nobody looked takes several.
    while (current) {
      const more = nextOutputRead(current, size);
      if (!more) {
        break;
      }
      const next = await reader.output(taskId, more);
      size = next.size;
      current = await apply(taskId, mine, [], next);
      if (next.output === '') {
        break;
      }
    }
    const head = current && mode === 'full' ? headRead(current, size) : null;
    if (head) {
      await apply(taskId, mine, [], await reader.output(taskId, head));
    }
  }

  function sync(taskId: string, mode: SyncMode = 'tail'): Promise<void> {
    const running = syncing.get(taskId);
    if (running) {
      queued.set(taskId, queued.get(taskId) === 'full' || mode === 'full' ? 'full' : 'tail');
      return running;
    }
    const run = (async () => {
      let next: SyncMode | undefined = mode;
      try {
        while (next) {
          queued.delete(taskId);
          await runSync(taskId, next);
          next = queued.get(taskId);
        }
      } finally {
        syncing.delete(taskId);
        queued.delete(taskId);
      }
    })();
    syncing.set(taskId, run);
    return run;
  }

  async function setDetail(taskId: string, detail: ClusterTaskDetail): Promise<void> {
    const mine = generation.get(taskId) ?? 0;
    // Set over an unloaded task, the snapshot would hide what IndexedDB holds from `ensureLoaded`.
    await ensureLoaded(taskId);
    if ((generation.get(taskId) ?? 0) !== mine) {
      return;
    }
    set(taskId, { ...get(taskId), detail });
    const store = await db;
    if (!store) {
      return;
    }
    const tx = store.transaction('tasks', 'readwrite');
    const stored = await tx.store.get(taskId);
    await tx.store.put(
      stored ? { ...stored, detail, touchedAt: Date.now() } : metaOf(taskId, EMPTY_CONVERSATION, detail),
    );
    await tx.done;
  }

  function noteOutput(taskId: string, bytes: number): void {
    if (listeners.get(taskId)?.size && bytes > get(taskId).outputNext) {
      void sync(taskId).catch(() => {});
    }
  }

  async function forget(taskId: string): Promise<void> {
    generation.set(taskId, (generation.get(taskId) ?? 0) + 1);
    snapshots.delete(taskId);
    for (const listener of listeners.get(taskId) ?? []) {
      listener();
    }
    const store = await db;
    if (!store) {
      return;
    }
    const tx = store.transaction(['tasks', 'events', 'output'], 'readwrite');
    await Promise.all([
      tx.objectStore('tasks').delete(taskId),
      tx.objectStore('events').delete(rangeOf(taskId)),
      tx.objectStore('output').delete(rangeOf(taskId)),
      tx.done,
    ]);
  }

  async function prune(): Promise<void> {
    const store = await db;
    if (!store) {
      return;
    }
    const metas = await store.getAllFromIndex('tasks', 'touchedAt');
    let bytes = metas.reduce((sum, meta) => sum + meta.outputNext - meta.outputFrom, 0);
    let count = metas.length;
    for (const meta of metas) {
      if (count <= MAX_STORED_TASKS && bytes <= MAX_STORED_BYTES) {
        break;
      }
      if (listeners.get(meta.taskId)?.size) {
        continue;
      }
      await forget(meta.taskId);
      count--;
      bytes -= meta.outputNext - meta.outputFrom;
    }
  }

  return { get, subscribe, sync, setDetail, noteOutput, forget, prune };
}
