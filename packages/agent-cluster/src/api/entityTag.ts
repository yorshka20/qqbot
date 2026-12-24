import type { HubRoute } from '../cluster/hub/ContextHub';

/**
 * Make a route's JSON GETs answerable with 304 (RFC 9110 §13.1.2). The console re-reads its lists
 * on every cluster event, and most of them have not changed between two reads. `no-cache` lets the
 * browser keep a body but revalidate it on every read; `private` because the reads carry a token.
 */
export function withEntityTags(route: HubRoute): HubRoute {
  return {
    prefix: route.prefix,
    async handle(pathname, req) {
      const response = await route.handle(pathname, req);
      return response && tagged(req, response);
    },
  };
}

async function tagged(req: Request, response: Response): Promise<Response> {
  if (
    req.method !== 'GET' ||
    response.status !== 200 ||
    !response.headers.get('Content-Type')?.startsWith('application/json')
  ) {
    return response;
  }
  const body = await response.arrayBuffer();
  const tag = `"${Bun.hash(body).toString(36)}"`;
  const headers = new Headers(response.headers);
  headers.set('ETag', tag);
  headers.set('Cache-Control', 'private, no-cache');
  if (matches(req.headers.get('If-None-Match'), tag)) {
    headers.delete('Content-Type');
    return new Response(null, { status: 304, headers });
  }
  return new Response(body, { status: 200, headers });
}

function matches(ifNoneMatch: string | null, tag: string): boolean {
  if (!ifNoneMatch) {
    return false;
  }
  return ifNoneMatch
    .split(',')
    .map((candidate) => candidate.trim().replace(/^W\//, ''))
    .some((candidate) => candidate === tag || candidate === '*');
}
