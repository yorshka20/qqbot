import { afterAll, describe, expect, it } from 'bun:test';
import { HttpClient, ResponseTooLargeError } from '../HttpClient';

const server = Bun.serve({
  port: 0,
  fetch(request) {
    if (new URL(request.url).pathname === '/chunked') {
      // A stream body is sent without Content-Length.
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(6));
            controller.enqueue(new Uint8Array(6));
            controller.close();
          },
        }),
      );
    }
    return new Response('{"a":1}', { headers: { 'content-type': 'application/json' } });
  },
});
const client = new HttpClient();
const url = (path: string) => `http://localhost:${server.port}${path}`;

afterAll(() => {
  server.stop(true);
});

describe('HttpClient maxBytes', () => {
  it('rejects a body whose Content-Length is over the limit', async () => {
    await expect(client.get(url('/json'), { maxBytes: 3 })).rejects.toBeInstanceOf(ResponseTooLargeError);
  });

  it('rejects a body without Content-Length once it passes the limit', async () => {
    await expect(client.get(url('/chunked'), { maxBytes: 10 })).rejects.toBeInstanceOf(ResponseTooLargeError);
  });

  it('returns raw bytes within the limit, whatever the content type', async () => {
    const bytes = await client.get<ArrayBuffer>(url('/json'), { maxBytes: 7 });
    expect(Buffer.from(bytes).toString()).toBe('{"a":1}');
  });
});
