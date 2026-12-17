// SauceNAO reverse image search client
//
// Quotas: no numbers here on purpose. How many searches an account gets per window depends on its
// type, and the page that states them (https://saucenao.com/user.php?page=search-api) could not be
// read when this was written. Every response reports what is left (`short_remaining` for the
// 30-second window, `long_remaining` for the 24-hour one), so the client follows that instead.
// What the API was seen to answer: without an accepted key every search is refused with
// 403 "The anonymous account type does not permit API usage."
//
// Not `HealthCheckable`, for the same reason as Serper: a probe would spend a search.

import { logger } from '@qqbot/shared';
import type { SauceNaoConfig } from '../config';
import type { ImageSearchInput, ImageSearchMatch, ImageSearchOptions, ImageSearchProvider } from '../imageSearch/types';
import type { SauceNaoHeader, SauceNaoResponse, SauceNaoResult } from './types';

const ENDPOINT = 'https://saucenao.com/search.php';
const DEFAULT_TIMEOUT_MS = 30_000;
/** Every index. */
const ALL_INDEXES = '999';
const JSON_OUTPUT = '2';

/** Length of the short window. */
const SHORT_WINDOW_MS = 30_000;
/**
 * Pause once the 24-hour window is used up. The API does not say when it frees up; this is what
 * the official example client waits (https://saucenao.com/tools/examples/api/identify_images_v1.1.py).
 */
const DAILY_BACKOFF_MS = 6 * 60 * 60 * 1000;

function toNumber(value: number | string | undefined): number | undefined {
  if (value === undefined || value === '') {
    return undefined;
  }
  const n = Number(value);
  return Number.isNaN(n) ? undefined : n;
}

export class SauceNaoClient implements ImageSearchProvider {
  readonly name = 'saucenao';
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  /** Set once a window is used up, so that no request is sent only to be refused. */
  private pause: { until: number; window: string } | null = null;

  constructor(config: SauceNaoConfig & { apiKey: string }) {
    this.apiKey = config.apiKey;
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async search(image: ImageSearchInput, options: Required<ImageSearchOptions>): Promise<ImageSearchMatch[]> {
    this.assertNotPaused();

    const { status: httpStatus, body } = await this.request(image, options.maxResults);
    const header = body?.header ?? {};
    this.trackQuota(httpStatus, header);

    if (httpStatus !== 200 || !body?.header) {
      throw new Error(this.describeHttpFailure(httpStatus, header));
    }
    const status = toNumber(header.status) ?? 0;
    if (status < 0) {
      throw new Error(`SauceNAO refused the request: ${this.messageOf(header) || `status ${status}`}`);
    }
    if (toNumber(header.user_id) === 0) {
      throw new Error('SauceNAO did not accept the API key');
    }

    const results = body.results ?? [];
    if (status > 0) {
      // Some indexes failed. What the others found still stands; finding nothing does not.
      if (results.length === 0) {
        throw new Error(`SauceNAO indexes are failing (status ${status}) and returned no results`);
      }
      logger.warn(`[SauceNaoClient] Some indexes failed (status ${status}); results may be incomplete`);
    }

    const threshold = toNumber(header.minimum_similarity) ?? 0;
    const matches = results
      .map((result) => this.toMatch(result, threshold))
      .sort((a, b) => b.similarity - a.similarity);
    logger.debug(
      `[SauceNaoClient] ${matches.length} result(s) | remaining 30s=${header.short_remaining} 24h=${header.long_remaining}`,
    );
    return matches;
  }

  /**
   * The key travels in the query string, as in the official example. So this does not go through
   * the shared HttpClient, which logs URLs, and a failed fetch is rethrown as its message alone:
   * Bun attaches the URL to the error object.
   */
  private async request(
    image: ImageSearchInput,
    maxResults: number,
  ): Promise<{ status: number; body: SauceNaoResponse | null }> {
    const params = new URLSearchParams({
      output_type: JSON_OUTPUT,
      db: ALL_INDEXES,
      numres: String(maxResults),
      api_key: this.apiKey,
    });
    const form = new FormData();
    form.append('file', new Blob([image.data], { type: image.mimeType }), 'image');

    try {
      const response = await fetch(`${ENDPOINT}?${params}`, {
        method: 'POST',
        body: form,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      const text = await response.text();
      return { status: response.status, body: this.parseBody(text) };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`SauceNAO request failed: ${message.replaceAll(this.apiKey, '***')}`);
    }
  }

  /** Null for anything that is not JSON: an overloaded server answers with an HTML page. */
  private parseBody(text: string): SauceNaoResponse | null {
    try {
      return JSON.parse(text) as SauceNaoResponse;
    } catch {
      return null;
    }
  }

  private assertNotPaused(): void {
    if (!this.pause) {
      return;
    }
    const left = this.pause.until - Date.now();
    if (left <= 0) {
      this.pause = null;
      return;
    }
    throw new Error(
      `SauceNAO ${this.pause.window} search quota is used up; next attempt in ${Math.ceil(left / 1000)}s`,
    );
  }

  private trackQuota(httpStatus: number, header: SauceNaoHeader): void {
    const longLeft = toNumber(header.long_remaining);
    const shortLeft = toNumber(header.short_remaining);
    const limited = httpStatus === 429;

    if ((longLeft !== undefined && longLeft < 1) || (limited && /daily/i.test(header.message ?? ''))) {
      this.pause = { until: Date.now() + DAILY_BACKOFF_MS, window: '24-hour' };
    } else if ((shortLeft !== undefined && shortLeft < 1) || limited) {
      this.pause = { until: Date.now() + SHORT_WINDOW_MS, window: '30-second' };
    }
  }

  private describeHttpFailure(httpStatus: number, header: SauceNaoHeader): string {
    const detail = this.messageOf(header);
    const suffix = detail ? `: ${detail}` : '';
    if (httpStatus === 403) {
      return `SauceNAO rejected the API key or account (HTTP 403)${suffix}`;
    }
    if (httpStatus === 413) {
      return `SauceNAO says the image is too large (HTTP 413)${suffix}`;
    }
    if (httpStatus === 429) {
      return `SauceNAO search quota exceeded (HTTP 429)${suffix}`;
    }
    return httpStatus === 200
      ? 'SauceNAO returned something other than its JSON API response'
      : `SauceNAO error (HTTP ${httpStatus})${suffix}`;
  }

  /** Messages may carry HTML. */
  private messageOf(header: SauceNaoHeader): string {
    return (header.message ?? '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  private toMatch(result: SauceNaoResult, threshold: number): ImageSearchMatch & { similarity: number } {
    const header = result.header ?? {};
    const data = result.data ?? {};
    const similarity = toNumber(header.similarity) ?? 0;
    const creator = Array.isArray(data.creator) ? data.creator.join(', ') : data.creator;

    return {
      provider: this.name,
      similarity,
      confident: similarity >= threshold,
      title: data.title || data.eng_name || data.jp_name || data.material || undefined,
      author:
        data.author ||
        data.author_name ||
        data.member_name ||
        data.pawoo_user_username ||
        data.twitter_user_handle ||
        creator ||
        data.company ||
        undefined,
      urls: data.ext_urls ?? [],
      source: data.source || undefined,
      characters: data.characters || undefined,
      part: data.part || undefined,
      timestamp: data.est_time || undefined,
      library: header.index_name || undefined,
      thumbnailUrl: header.thumbnail || undefined,
    };
  }
}
