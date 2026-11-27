// TS mirrors of the JSON shapes of VKB's chat endpoints:
//   POST /api/v1/chat/context              (api-reference §18)
//   GET  /api/v1/chat/entities/{key}/examples (api-reference §19)
// Authoritative field definitions live in the video-knowledge-backend repo,
// docs/api-reference.md.

export type VKBSourceType = 'danmaku' | 'comment' | 'subtitle' | 'title' | 'description';

export type VKBSenseKind = 'meme' | 'concept' | 'person' | 'term' | 'event';

/** How a term was found: a name/alias of an entity, a name only sayings mention, or the vector fallback. */
export type VKBTermMatch = 'alias' | 'statement_name' | 'semantic';

export interface VKBExample {
  /** occurrence id; doubles as the `/examples` paging cursor. */
  id: number;
  text: string;
  source_type: VKBSourceType;
  reply?: string;
  pub_date: string;
}

export interface VKBSense {
  key: string;
  name: string;
  kind: VKBSenseKind;
  variants?: string[];
  definition?: string;
  definition_checked: boolean;
  /** `YYYY-MM` of the earliest video with a use; absent when there is none. */
  first_seen?: string;
  cases: number;
  recent_cases_30d: number;
  examples: VKBExample[];
  more_examples?: boolean;
}

export interface VKBSaying {
  claim: string;
  videos: number;
}

export interface VKBTerm {
  surface: string;
  /** Rune offset in the query; -1 for `semantic`. */
  start: number;
  match: VKBTermMatch;
  /** Vector similarity, present only for `semantic`. */
  score?: number;
  senses: VKBSense[];
  sayings?: VKBSaying[];
}

export interface VKBRiff {
  key: string;
  name: string;
  definition?: string;
  definition_checked: boolean;
  /** The term's surface this riff pairs with. */
  for: string;
  via: 'often_paired' | 'same_videos';
  recent_cases_30d: number;
  example: VKBExample;
}

export interface VKBChatContextRequest {
  query: string;
  max_terms?: number;
  max_examples?: number;
  video_bvid?: string;
}

export interface VKBChatContextResponse {
  terms: VKBTerm[];
  riffs: VKBRiff[];
  took_ms: Record<string, number>;
}

export interface VKBEntityExamplesQuery {
  limit?: number;
  cursor?: number;
  source?: VKBSourceType;
  exclude_bvid?: string;
}

export interface VKBEntityExamplesResponse {
  key: string;
  name: string;
  examples: VKBExample[];
  next_cursor?: number;
}

/** Response of POST /api/v1/auth/verify. `token` present iff `success`. */
export interface VKBAuthVerifyResponse {
  success: boolean;
  token?: string;
  message?: string;
}
