// VKB Context Engine — per-message glossary for prompt injection.
//
// Wraps VKB's POST /api/v1/chat/context: every name VKB knows that occurs in
// the user message, with its meanings, definitions, recency, real examples
// and sayings, plus a few memes that pair with a topic. Rendered into a
// <glossary> block alongside <memory_context> / <rag_context>.
//
// Distinct from `videoKnowledge` (which submits /analyze + /ingest tasks
// for bilibili video analysis). Both can point at the same VKB instance;
// they cover different endpoint surfaces with different consumers.

export interface VKBContextEngineConfig {
  /** Master switch. When false, the service is registered as a no-op. */
  enabled: boolean;
  /** Base URL of the VKB server (e.g. "http://localhost:8080"). */
  baseURL: string;
  /**
   * Static HMAC bearer token issued by POST /api/v1/auth/verify. Used as-is
   * with no refresh — when it hits its 7-day TTL, requests start 401ing until
   * you regenerate it manually. Prefer `authPassword` for hands-off renewal.
   * Ignored when `authPassword` is set.
   */
  authToken?: string;
  /**
   * VKB access password (the server's `access_password`). When set, the engine
   * mints short-lived tokens itself via POST /api/v1/auth/verify and refreshes
   * them proactively before expiry and reactively on 401 — no manual rotation.
   * Takes precedence over `authToken`. Omit both when VKB runs without
   * `authSecret` configured.
   */
  authPassword?: string;
  /**
   * Per-request timeout in milliseconds. Default: 3000.
   * Kept tight because this runs in parallel with memory + RAG on every
   * user message; we'd rather drop the augmentation than block reply.
   */
  timeoutMs?: number;
  /**
   * Max terms per message glossary (VKB's `max_terms`, server cap 20). VKB
   * keeps entity hits over sayings-only names and longer names over shorter
   * ones when it has to drop some. Default: 5.
   */
  maxTerms?: number;
  /** Examples per meaning (VKB's `max_examples`, server cap 10). Default: 2. */
  maxExamples?: number;
  /** Extra examples per meaning that `lookup_meme` fetches from /examples. Default: 5. */
  lookupMoreExamples?: number;
  /** Per-example (and per-reply) character cap. Default: 100. */
  maxExampleLen?: number;
  /** Max "可接的梗" entries rendered (VKB returns 0–2). Set 0 to drop them. Default: 2. */
  maxRiffs?: number;
}
