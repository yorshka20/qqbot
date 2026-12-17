// SauceNAO JSON API (output_type=2) response. The API describes itself as beta and sends some
// numbers as strings, so every field is optional and numbers go through `toNumber`.

export interface SauceNaoResponse {
  header?: SauceNaoHeader;
  results?: SauceNaoResult[] | null;
}

export interface SauceNaoHeader {
  /** 0 when the request was not attributed to an account, i.e. the key was not accepted. */
  user_id?: number | string;
  /** 0: every index searched. >0: some indexes failed. <0: the request itself was refused. */
  status?: number | string;
  message?: string;
  /** Searches left in the current 30-second / 24-hour window. Can go negative. */
  short_remaining?: number | string;
  long_remaining?: number | string;
  minimum_similarity?: number | string;
}

export interface SauceNaoResult {
  header?: {
    similarity?: number | string;
    thumbnail?: string;
    index_id?: number;
    index_name?: string;
  };
  /** Which keys are present depends on the index the match came from. */
  data?: {
    ext_urls?: string[];
    title?: string;
    eng_name?: string;
    jp_name?: string;
    material?: string;
    characters?: string;
    source?: string;
    part?: string;
    est_time?: string;
    author?: string;
    author_name?: string;
    member_name?: string;
    pawoo_user_username?: string;
    twitter_user_handle?: string;
    company?: string;
    creator?: string | string[];
  };
}
