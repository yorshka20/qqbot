import type { ClusterTaskOutputResponse } from '@qqbot/api-types';

/** What a read without `from` returns: the end of the log. */
export const OUTPUT_TAIL_BYTES = 256 * 1024;
/** The most one read returns; a longer range is cut at its end and read on from `next`. */
export const OUTPUT_MAX_BYTES = 8 * 1024 * 1024;

/** The byte range a request asks for, clamped to the file and to one read's worth. */
export function logRange(size: number, from?: number, to?: number): { from: number; to: number } {
  const end = Math.min(Math.max(to ?? size, 0), size);
  if (from === undefined) {
    return { from: Math.max(0, end - OUTPUT_TAIL_BYTES), to: end };
  }
  const start = Math.min(Math.max(from, 0), end);
  return { from: start, to: Math.min(end, start + OUTPUT_MAX_BYTES) };
}

function isContinuation(byte: number): boolean {
  return (byte & 0xc0) === 0x80;
}

function sequenceLength(lead: number): number {
  if (lead >= 0xf0) {
    return 4;
  }
  if (lead >= 0xe0) {
    return 3;
  }
  if (lead >= 0xc0) {
    return 2;
  }
  return 1;
}

/**
 * The part of `bytes` that holds whole UTF-8 characters: a range cut from the middle of the file can
 * start inside one, and a writer can be halfway through one at the end. Decoding a split character
 * yields U+FFFD, and the caller appending the next read would keep it.
 */
export function wholeCharacters(bytes: Uint8Array): { start: number; end: number } {
  let start = 0;
  while (start < bytes.length && start < 3 && isContinuation(bytes[start])) {
    start++;
  }
  let lead = bytes.length - 1;
  while (lead > start && bytes.length - lead < 4 && isContinuation(bytes[lead])) {
    lead--;
  }
  const end = lead >= start && lead + sequenceLength(bytes[lead]) > bytes.length ? lead : bytes.length;
  return { start, end };
}

/**
 * Fields of a CLI's stream-json events that no reader shows and that carry most of the bytes:
 * a thinking block's `signature` and a redacted one's `data` (opaque, for the vendor's API only),
 * the base64 of an image a tool read, and Claude Code's `tool_use_result`, its structured copy of
 * the tool result that the event's `content` already holds.
 */
function compactEvent(value: unknown, depth = 0): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => compactEvent(item, depth + 1));
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  const record = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(record)) {
    if (key === 'signature' && typeof field === 'string') {
      continue;
    }
    if (key === 'data' && record.type === 'redacted_thinking') {
      continue;
    }
    if (key === 'data' && record.type === 'base64') {
      continue;
    }
    if (key === 'tool_use_result' && depth === 0) {
      continue;
    }
    out[key] = compactEvent(field, depth + 1);
  }
  return out;
}

/**
 * The log with every complete JSON line compacted (see `compactEvent`). A line the slice cuts is
 * left as it is: the start of a slice can fall inside one, and so can its end while the worker
 * writes, and the reader joins the two halves from adjacent slices.
 */
export function compactLog(text: string): string {
  const lines = text.split('\n');
  for (let i = 0; i < lines.length - 1; i++) {
    const line = lines[i];
    if (!line.startsWith('{')) {
      continue;
    }
    try {
      lines[i] = JSON.stringify(compactEvent(JSON.parse(line)));
    } catch {
      // Not a whole JSON line: the tail of one the slice starts inside.
    }
  }
  return lines.join('\n');
}

/**
 * Read a slice of a worker's stdout log; `from` / `to` are the request's byte offsets. `from` and
 * `next` are offsets in the file, `output` is its compacted text (see `compactLog`), so it is
 * shorter than `next - from`.
 */
export async function readLogSlice(
  file: { size: number; slice(start: number, end: number): Blob },
  from?: number,
  to?: number,
): Promise<ClusterTaskOutputResponse> {
  const size = file.size;
  const range = logRange(size, from, to);
  const bytes = new Uint8Array(await file.slice(range.from, range.to).arrayBuffer());
  const { start, end } = wholeCharacters(bytes);
  return {
    output: compactLog(new TextDecoder().decode(bytes.subarray(start, end))),
    from: range.from + start,
    next: range.from + end,
    size,
  };
}
