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

/** Read a slice of a worker's stdout log; `from` / `to` are the request's byte offsets. */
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
    output: new TextDecoder().decode(bytes.subarray(start, end)),
    from: range.from + start,
    next: range.from + end,
    size,
  };
}
