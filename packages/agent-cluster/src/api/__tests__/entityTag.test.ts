import { describe, expect, test } from 'bun:test';
import type { HubRoute } from '../../cluster/hub/ContextHub';
import { withEntityTags } from '../entityTag';

function routeServing(body: () => object): HubRoute {
  return { prefix: '/api/x', handle: () => Response.json(body()) };
}

const get = (route: HubRoute, headers: Record<string, string> = {}) =>
  route.handle('/api/x', new Request('http://hub/api/x', { headers })) as Promise<Response>;

describe('withEntityTags', () => {
  test('answers an unchanged body with an empty 304, and a changed one in full', async () => {
    let value = 1;
    const route = withEntityTags(routeServing(() => ({ value })));

    const first = await get(route);
    const tag = first.headers.get('ETag') as string;
    expect(first.status).toBe(200);
    expect(first.headers.get('Cache-Control')).toBe('private, no-cache');
    expect(await first.json()).toEqual({ value: 1 });

    const again = await get(route, { 'If-None-Match': tag });
    expect(again.status).toBe(304);
    expect(await again.text()).toBe('');

    value = 2;
    const changed = await get(route, { 'If-None-Match': tag });
    expect(changed.status).toBe(200);
    expect(await changed.json()).toEqual({ value: 2 });
    expect(changed.headers.get('ETag')).not.toBe(tag);
  });

  test('leaves writes, errors and event streams alone', async () => {
    const post = await withEntityTags(routeServing(() => ({ ok: true }))).handle(
      '/api/x',
      new Request('http://hub/api/x', { method: 'POST' }),
    );
    expect(post?.headers.get('ETag')).toBeNull();

    const failing = withEntityTags({ prefix: '/api/x', handle: () => Response.json({ error: 'x' }, { status: 404 }) });
    expect((await get(failing)).headers.get('ETag')).toBeNull();

    const stream = withEntityTags({
      prefix: '/api/x',
      handle: () => new Response('data: 1\n\n', { headers: { 'Content-Type': 'text/event-stream' } }),
    });
    expect((await get(stream)).headers.get('ETag')).toBeNull();
  });
});
