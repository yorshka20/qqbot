// VKB Context Engine — per-message glossary for prompt injection.
//
// Calls VKB's POST /api/v1/chat/context, which lists every name from VKB's
// name index that literally occurs in the message (vector fallback only when
// none does), and renders the result into the <glossary> block. Hits carry
// no relevance score: whether a hit matters to the conversation is the chat
// LLM's call. `lookupTerm` backs the `lookup_meme` tool and adds more examples
// from GET /api/v1/chat/entities/{key}/examples.
//
// Fails soft: any error / disabled state / empty query → empty string.

import { HttpClient, HttpClientError, logger } from '@qqbot/shared';
import { inject, singleton } from 'tsyringe';
import type { Config } from '@/core/config';
import type { VKBContextEngineConfig } from '@/core/config/types/vkbContextEngine';
import { DITokens } from '@/core/DITokens';
import { type ExtraExamples, type GlossaryRenderOptions, renderGlossary } from './renderGlossary';
import type {
  VKBChatContextRequest,
  VKBChatContextResponse,
  VKBEntityExamplesQuery,
  VKBEntityExamplesResponse,
} from './types';
import { VKBTokenManager } from './VKBTokenManager';

const LOG_TAG = '[VKBContextEngine]';

const DEFAULT_TIMEOUT_MS = 3000;
const DEFAULT_MAX_TERMS = 5;
const DEFAULT_MAX_EXAMPLES = 2;
const DEFAULT_LOOKUP_MORE_EXAMPLES = 5;
const DEFAULT_MAX_EXAMPLE_LEN = 100;
const DEFAULT_MAX_RIFFS = 2;
const HEALTH_PROBE_QUERY = '测试';

@singleton()
export class VKBContextEngine {
  private readonly httpClient: HttpClient;
  private readonly enabled: boolean;
  private readonly maxTerms: number;
  private readonly maxExamples: number;
  private readonly lookupMoreExamples: number;
  private readonly renderOptions: GlossaryRenderOptions;
  private readonly tokenManager: VKBTokenManager;

  constructor(@inject(DITokens.CONFIG) botConfig: Config) {
    const config: VKBContextEngineConfig = botConfig.getConfig().vkbContextEngine ?? {
      enabled: false,
      baseURL: 'http://localhost:8080',
    };
    this.enabled = config.enabled;
    this.maxTerms = config.maxTerms ?? DEFAULT_MAX_TERMS;
    this.maxExamples = config.maxExamples ?? DEFAULT_MAX_EXAMPLES;
    this.lookupMoreExamples = config.lookupMoreExamples ?? DEFAULT_LOOKUP_MORE_EXAMPLES;
    this.renderOptions = {
      maxExampleLen: config.maxExampleLen ?? DEFAULT_MAX_EXAMPLE_LEN,
      maxRiffs: config.maxRiffs ?? DEFAULT_MAX_RIFFS,
    };

    // Authorization is resolved per-request via tokenManager — not baked into
    // defaultHeaders — so an auto-renewed token reaches every call without
    // rebuilding the client.
    this.httpClient = new HttpClient({
      baseURL: config.baseURL,
      defaultHeaders: { 'Content-Type': 'application/json' },
      defaultTimeout: config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    });

    this.tokenManager = new VKBTokenManager({
      httpClient: this.httpClient,
      password: config.authPassword,
      staticToken: config.authToken,
    });
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  /**
   * One real /chat/context call, so a wrong URL, a rejected password, a
   * removed endpoint or a name index that is not built yet shows up at startup
   * rather than as an empty glossary on the first message. The probe query is
   * shorter than VKB's vector-fallback minimum, so it costs no embedding call.
   * Never throws.
   */
  async healthCheck(): Promise<boolean> {
    if (!this.enabled) {
      return false;
    }
    try {
      await this.withAuthRetry((headers) =>
        this.httpClient.post<VKBChatContextResponse>(
          '/api/v1/chat/context',
          { query: HEALTH_PROBE_QUERY, max_terms: 1, max_examples: 1 },
          { headers },
        ),
      );
      return true;
    } catch (err) {
      logger.warn(`${LOG_TAG} Health check failed — glossary will stay empty until VKB answers:`, err);
      return false;
    }
  }

  /**
   * Glossary block for the names that occur in a user message.
   * Empty string on any failure / disabled state / empty query / no matches.
   */
  async fetchGlossary(query: string): Promise<string> {
    const context = await this.fetchContext(query, { max_terms: this.maxTerms, max_examples: this.maxExamples });
    if (!context) {
      return '';
    }
    return renderGlossary(context.terms, context.riffs, this.renderOptions);
  }

  /**
   * Glossary block for one term, with more examples per meaning than the
   * per-message glossary carries. Empty string when nothing matches.
   */
  async lookupTerm(term: string): Promise<string> {
    const context = await this.fetchContext(term, { max_terms: 1, max_examples: this.maxExamples });
    if (!context) {
      return '';
    }
    const extra: ExtraExamples = new Map();
    const senses = context.terms.flatMap((t) => t.senses).filter((s) => s.more_examples);
    await Promise.all(
      senses.map(async (sense) => {
        try {
          const page = await this.fetchExamples(sense.key, { limit: this.lookupMoreExamples });
          extra.set(sense.key, page.examples);
        } catch (err) {
          logger.warn(`${LOG_TAG} examples failed for key=${sense.key}:`, err);
        }
      }),
    );
    return renderGlossary(context.terms, context.riffs, this.renderOptions, extra);
  }

  private async fetchContext(
    query: string,
    limits: Pick<VKBChatContextRequest, 'max_terms' | 'max_examples'>,
  ): Promise<VKBChatContextResponse | null> {
    if (!this.enabled) {
      return null;
    }
    const trimmed = query.trim();
    if (!trimmed) {
      return null;
    }
    try {
      return await this.withAuthRetry((headers) =>
        this.httpClient.post<VKBChatContextResponse>(
          '/api/v1/chat/context',
          { query: trimmed, ...limits },
          { headers },
        ),
      );
    } catch (err) {
      logger.warn(`${LOG_TAG} chat/context failed for query="${truncate(trimmed, 80)}":`, err);
      return null;
    }
  }

  private fetchExamples(key: string, query: VKBEntityExamplesQuery): Promise<VKBEntityExamplesResponse> {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined) {
        params.set(k, String(v));
      }
    }
    const path = `/api/v1/chat/entities/${encodeURIComponent(key)}/examples?${params}`;
    return this.withAuthRetry((headers) => this.httpClient.get<VKBEntityExamplesResponse>(path, { headers }));
  }

  /**
   * Run a request with a freshly-resolved bearer token. On 401 — token
   * expired, or VKB restarted with a new authSecret and invalidated every
   * outstanding token — drop the cached token and retry exactly once with a
   * newly-minted one.
   */
  private async withAuthRetry<T>(send: (headers: Record<string, string> | undefined) => Promise<T>): Promise<T> {
    try {
      return await send(await this.authHeaders());
    } catch (err) {
      if (err instanceof HttpClientError && err.status === 401 && this.tokenManager.canRefresh) {
        this.tokenManager.invalidate();
        return send(await this.authHeaders());
      }
      throw err;
    }
  }

  /** Authorization header for VKB requests, or undefined when no auth is configured. */
  private async authHeaders(): Promise<Record<string, string> | undefined> {
    const token = await this.tokenManager.getToken();
    return token ? { Authorization: `Bearer ${token}` } : undefined;
  }
}

function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  return `${s.slice(0, max - 1)}…`;
}
