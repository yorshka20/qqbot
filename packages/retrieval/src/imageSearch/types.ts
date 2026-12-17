// Reverse image search: what a provider is given, and the one shape every provider answers in.

import type { ImageSearchProviderName } from '../config';

/** The picture itself, never a URL: chat image URLs are short-lived and carry access tokens. */
export interface ImageSearchInput {
  data: Uint8Array<ArrayBuffer>;
  mimeType: string;
}

export interface ImageSearchOptions {
  maxResults?: number;
}

export interface ImageSearchMatch {
  provider: ImageSearchProviderName;
  /** 0-100. Absent for a provider that ranks its matches without scoring them. */
  similarity?: number;
  /** False when the provider itself rates the match below its own threshold for "the same picture". */
  confident: boolean;
  title?: string;
  author?: string;
  /** Pages showing the picture, best first. */
  urls: string[];
  /** Where the provider's record says the picture came from: a URL, or the name of a work. */
  source?: string;
  /** Characters depicted, as the provider lists them. */
  characters?: string;
  /** Episode or chapter. */
  part?: string;
  /** Position in a video. */
  timestamp?: string;
  /** The provider's library the match was found in (e.g. "Pixiv Images"). */
  library?: string;
  thumbnailUrl?: string;
}

/**
 * One backend. `search` throws when it could not serve the request; an empty array means it
 * looked and found nothing. Adding one: extend `ImageSearchProviderName` and `ImageSearchConfig`,
 * then the compiler asks for its entry in `PROVIDER_FACTORIES` (ImageSearchService).
 */
export interface ImageSearchProvider {
  readonly name: ImageSearchProviderName;
  search(image: ImageSearchInput, options: Required<ImageSearchOptions>): Promise<ImageSearchMatch[]>;
}
