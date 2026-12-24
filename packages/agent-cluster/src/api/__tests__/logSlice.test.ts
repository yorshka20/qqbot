import { describe, expect, test } from 'bun:test';
import { compactLog, logRange, OUTPUT_MAX_BYTES, OUTPUT_TAIL_BYTES, readLogSlice, wholeCharacters } from '../logSlice';

const encode = (text: string) => new TextEncoder().encode(text);

describe('logRange', () => {
  test('is the end of the file without `from`, and a forward read from it otherwise', () => {
    expect(logRange(10)).toEqual({ from: 0, to: 10 });
    expect(logRange(OUTPUT_TAIL_BYTES + 5)).toEqual({ from: 5, to: OUTPUT_TAIL_BYTES + 5 });
    expect(logRange(100, 40)).toEqual({ from: 40, to: 100 });
    expect(logRange(100, 10, 20)).toEqual({ from: 10, to: 20 });
    expect(logRange(100, 400)).toEqual({ from: 100, to: 100 });
    expect(logRange(OUTPUT_MAX_BYTES * 2, 0)).toEqual({ from: 0, to: OUTPUT_MAX_BYTES });
  });
});

describe('wholeCharacters', () => {
  test('drops a character cut at either edge', () => {
    const bytes = encode('丝袜a');
    expect(wholeCharacters(bytes)).toEqual({ start: 0, end: bytes.length });
    expect(wholeCharacters(bytes.subarray(1))).toEqual({ start: 2, end: bytes.length - 1 });
    expect(wholeCharacters(bytes.subarray(0, 4))).toEqual({ start: 0, end: 3 });
    expect(wholeCharacters(new Uint8Array())).toEqual({ start: 0, end: 0 });
  });
});

describe('readLogSlice', () => {
  test('ends before a character the writer has not finished, so the next read starts on it', async () => {
    const whole = encode('ab丝');
    const partial = new Blob([whole.subarray(0, 4)]);
    const first = await readLogSlice(partial);
    expect(first).toEqual({ output: 'ab', from: 0, next: 2, size: 4 });

    const rest = await readLogSlice(new Blob([whole]), first.next);
    expect(rest).toEqual({ output: '丝', from: 2, next: 5, size: 5 });
  });
});

describe('compactLog', () => {
  const thinking = {
    type: 'assistant',
    message: { content: [{ type: 'thinking', thinking: '想一想', signature: 'EqQBCkYIBxgCKkB' }, { type: 'redacted_thinking', data: 'opaque' }] },
  };
  const toolResult = {
    type: 'user',
    message: {
      content: [
        {
          type: 'tool_result',
          content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo' } }, { type: 'text', text: 'ok' }],
        },
      ],
    },
    tool_use_result: { file: { base64: 'iVBORw0KGgo' } },
  };

  test('drops signatures, redacted thinking, image base64 and the tool result copy from whole lines', () => {
    const [first, second, rest] = compactLog(`${JSON.stringify(thinking)}\n${JSON.stringify(toolResult)}\n`).split('\n');
    expect(JSON.parse(first)).toEqual({
      type: 'assistant',
      message: { content: [{ type: 'thinking', thinking: '想一想' }, { type: 'redacted_thinking' }] },
    });
    expect(JSON.parse(second)).toEqual({
      type: 'user',
      message: {
        content: [
          {
            type: 'tool_result',
            content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png' } }, { type: 'text', text: 'ok' }],
          },
        ],
      },
    });
    expect(rest).toBe('');
  });

  test('leaves the cut lines at either edge as they are, so adjacent slices still join', () => {
    const line = JSON.stringify(thinking);
    const text = `${line.slice(10)}\n${line}\n${line.slice(0, 20)}`;
    const [head, , tail] = compactLog(text).split('\n');
    expect(head).toBe(line.slice(10));
    expect(tail).toBe(line.slice(0, 20));
  });

  test('leaves plain text lines alone', () => {
    expect(compactLog('stderr: something failed\n{not json\n')).toBe('stderr: something failed\n{not json\n');
  });
});
