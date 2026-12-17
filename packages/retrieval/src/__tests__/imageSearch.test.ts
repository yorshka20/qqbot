import { afterEach, beforeEach, describe, expect, it, setSystemTime, spyOn } from 'bun:test';
import { ImageSearchService } from '../imageSearch';
import { SauceNaoClient } from '../saucenao/SauceNaoClient';

const KEY = 'secret-test-key';
const image = { data: new Uint8Array([1, 2, 3]), mimeType: 'image/png' };
const okHeader = { user_id: '7', status: 0, short_remaining: 3, long_remaining: 90, minimum_similarity: 60 };

const pixiv = {
  header: { similarity: '95.12', thumbnail: 'https://img.test/t.jpg', index_id: 5, index_name: 'Pixiv Images' },
  data: { ext_urls: ['https://www.pixiv.net/artworks/1'], title: 'Sky', member_name: 'Painter' },
};
const booru = {
  header: { similarity: '41.5', index_id: 9, index_name: 'Danbooru' },
  data: { ext_urls: ['https://danbooru.test/1'], creator: ['a', 'b'], material: 'original', source: 'https://x.test/1' },
};

let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, 'fetch'>>;
let calls: { url: URL; init: RequestInit }[];

function answer(body: unknown, status = 200): void {
  fetchSpy.mockImplementation((async (input: string, init: RequestInit) => {
    calls.push({ url: new URL(input), init });
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  }) as unknown as typeof fetch);
}

beforeEach(() => {
  calls = [];
  fetchSpy = spyOn(globalThis, 'fetch');
});
afterEach(() => {
  fetchSpy.mockRestore();
  setSystemTime();
});

const client = () => new SauceNaoClient({ apiKey: KEY });
const search = (c: SauceNaoClient) => c.search(image, { maxResults: 5 });

describe('SauceNaoClient', () => {
  it('uploads the image and maps matches best first', async () => {
    answer({ header: okHeader, results: [booru, pixiv] });

    const matches = await search(client());

    expect(Object.fromEntries(calls[0].url.searchParams)).toEqual({
      output_type: '2',
      db: '999',
      numres: '5',
      api_key: KEY,
    });
    const file = (calls[0].init.body as FormData).get('file') as File;
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(image.data);
    expect(matches[0]).toMatchObject({
      similarity: 95.12,
      confident: true,
      title: 'Sky',
      author: 'Painter',
      urls: ['https://www.pixiv.net/artworks/1'],
      library: 'Pixiv Images',
    });
    expect(matches[1]).toMatchObject({
      confident: false,
      title: 'original',
      author: 'a, b',
      source: 'https://x.test/1',
    });
  });

  it('reports no results as an empty list', async () => {
    answer({ header: okHeader, results: null });
    expect(await search(client())).toEqual([]);
  });

  it('passes on why a 403 was refused', async () => {
    // Verbatim from the live API, 2026-12-17.
    answer({ header: { status: -1, message: 'The anonymous account type does not permit API usage.' } }, 403);
    await expect(search(client())).rejects.toThrow(/API key.*anonymous account type/);
  });

  it('does not take an answer without an account for a search', async () => {
    answer({ header: { ...okHeader, user_id: 0 }, results: [] });
    await expect(search(client())).rejects.toThrow(/did not accept the API key/);
  });

  it('keeps the results of a partial failure, but does not read "none" into one', async () => {
    answer({ header: { ...okHeader, status: 1 }, results: [pixiv] });
    expect(await search(client())).toHaveLength(1);
    answer({ header: { ...okHeader, status: 1 }, results: [] });
    await expect(search(client())).rejects.toThrow(/indexes are failing/);
  });

  it('reports an HTML answer as an error', async () => {
    answer('<html>busy</html>');
    await expect(search(client())).rejects.toThrow(/JSON/);
  });

  it('sends nothing until the 30-second window has passed once it is used up', async () => {
    setSystemTime(new Date('2026-01-01T00:00:00Z'));
    answer({ header: { ...okHeader, short_remaining: 0 }, results: [pixiv] });
    const c = client();
    expect(await search(c)).toHaveLength(1);

    await expect(search(c)).rejects.toThrow(/30-second.*30s/);
    expect(calls).toHaveLength(1);

    setSystemTime(new Date('2026-01-01T00:00:31Z'));
    await search(c);
    expect(calls).toHaveLength(2);
  });

  it('pauses for longer when the daily quota is gone', async () => {
    setSystemTime(new Date('2026-01-01T00:00:00Z'));
    answer({ header: { message: 'Daily Search Limit Exceeded.' } }, 429);
    const c = client();
    await expect(search(c)).rejects.toThrow(/429/);
    setSystemTime(new Date('2026-01-01T01:00:00Z'));
    await expect(search(c)).rejects.toThrow(/24-hour/);
    expect(calls).toHaveLength(1);
  });

  it('never lets the key into an error', async () => {
    fetchSpy.mockImplementation((async (input: string) => {
      throw Object.assign(new Error(`Unable to connect to ${input}`), { path: input });
    }) as unknown as typeof fetch);
    const error = await search(client()).catch((e) => e);
    expect(error.message).toContain('Unable to connect');
    expect(Bun.inspect(error)).not.toContain(KEY);
  });
});

describe('ImageSearchService', () => {
  it('says what to configure when there is no key', async () => {
    for (const config of [undefined, {}, { saucenao: { apiKey: '' } }]) {
      const service = new ImageSearchService(config);
      expect(service.isEnabled()).toBe(false);
      expect(service.getUnavailableReason()).toContain('SAUCENAO_API_KEY');
      await expect(service.search(image)).rejects.toThrow(/SAUCENAO_API_KEY/);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('falls through to the next provider, and throws when all fail', async () => {
    const service = new ImageSearchService({ saucenao: { apiKey: KEY } });
    answer({}, 500);
    await expect(service.search(image)).rejects.toThrow(/All image search providers failed.*HTTP 500/);

    const second = { name: 'saucenao', search: async () => [{ provider: 'saucenao', confident: true, urls: [] }] };
    (service as unknown as { providers: unknown[] }).providers.push(second);
    expect(await service.search(image)).toHaveLength(1);
  });

  it('skips an unknown provider name with a reason', () => {
    const service = new ImageSearchService({ provider: 'nope' as 'saucenao' });
    expect(service.getUnavailableReason()).toContain('"nope"');
  });
});
