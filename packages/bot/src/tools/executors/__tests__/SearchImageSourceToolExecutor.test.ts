import 'reflect-metadata';
import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ImageSearchInput, ImageSearchMatch } from '@qqbot/retrieval';
import type { RetrievalService } from '@qqbot/retrieval/service';
import { ResourceDownloader } from '@qqbot/shared';
import type { MessageAPI } from '@/api/methods/MessageAPI';
import { Config } from '@/core/config';
import type { DatabaseManager } from '@/database/DatabaseManager';
import type { ToolExecutionContext } from '@/tools/types';
import { FetchImageToolExecutor } from '../FetchImageToolExecutor';
import { SearchImageSourceToolExecutor } from '../SearchImageSourceToolExecutor';

const PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const imageSegment = { type: 'image', data: { uri: `base64://${PNG}` } };
const match: ImageSearchMatch = {
  provider: 'saucenao',
  similarity: 95.1,
  confident: true,
  title: 'Sky',
  author: 'Painter',
  urls: ['https://www.pixiv.net/artworks/1'],
};

const databaseManager = {
  getAdapter: () => ({
    isConnected: () => true,
    getModel: () => ({
      findById: async (id: string) => (id === 'm1' ? { rawContent: [{ type: 'text', data: {} }, imageSegment] } : null),
    }),
  }),
} as unknown as DatabaseManager;
const messageAPI = {} as MessageAPI;

function setup(answer: () => Promise<ImageSearchMatch[]> = async () => [match], enabled = true) {
  const searched: ImageSearchInput[] = [];
  const retrieval = {
    getImageSearchService: () => ({
      isEnabled: () => enabled,
      getUnavailableReason: () => 'set SAUCENAO_API_KEY',
      search: (image: ImageSearchInput) => {
        searched.push(image);
        return answer();
      },
    }),
  } as unknown as RetrievalService;
  const executor = new SearchImageSourceToolExecutor(retrieval, databaseManager, messageAPI);
  const run = (parameters: Record<string, unknown>, segments?: unknown[]) =>
    executor.execute({ type: 'search_image_source', executor: 'search_image_source', parameters }, {
      userId: 1,
      messageType: 'private',
      ...(segments && { hookContext: { message: { segments } } }),
    } as unknown as ToolExecutionContext);
  return { run, searched };
}

describe('search_image_source', () => {
  it('searches a stored message image by id and renders the match', async () => {
    const { run, searched } = setup();
    const result = await run({ image_id: 'm1:0' });

    expect(result.success).toBe(true);
    for (const part of ['95.1%', 'Sky', 'Painter', 'https://www.pixiv.net/artworks/1']) {
      expect(result.reply).toContain(part);
    }
    expect(Buffer.from(searched[0].data).toString('base64')).toBe(PNG);
    expect(searched[0].mimeType).toBe('image/png');
  });

  it('downloads a public URL', async () => {
    const download = spyOn(ResourceDownloader, 'downloadToBase64').mockResolvedValue(PNG);
    try {
      expect((await setup().run({ image_url: 'https://img.test/a.png' })).success).toBe(true);
      expect(download.mock.calls[0][0]).toBe('https://img.test/a.png');
    } finally {
      download.mockRestore();
    }
  });

  it('uses the current message image when given nothing', async () => {
    const { run, searched } = setup();
    expect((await run({}, [imageSegment])).success).toBe(true);
    expect(searched).toHaveLength(1);
  });

  it('refuses local files and private hosts', async () => {
    const download = spyOn(ResourceDownloader, 'downloadToBase64');
    const { run, searched } = setup();
    for (const image_url of ['/etc/passwd', 'file:///etc/passwd', 'http://127.0.0.1/a', 'http://192.168.1.2/a', 'http://[::1]/a']) {
      expect((await run({ image_url })).success).toBe(false);
    }
    expect(download).not.toHaveBeenCalled();
    expect(searched).toHaveLength(0);
    download.mockRestore();
  });

  it('explains a bad reference instead of searching', async () => {
    const { run, searched } = setup();
    expect((await run({})).reply).toContain('没有图片');
    expect((await run({ image_id: 'm1' })).reply).toContain('格式');
    expect((await run({ image_id: 'm1:3' })).reply).toContain('超出范围');
    expect((await run({ image_id: 'gone:0' })).reply).toContain('未找到消息');
    expect((await run({ image_id: 'm1:0', image_url: 'https://img.test/a' })).success).toBe(false);
    expect(searched).toHaveLength(0);
  });

  it('keeps apart: not configured, broken, nothing found, nothing reliable', async () => {
    const off = await setup(undefined, false).run({ image_id: 'm1:0' });
    expect(off.success).toBe(false);
    expect(off.reply).toContain('SAUCENAO_API_KEY');

    const broken = await setup(() => Promise.reject(new Error('HTTP 429'))).run({ image_id: 'm1:0' });
    expect(broken.success).toBe(false);
    expect(broken.reply).toContain('HTTP 429');

    const none = await setup(async () => []).run({ image_id: 'm1:0' });
    expect(none.success).toBe(true);
    expect(none.reply).toContain('没有找到');

    const weak = await setup(async () => [{ ...match, similarity: 30, confident: false }]).run({ image_id: 'm1:0' });
    expect(weak.reply).toContain('没有找到可靠的出处');
  });
});

it('fetch_image still resolves ids through the shared lookup', async () => {
  const executor = new FetchImageToolExecutor(databaseManager, messageAPI);
  const run = (image_id: string) =>
    executor.execute(
      { type: 'fetch_image', executor: 'fetch_image', parameters: { image_id } },
      { userId: 1, messageType: 'private' },
    );
  const ok = await run('m1:0');
  expect(ok.data).toMatchObject({ messageId: 'm1', imageIndex: 0, mimeType: 'image/png' });
  expect(ok.contentParts).toHaveLength(1);
  expect((await run('m1:9')).reply).toContain('超出范围');
});

describe('SauceNAO key lookup', () => {
  const before = process.env.SAUCENAO_API_KEY;
  afterEach(() => {
    if (before === undefined) {
      delete process.env.SAUCENAO_API_KEY;
    } else {
      process.env.SAUCENAO_API_KEY = before;
    }
  });

  it('takes the config value first, then the environment', () => {
    const dir = mkdtempSync(join(tmpdir(), 'image-search-config-'));
    const load = (imageSearch?: object) => {
      const path = join(dir, 'config.jsonc');
      const protocol = { name: 'milky', enabled: true, priority: 1, connection: { url: 'ws://x', apiUrl: 'http://x' } };
      writeFileSync(path, JSON.stringify({ protocols: [protocol], api: { preferredProtocol: 'milky' }, imageSearch }));
      return new Config(path).getImageSearchConfig().saucenao?.apiKey;
    };
    try {
      delete process.env.SAUCENAO_API_KEY;
      expect(load()).toBeUndefined();
      process.env.SAUCENAO_API_KEY = 'from-env';
      expect(load()).toBe('from-env');
      expect(load({ saucenao: { apiKey: '' } })).toBe('from-env');
      expect(load({ saucenao: { apiKey: 'from-config' } })).toBe('from-config');
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});
