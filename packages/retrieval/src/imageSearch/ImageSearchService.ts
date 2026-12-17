// Image search service - finds where a picture comes from, over a configured provider order

import { logger } from '@qqbot/shared';
import type { ImageSearchConfig, ImageSearchProviderName } from '../config';
import { SauceNaoClient } from '../saucenao/SauceNaoClient';
import type { ImageSearchInput, ImageSearchMatch, ImageSearchOptions, ImageSearchProvider } from './types';

const DEFAULT_MAX_RESULTS = 5;

/** Each factory throws, naming what to configure, when its provider cannot be used. */
const PROVIDER_FACTORIES: Record<ImageSearchProviderName, (config: ImageSearchConfig) => ImageSearchProvider> = {
  saucenao: (config) => {
    const apiKey = config.saucenao?.apiKey;
    if (!apiKey) {
      throw new Error(
        'SauceNAO API key is not configured: set imageSearch.saucenao.apiKey or the SAUCENAO_API_KEY environment variable',
      );
    }
    return new SauceNaoClient({ ...config.saucenao, apiKey });
  },
};

export class ImageSearchService {
  /** Providers to try in order; only those that could be built. */
  private readonly providers: ImageSearchProvider[] = [];
  private readonly unusable: string[] = [];
  private readonly maxResults: number;

  constructor(config: ImageSearchConfig = {}) {
    this.maxResults = config.maxResults ?? DEFAULT_MAX_RESULTS;

    for (const name of new Set([config.provider ?? 'saucenao', ...(config.fallbackOrder ?? [])])) {
      const create = PROVIDER_FACTORIES[name];
      if (!create) {
        this.unusable.push(`unknown image search provider "${name}"`);
        continue;
      }
      try {
        this.providers.push(create(config));
      } catch (error) {
        this.unusable.push(error instanceof Error ? error.message : String(error));
      }
    }

    if (this.providers.length > 0) {
      logger.info(
        `[ImageSearchService] Initialized | provider order: ${this.providers.map((p) => p.name).join(' → ')}`,
      );
    }
    for (const reason of this.unusable) {
      logger.info(`[ImageSearchService] Provider skipped: ${reason}`);
    }
  }

  isEnabled(): boolean {
    return this.providers.length > 0;
  }

  /** Why no provider is usable, worded so that an operator knows what to set. */
  getUnavailableReason(): string {
    return this.unusable.join('; ');
  }

  /**
   * Walk the provider order until one answers. Same contract as `SearchService.search`: throws
   * when none could serve the request, so an empty array always means "looked, found nothing".
   */
  async search(image: ImageSearchInput, options?: ImageSearchOptions): Promise<ImageSearchMatch[]> {
    if (!this.isEnabled()) {
      throw new Error(this.getUnavailableReason());
    }

    const maxResults = options?.maxResults ?? this.maxResults;
    const failures: string[] = [];
    for (const provider of this.providers) {
      try {
        const matches = await provider.search(image, { maxResults });
        return matches.slice(0, maxResults);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        failures.push(`${provider.name}: ${reason}`);
        logger.warn(`[ImageSearchService] Provider "${provider.name}" could not serve the search: ${reason}`);
      }
    }
    throw new Error(`All image search providers failed — ${failures.join('; ')}`);
  }
}
