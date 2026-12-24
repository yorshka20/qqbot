import type { ClusterEventEntry, ClusterTaskOutputResponse } from '@qqbot/api-types';

/** What the conversation and log views parse: the end of the log; the run flow takes all of it. */
export const OUTPUT_TAIL_CHARS = 256 * 1024;
/** How much of the log the whole-log view holds, as the daemon's largest read; see `capOutput`. */
export const OUTPUT_MAX_BYTES = 8 * 1024 * 1024;

/** A slice of the log as one read brought it: `from` / `next` are byte offsets in the file. */
export interface OutputPiece {
  from: number;
  next: number;
  /** The daemon compacts what it serves, so this is shorter than `next - from`. */
  text: string;
}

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
  /**
   * A contiguous byte range of the worker's stdout file, as the reads that brought it: each piece
   * ends where the next begins. The text is not as long as the range, so the range is only ever
   * cut between pieces, where the offsets are known.
   */
  pieces: OutputPiece[];
  /** The pieces' text, joined. */
  output: string;
  /** Byte offset of the first piece: above 0 when the log's beginning is not held. */
  outputFrom: number;
  /** Byte offset where the last piece ends: where the next read starts. */
  outputNext: number;
}

export const EMPTY_CONVERSATION: TaskConversation = {
  events: [],
  eventSeq: 0,
  pieces: [],
  output: '',
  outputFrom: 0,
  outputNext: 0,
};

/** Add events read with `?after=<eventSeq>`, which come oldest first. */
export function withEvents(conversation: TaskConversation, newer: ClusterEventEntry[]): TaskConversation {
  const fresh = newer.filter((event) => event.seq > conversation.eventSeq);
  if (fresh.length === 0) {
    return conversation;
  }
  const events = [...fresh].sort((a, b) => b.seq - a.seq).concat(conversation.events);
  return { ...conversation, events, eventSeq: events[0].seq };
}

/** The conversation holding exactly `pieces` of the log, which must be contiguous. */
export function withPieces(conversation: TaskConversation, pieces: OutputPiece[]): TaskConversation {
  return {
    ...conversation,
    pieces,
    output: pieces.map((piece) => piece.text).join(''),
    outputFrom: pieces.length > 0 ? pieces[0].from : 0,
    outputNext: pieces.length > 0 ? pieces[pieces.length - 1].next : 0,
  };
}

/** Put a slice of the log next to what is held; a slice that does not touch it replaces it. */
export function withOutput(conversation: TaskConversation, slice: ClusterTaskOutputResponse): TaskConversation {
  const piece: OutputPiece = { from: slice.from, next: slice.next, text: slice.output };
  const { pieces } = conversation;
  if (pieces.length > 0 && slice.from === conversation.outputNext) {
    if (slice.next === slice.from) {
      return conversation;
    }
    return capOutput(withPieces(conversation, [...pieces, piece]));
  }
  if (pieces.length > 0 && slice.next === conversation.outputFrom && slice.next > slice.from) {
    return capOutput(withPieces(conversation, [piece, ...pieces]));
  }
  return withPieces(conversation, slice.next > slice.from ? [piece] : []);
}

/**
 * Drop whole pieces from the start while what is left still spans `OUTPUT_MAX_BYTES` of the log:
 * the whole-log view then never has to read the dropped start again (see `headRead`).
 */
export function capOutput(conversation: TaskConversation): TaskConversation {
  const { pieces, outputNext } = conversation;
  let first = 0;
  while (first < pieces.length - 1 && outputNext - pieces[first + 1].from >= OUTPUT_MAX_BYTES) {
    first++;
  }
  return first === 0 ? conversation : withPieces(conversation, pieces.slice(first));
}

/** Join neighbouring pieces up to `maxBytes` of the log each, for a log read in many small reads. */
export function mergePieces(pieces: OutputPiece[], maxBytes: number): OutputPiece[] {
  const merged: OutputPiece[] = [];
  for (const piece of pieces) {
    const last = merged[merged.length - 1];
    if (last && last.next === piece.from && piece.next - last.from <= maxBytes) {
      merged[merged.length - 1] = { from: last.from, next: piece.next, text: last.text + piece.text };
    } else {
      merged.push(piece);
    }
  }
  return merged;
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
