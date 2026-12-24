import type { ClusterEventEntry, ClusterTaskOutputResponse } from '@qqbot/api-types';

/** What the conversation and log views parse: the end of the log; the run flow takes all of it. */
export const OUTPUT_TAIL_CHARS = 256 * 1024;
/** The most of a log kept per task, as the daemon's largest read: past it the start is dropped. */
export const OUTPUT_MAX_BYTES = 8 * 1024 * 1024;

/**
 * What this browser holds of one task's conversation. Both parts only grow on the daemon: events
 * get larger seqs, the stdout file is appended to. So each part keeps a cursor and a read asks only
 * for what lies past it.
 */
export interface TaskConversation {
  /** Newest first, as the views read them. */
  events: ClusterEventEntry[];
  /** The largest seq in `events`; 0 before any. */
  eventSeq: number;
  /** A contiguous byte range of the worker's stdout file. */
  output: string;
  /** Byte offset of `output`'s start: above 0 when the log's beginning is not held. */
  outputFrom: number;
  /** Byte offset of `output`'s end: where the next read starts. */
  outputNext: number;
}

export const EMPTY_CONVERSATION: TaskConversation = {
  events: [],
  eventSeq: 0,
  output: '',
  outputFrom: 0,
  outputNext: 0,
};

const encoder = new TextEncoder();

/** Add events read with `?after=<eventSeq>`, which come oldest first. */
export function withEvents(conversation: TaskConversation, newer: ClusterEventEntry[]): TaskConversation {
  const fresh = newer.filter((event) => event.seq > conversation.eventSeq);
  if (fresh.length === 0) {
    return conversation;
  }
  const events = [...fresh].sort((a, b) => b.seq - a.seq).concat(conversation.events);
  return { ...conversation, events, eventSeq: events[0].seq };
}

/** How the held output and a slice of the log fit together. */
export type OutputJoin = 'append' | 'prepend' | 'replace';

export function joinOf(conversation: TaskConversation, slice: ClusterTaskOutputResponse): OutputJoin {
  const empty = conversation.outputNext === 0;
  if (!empty && slice.from === conversation.outputNext) {
    return 'append';
  }
  if (!empty && slice.next === conversation.outputFrom) {
    return 'prepend';
  }
  return 'replace';
}

/** Put a slice of the log next to what is held; a slice that does not touch it replaces it. */
export function withOutput(conversation: TaskConversation, slice: ClusterTaskOutputResponse): TaskConversation {
  switch (joinOf(conversation, slice)) {
    case 'append':
      if (slice.output === '') {
        return conversation;
      }
      return capOutput({ ...conversation, output: conversation.output + slice.output, outputNext: slice.next });
    case 'prepend':
      return capOutput({ ...conversation, output: slice.output + conversation.output, outputFrom: slice.from });
    case 'replace':
      return capOutput({ ...conversation, output: slice.output, outputFrom: slice.from, outputNext: slice.next });
  }
}

/** Keep at most `OUTPUT_MAX_BYTES` of the log, dropping from its start. */
export function capOutput(conversation: TaskConversation): TaskConversation {
  const excess = conversation.outputNext - conversation.outputFrom - OUTPUT_MAX_BYTES;
  if (excess <= 0) {
    return conversation;
  }
  // A UTF-16 unit is at least one UTF-8 byte, so cutting `excess` units drops at least `excess` bytes.
  const cut = conversation.output.slice(0, excess);
  return {
    ...conversation,
    output: conversation.output.slice(excess),
    outputFrom: conversation.outputFrom + encoder.encode(cut).length,
  };
}

/** The part of the held log the conversation and log views parse. */
export function outputTail(output: string): string {
  return output.length > OUTPUT_TAIL_CHARS ? output.slice(-OUTPUT_TAIL_CHARS) : output;
}

/**
 * The read that brings the held output up to date with a log of `size` bytes: `null` when it is,
 * the end of the log when nothing is held or the gap is past one read, else a read from `outputNext`.
 */
export function nextOutputRead(conversation: TaskConversation, size: number | null): { from?: number } | null {
  if (conversation.outputNext === 0) {
    return {};
  }
  if (size === null) {
    return { from: conversation.outputNext };
  }
  if (size <= conversation.outputNext) {
    return null;
  }
  return size - conversation.outputNext > OUTPUT_MAX_BYTES ? {} : { from: conversation.outputNext };
}

/** The read that fills in the start a whole-log view needs, or `null` when it is held. */
export function headRead(conversation: TaskConversation, size: number): { from: number; to: number } | null {
  const start = Math.max(0, size - OUTPUT_MAX_BYTES);
  if (conversation.outputNext === 0 || conversation.outputFrom <= start) {
    return null;
  }
  return { from: start, to: conversation.outputFrom };
}
