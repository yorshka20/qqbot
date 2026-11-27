import 'reflect-metadata';
import { afterAll, beforeEach, describe, expect, it } from 'bun:test';
import type { Config } from '@/core/config';
import type { VKBContextEngineConfig } from '@/core/config/types/vkbContextEngine';
import type { VKBChatContextResponse, VKBEntityExamplesResponse } from '../types';
import { VKBContextEngine } from '../VKBContextEngine';

const contextBody: VKBChatContextResponse = {
  terms: [
    {
      surface: '甲梗',
      start: 0,
      match: 'alias',
      senses: [
        {
          key: 'meme:00000001',
          name: '甲梗',
          kind: 'meme',
          definition: '测试释义',
          definition_checked: true,
          first_seen: '2024-03',
          cases: 9,
          recent_cases_30d: 2,
          examples: [{ id: 1, text: '甲梗来了', source_type: 'danmaku', pub_date: '2026-11-01' }],
          more_examples: true,
        },
      ],
    },
  ],
  riffs: [],
  took_ms: { total: 3 },
};

const examplesBody: VKBEntityExamplesResponse = {
  key: 'meme:00000001',
  name: '甲梗',
  examples: [{ id: 7, text: '又一个甲梗', source_type: 'comment', pub_date: '2026-11-02' }],
};

interface Seen {
  path: string;
  auth: string | null;
  body?: unknown;
}

let seen: Seen[] = [];
let contextStatus = 200;
let rejectTokens = new Set<string>();
let mintCount = 0;

const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    const auth = req.headers.get('authorization');
    if (url.pathname === '/api/v1/auth/verify') {
      mintCount++;
      const exp = Date.now() + 3_600_000;
      const token = `${btoa(JSON.stringify({ exp }))}.sig${mintCount}`;
      return Response.json({ success: true, token });
    }
    if (auth && rejectTokens.has(auth.replace('Bearer ', ''))) {
      return new Response('unauthorized', { status: 401 });
    }
    if (url.pathname === '/api/v1/chat/context') {
      seen.push({ path: url.pathname, auth, body: await req.json() });
      if (contextStatus !== 200) {
        return new Response('not ready', { status: contextStatus });
      }
      return Response.json(contextBody);
    }
    if (url.pathname.startsWith('/api/v1/chat/entities/')) {
      seen.push({ path: `${url.pathname}${url.search}`, auth });
      return Response.json(examplesBody);
    }
    return new Response('not found', { status: 404 });
  },
});

afterAll(() => {
  server.stop(true);
});

function makeEngine(overrides: Partial<VKBContextEngineConfig> = {}): VKBContextEngine {
  const vkbContextEngine: VKBContextEngineConfig = {
    enabled: true,
    baseURL: `http://localhost:${server.port}`,
    authPassword: 'synthetic-password',
    maxTerms: 4,
    maxExamples: 2,
    lookupMoreExamples: 3,
    ...overrides,
  };
  return new VKBContextEngine({ getConfig: () => ({ vkbContextEngine }) } as unknown as Config);
}

beforeEach(() => {
  seen = [];
  contextStatus = 200;
  rejectTokens = new Set();
  mintCount = 0;
});

describe('VKBContextEngine', () => {
  it('posts the message to /chat/context with the configured limits and renders the glossary', async () => {
    const glossary = await makeEngine().fetchGlossary('  甲梗这一块  ');

    expect(seen).toHaveLength(1);
    expect(seen[0].body).toEqual({ query: '甲梗这一块', max_terms: 4, max_examples: 2 });
    expect(seen[0].auth).toStartWith('Bearer ');
    expect(glossary).toContain('### 甲梗（梗）');
    expect(glossary).toContain('- [弹幕] 甲梗来了');
  });

  it('lookupTerm asks for one term and adds examples from /examples', async () => {
    const glossary = await makeEngine().lookupTerm('甲梗');

    expect(seen.map((s) => s.path)).toEqual(['/api/v1/chat/context', '/api/v1/chat/entities/meme%3A00000001/examples?limit=3']);
    expect(seen[0].body).toMatchObject({ query: '甲梗', max_terms: 1 });
    expect(glossary).toContain('- [评论] 又一个甲梗');
  });

  it('re-mints the token once on 401', async () => {
    const engine = makeEngine();
    await engine.fetchGlossary('甲梗');
    expect(mintCount).toBe(1);
    const firstToken = seen[0].auth?.replace('Bearer ', '') ?? '';
    rejectTokens.add(firstToken);

    const glossary = await engine.fetchGlossary('甲梗');

    expect(glossary).toContain('### 甲梗');
    expect(mintCount).toBe(2);
    expect(seen.map((s) => s.auth)).toEqual([`Bearer ${firstToken}`, expect.not.stringContaining(firstToken)]);
  });

  it('healthCheck probes /chat/context and reports a 503 as unhealthy', async () => {
    const engine = makeEngine();
    expect(await engine.healthCheck()).toBe(true);
    expect(seen[0].body).toMatchObject({ max_terms: 1 });
    contextStatus = 503;
    expect(await engine.healthCheck()).toBe(false);
    expect(await makeEngine({ enabled: false }).healthCheck()).toBe(false);
  });

  it('returns empty on a 503 instead of throwing', async () => {
    contextStatus = 503;
    expect(await makeEngine().fetchGlossary('甲梗')).toBe('');
  });

  it('makes no request when disabled or the query is blank', async () => {
    expect(await makeEngine({ enabled: false }).fetchGlossary('甲梗')).toBe('');
    expect(await makeEngine().fetchGlossary('   ')).toBe('');
    expect(seen).toHaveLength(0);
  });
});
