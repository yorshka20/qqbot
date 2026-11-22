// Anthropic Provider implementation

import { HttpClient, logger, ResourceDownloader } from '@qqbot/shared';
import { detectMimeType } from '@qqbot/shared/image';
import { AIProvider } from '../base/AIProvider';
import type { LLMCapability } from '../capabilities/LLMCapability';
import type { CapabilityType, VisionImage } from '../capabilities/types';
import type { VisionCapability } from '../capabilities/VisionCapability';
import { ProviderRefusalError } from '../errors';
import type {
  AIGenerateOptions,
  AIGenerateResponse,
  ChatMessage,
  ContentPart,
  ConversationHistoryRole,
  StreamingHandler,
  ThinkingBlockEcho,
  ToolDefinition,
} from '../types';
import { contentToPlainString } from '../utils/contentUtils';
import { AnthropicModelCatalog, type AnthropicModelInfo, type AnthropicThinkingOff } from './anthropicModelCatalog';

export interface AnthropicProviderConfig {
  apiKey: string;
  model?: string; // claude-3-opus, claude-3-sonnet, claude-3-haiku, etc.
  defaultTemperature?: number;
  defaultMaxTokens?: number;
  resourceSavePath?: string; // Directory path to save downloaded resources
  /** Enable Anthropic server-side web_search_20250305 tool. Default: false. */
  nativeWebSearch?: boolean;
}

interface AnthropicMessage {
  role: ConversationHistoryRole;
  content: AnthropicContent;
}

interface AnthropicSystemBlock {
  type: 'text';
  text: string;
  cache_control?: { type: 'ephemeral' };
}

interface AnthropicMessagesRequestBody {
  model: string;
  max_tokens: number;
  messages: AnthropicMessage[];
  system?: AnthropicSystemBlock[];
  tools?: AnthropicTool[];
  tool_choice?: { type: 'auto' | 'any' | 'none' | 'tool'; name?: string };
  thinking?: { type: 'adaptive'; display?: 'summarized' | 'omitted' } | AnthropicThinkingOff;
  output_config?: { effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max' };
  fallbacks?: 'default';
}

interface AnthropicStreamRequestBody extends AnthropicMessagesRequestBody {
  stream: true;
}

interface AnthropicVisionRequestBody {
  model: string;
  max_tokens: number;
  messages: Array<{ role: 'user'; content: AnthropicMessage['content'] }>;
  system?: AnthropicSystemBlock[];
  fallbacks?: 'default';
}

interface AnthropicUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

/**
 * Anthropic's `input_tokens` counts only the prompt after the last cache breakpoint; cache
 * reads and writes are reported beside it. `promptTokens` is the whole prompt, as every other
 * provider reports it, with the cache reads as its cached part.
 */
function toUsage(usage: AnthropicUsage): NonNullable<AIGenerateResponse['usage']> {
  const cachedPromptTokens = usage.cache_read_input_tokens ?? 0;
  const promptTokens = usage.input_tokens + cachedPromptTokens + (usage.cache_creation_input_tokens ?? 0);
  return {
    promptTokens,
    completionTokens: usage.output_tokens,
    totalTokens: promptTokens + usage.output_tokens,
    cachedPromptTokens,
  };
}

interface AnthropicMessagesResponse {
  content: AnthropicContentBlock[];
  usage?: AnthropicUsage;
  model: string;
  stop_reason?: string | null;
  /** Set only on `stop_reason: "refusal"`; every field may be null. */
  stop_details?: {
    category?: string | null;
    explanation?: string | null;
    recommended_model?: string | null;
  } | null;
}

interface AnthropicStreamChunk {
  type: string;
  delta?: { text?: string; thinking?: string };
  usage?: AnthropicUsage;
}

function isAnthropicStreamChunk(value: unknown): value is AnthropicStreamChunk {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  return typeof Reflect.get(value, 'type') === 'string';
}

type AnthropicTextBlock = { type: 'text'; text: string; cache_control?: { type: 'ephemeral' } };
type AnthropicImageBlock = { type: 'image'; source: { type: string; media_type: string; data: string } };
type AnthropicToolUseBlock = { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> };
type AnthropicToolResultBlock = {
  type: 'tool_result';
  tool_use_id: string;
  content: string | AnthropicTextBlock[];
  is_error?: boolean;
};
type AnthropicThinkingBlock = { type: 'thinking'; thinking: string; signature?: string };
type AnthropicRedactedThinkingBlock = { type: 'redacted_thinking'; data: string };
type AnthropicFallbackBlock = { type: 'fallback'; from: { model: string }; to: { model: string } };
type AnthropicContentBlock =
  | AnthropicFallbackBlock
  | AnthropicTextBlock
  | AnthropicImageBlock
  | AnthropicToolUseBlock
  | AnthropicToolResultBlock
  | AnthropicThinkingBlock
  | AnthropicRedactedThinkingBlock;
type AnthropicContent = string | AnthropicContentBlock[];
type AnthropicClientTool = {
  name: string;
  description?: string;
  input_schema: ToolDefinition['parameters'];
};
type AnthropicWebSearchTool = {
  type: 'web_search_20250305';
  name: 'web_search';
  max_uses?: number;
};
type AnthropicTool = AnthropicClientTool | AnthropicWebSearchTool;

const ANTHROPIC_DEFAULT_MODEL = 'claude-3-sonnet-20240229';
/**
 * Translate the pipeline's reasoning effort into Claude's thinking controls.
 *
 * Current Claude models take `output_config.effort` (an enum) and reject the older
 * `thinking.budget_tokens` with a 400. `none` turns thinking off with whichever value
 * the model accepts (`thinkingOff`, from the Models API); both off values are accepted
 * only at effort `high` or below, so they are never emitted with `output_config`. A
 * model that cannot turn thinking off runs adaptive at `low`, its least thinking.
 * `minimal` has no Claude equivalent below `low`, so it maps there.
 *
 * Whenever thinking is on, `display: 'summarized'` is requested: the API default is
 * `omitted`, under which thinking blocks arrive with an empty `thinking` field, so
 * without it there is nothing to normalize into `reasoningContent`. `display` only
 * controls visibility — thinking depth and billing are unchanged.
 */
const ANTHROPIC_ADAPTIVE_THINKING = { type: 'adaptive', display: 'summarized' } as const;

type AnthropicThinkingControls = Pick<AnthropicMessagesRequestBody, 'thinking' | 'output_config'>;

async function mapReasoningEffortToAnthropic(
  effort: AIGenerateOptions['reasoningEffort'],
  model: string,
  catalog: AnthropicModelCatalog,
): Promise<AnthropicThinkingControls> {
  switch (effort) {
    case 'none': {
      const off = await catalog.thinkingOff(model);
      return off ? { thinking: off } : { thinking: ANTHROPIC_ADAPTIVE_THINKING, output_config: { effort: 'low' } };
    }
    case 'minimal':
    case 'low':
      return { thinking: ANTHROPIC_ADAPTIVE_THINKING, output_config: { effort: 'low' } };
    case 'medium':
      return { thinking: ANTHROPIC_ADAPTIVE_THINKING, output_config: { effort: 'medium' } };
    case 'high':
      return { thinking: ANTHROPIC_ADAPTIVE_THINKING, output_config: { effort: 'high' } };
    default:
      return { thinking: ANTHROPIC_ADAPTIVE_THINKING };
  }
}

const ANTHROPIC_WEB_SEARCH_TOOL_NAME = 'web_search';
const ANTHROPIC_WEB_SEARCH_TOOL_TYPE = 'web_search_20250305';
const ANTHROPIC_WEB_SEARCH_MAX_USES = 5;
const ANTHROPIC_PAUSE_TURN_MAX_CONTINUATIONS = 3;

/**
 * Server-side refusal fallback (beta `server-side-fallback-2026-07-01`): when a safety
 * classifier declines a request, the API re-runs it inside the same call on the model
 * Anthropic recommends for that refusal category (e.g. Opus 5.5 → Opus 5 / Opus 4.8), so
 * a classifier false positive is answered by Claude instead of leaving the bot. Categories
 * with no fallback (e.g. `reasoning_extraction`) still return the refusal.
 * Rejected by the Batches API.
 */
const ANTHROPIC_FALLBACKS = 'default' as const;
const ANTHROPIC_FALLBACK_BETA = 'server-side-fallback-2026-07-01';

function toAnthropicTextBlocks(text: string): AnthropicTextBlock[] {
  return [{ type: 'text', text }];
}

function parseToolArguments(argumentsText: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(argumentsText);
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function stringifyToolResultContent(content: ChatMessage['content']): string {
  return typeof content === 'string' ? content : contentToPlainString(content);
}

const ANTHROPIC_FINISHED_STOP_REASONS = new Set(['end_turn', 'tool_use', 'stop_sequence']);

/**
 * A provider that knows why it produced nothing says so instead of returning an empty
 * completion (`max_tokens`, `model_context_window_exceeded`, a `pause_turn` past the
 * continuation limit). `refusal` fails even with text: a safety classifier halted the
 * output, so the text is a fragment cut mid-sentence, not a shorter answer, and
 * returned as success it is sent to the chat as if complete.
 */
function assertTurnUsable(response: AnthropicMessagesResponse, content: AnthropicContentBlock[]): void {
  const stopReason = response.stop_reason;
  if (stopReason && ANTHROPIC_FINISHED_STOP_REASONS.has(stopReason)) {
    return;
  }
  const text = extractAnthropicText(content);
  const hasToolUse = content.some((block) => block.type === 'tool_use');
  if (stopReason === 'refusal') {
    const details = response.stop_details;
    logger.warn(
      `[AnthropicProvider] ${response.model} refused: category=${details?.category ?? 'unspecified'} ` +
        `explanation=${details?.explanation ?? 'none'} recommended_model=${details?.recommended_model ?? 'none'} ` +
        `fallbacks=${describeFallbacks(content) || 'none'} output_tokens=${response.usage?.output_tokens ?? 'unknown'} ` +
        `partial_text=${JSON.stringify(text.slice(0, 300))}`,
    );
    throw new ProviderRefusalError(
      'anthropic',
      response.model,
      'stop_reason=refusal',
      details?.category ?? null,
      details?.explanation ?? null,
    );
  }
  if (text.length > 0 || hasToolUse) {
    return;
  }
  // Counts stay out of the error message: LLMService classifies retries by matching
  // status-like numbers in it.
  logger.warn(
    `[AnthropicProvider] unusable turn: stop_reason=${stopReason ?? 'none'} ` +
      `output_tokens=${response.usage?.output_tokens ?? 'unknown'} text=0 chars`,
  );
  throw new Error(`Anthropic returned no usable content (stop_reason=${stopReason ?? 'none'})`);
}

function describeFallbacks(content: AnthropicContentBlock[]): string {
  return content
    .filter((block): block is AnthropicFallbackBlock => block.type === 'fallback')
    .map((block) => `${block.from.model}->${block.to.model}`)
    .join(',');
}

/**
 * The part of a turn the serving model wrote. A `fallback` block marks where a declined
 * model handed over; the thinking and tool_use blocks before it belong to the declined
 * model and must not be echoed back, so only what follows the last boundary is the turn.
 */
function servedContent(content: AnthropicContentBlock[]): AnthropicContentBlock[] {
  const boundary = content.findLastIndex((block) => block.type === 'fallback');
  return boundary < 0 ? content : content.slice(boundary + 1);
}

function extractAnthropicText(blocks: AnthropicContentBlock[]): string {
  return blocks
    .filter((block): block is AnthropicTextBlock => block.type === 'text')
    .map((block) => block.text)
    .join('\n')
    .trim();
}

function extractAnthropicReasoning(blocks: AnthropicContentBlock[]): string | undefined {
  const text = blocks
    .filter((block): block is AnthropicThinkingBlock => block.type === 'thinking')
    .map((block) => block.thinking)
    .join('\n\n')
    .trim();
  return text || undefined;
}

/**
 * Thinking blocks of a response, verbatim, for echo-back on the next tool round.
 * The API requires the tool_use assistant turn to come back with its thinking blocks
 * intact (signatures unmodified); without them the model re-derives its reasoning
 * from scratch every round.
 */
function extractThinkingBlockEchoes(blocks: AnthropicContentBlock[]): ThinkingBlockEcho[] {
  return blocks.filter(
    (block): block is AnthropicThinkingBlock | AnthropicRedactedThinkingBlock =>
      block.type === 'thinking' || block.type === 'redacted_thinking',
  );
}

/** Convert our ChatMessage content (string | ContentPart[]) to Anthropic message content. */
function toAnthropicContent(content: ChatMessage['content']): AnthropicContent {
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return '';
  }
  return content.map((part: ContentPart) => {
    if (part.type === 'text') {
      return { type: 'text' as const, text: part.text };
    }
    // type === 'image_url': convert to Anthropic image block (base64 source)
    const url = part.image_url.url;
    const dataUrlMatch = /^data:([^;]+);base64,(.+)$/.exec(url);
    const mediaType = dataUrlMatch ? dataUrlMatch[1] : 'image/jpeg';
    const data = dataUrlMatch ? dataUrlMatch[2] : url.replace(/^data:[^;]+;base64,/, '');
    return { type: 'image' as const, source: { type: 'base64', media_type: mediaType, data } };
  });
}

/**
 * Anthropic Provider implementation
 * Implements LLM and Vision capabilities
 * Supports Claude 3 models with vision support
 */
export class AnthropicProvider extends AIProvider implements LLMCapability, VisionCapability {
  readonly name = 'anthropic';
  override readonly supportsToolUse = true;
  // The API answers stop_reason=refusal, category=reasoning_extraction when a prompt replays a
  // model's reasoning or asks for private notes in the reply (Claude API docs, "Refusals and
  // fallback" → "Keep reasoning in thinking blocks").
  override readonly acceptsIntrospection = false;
  private config: AnthropicProviderConfig;
  private baseUrl = 'https://api.anthropic.com/v1';
  private _capabilities: CapabilityType[];
  private httpClient: HttpClient;

  /**
   * Track history cache breakpoint positions per session.
   * Key: episodeKey, Value: message index where cache_control was first placed.
   * On subsequent turns, the breakpoint stays at the same index so the prefix matches → cache read.
   */
  private historyCacheAnchors = new Map<string, number>();
  private static readonly MAX_CACHE_ANCHORS = 100;
  private readonly models = new AnthropicModelCatalog((model) =>
    this.httpClient.get<AnthropicModelInfo>(`/models/${encodeURIComponent(model)}`),
  );

  constructor(config: AnthropicProviderConfig) {
    super();
    this.config = config;

    // Explicitly declare supported capabilities
    // Anthropic Claude 3 supports both LLM and Vision
    this._capabilities = ['llm', 'function_calling', 'vision'];
    if (config.nativeWebSearch) {
      this._capabilities.push('native_web_search');
    }

    // Configure HttpClient
    this.httpClient = new HttpClient({
      baseURL: this.baseUrl,
      defaultHeaders: {
        'Content-Type': 'application/json',
        'x-api-key': this.config.apiKey,
        'anthropic-version': '2023-06-01',
        'anthropic-beta': ['prompt-caching-2024-07-31', ANTHROPIC_FALLBACK_BETA].join(','),
      },
      defaultTimeout: 120000, // 2 minutes default timeout for AI processing
    });

    if (this.isAvailable()) {
      logger.info('[AnthropicProvider] Initialized');
    }
  }

  isAvailable(): boolean {
    return !!this.config.apiKey;
  }

  async checkAvailability(): Promise<boolean> {
    if (!this.isAvailable()) {
      return false;
    }

    try {
      // Test API connection by making a simple request
      await this.httpClient.post(
        '/messages',
        {
          model: this.config.model || 'claude-3-sonnet-20240229',
          max_tokens: 1,
          messages: [{ role: 'user', content: 'test' }],
        },
        { timeout: 5000 },
      );
      return true;
    } catch (error) {
      logger.debug('[AnthropicProvider] Availability check failed:', error);
      // If we get a 401 or 400, the API is reachable but token/request might be invalid
      // If we get a network error, the API is not reachable
      if (error instanceof Error && error.message.includes('timeout')) {
        return false;
      }
      // Other errors (like 401, 400) mean the API is reachable
      return true;
    }
  }

  getConfig(): Record<string, unknown> {
    return {
      model: this.config.model || 'claude-3-sonnet-20240229',
      defaultTemperature: this.config.defaultTemperature || 0.7,
      defaultMaxTokens: this.config.defaultMaxTokens || 2000,
    };
  }

  /**
   * Get capabilities supported by this provider
   * Anthropic Claude 3 supports LLM text generation and Vision (multimodal)
   */
  override getDefaultModel(): string {
    return this.config.model ?? ANTHROPIC_DEFAULT_MODEL;
  }

  getCapabilities(): CapabilityType[] {
    return this._capabilities;
  }

  async generate(prompt: string, options?: AIGenerateOptions): Promise<AIGenerateResponse> {
    const model = options?.model ?? this.getDefaultModel();

    try {
      logger.info(`[STATS] [AnthropicProvider] Generating with model: ${model}`);
      const maxTokens = await this.models.maxTokens(model, options?.maxTokens ?? this.config.defaultMaxTokens);

      let messages = await this.buildAnthropicMessages(prompt, options);
      this.addHistoryCacheBreakpoint(messages, options);
      const tools = this.buildAnthropicTools(options);
      const explicitSystem = this.buildAnthropicSystemPrompt(options);
      const thinkingControls = await mapReasoningEffortToAnthropic(options?.reasoningEffort, model, this.models);
      let data: AnthropicMessagesResponse | null = null;
      // A pause_turn continuation returns only the blocks written after the pause, so
      // the turn is every response's content in order.
      const turnContent: AnthropicContentBlock[] = [];

      for (let continuation = 0; continuation <= ANTHROPIC_PAUSE_TURN_MAX_CONTINUATIONS; continuation++) {
        const requestBody: AnthropicMessagesRequestBody = {
          model,
          max_tokens: maxTokens,
          messages,
          ...thinkingControls,
          fallbacks: ANTHROPIC_FALLBACKS,
        };
        if (explicitSystem?.length) {
          requestBody.system = explicitSystem;
        }
        if (tools.length > 0) {
          requestBody.tools = tools;
          requestBody.tool_choice = { type: 'auto' };
        }

        data = await this.httpClient.post<AnthropicMessagesResponse>('/messages', requestBody);
        turnContent.push(...data.content);
        if (data.stop_reason !== 'pause_turn') {
          break;
        }
        logger.debug('[AnthropicProvider] Received pause_turn, continuing server-tool turn');
        messages = [...messages, { role: 'assistant', content: data.content }];
      }

      if (!data) {
        throw new Error('Anthropic response missing');
      }
      assertTurnUsable(data, turnContent);

      const fallbacks = describeFallbacks(turnContent);
      if (fallbacks) {
        logger.warn(`[AnthropicProvider] refused and served by a fallback model: ${fallbacks}`);
      }
      const served = servedContent(turnContent);
      const text = extractAnthropicText(served);
      const usage = data.usage ? toUsage(data.usage) : undefined;

      const result: AIGenerateResponse = {
        text,
        usage,
        reasoningContent: extractAnthropicReasoning(served),
        metadata: {
          model: data.model,
        },
      };
      // Server-side fallback (and its sticky routing, which leaves no fallback block)
      // serves the turn on another model; `model` names the one that wrote it.
      if (data.model && data.model !== model) {
        result.resolvedModel = data.model;
      }

      const thinkingBlocks = extractThinkingBlockEchoes(served);
      if (thinkingBlocks.length > 0) {
        result.thinkingBlocks = thinkingBlocks;
      }

      const toolUseBlocks = served.filter((block): block is AnthropicToolUseBlock => block.type === 'tool_use');
      if (toolUseBlocks.length > 0) {
        result.functionCalls = toolUseBlocks.map((block) => ({
          name: block.name,
          arguments: JSON.stringify(block.input ?? {}),
          toolCallId: block.id,
        }));
      }

      return result;
    } catch (error) {
      const err = error instanceof Error ? error : new Error('Unknown error');
      logger.error('[AnthropicProvider] Generation failed:', err);
      throw err;
    }
  }

  async generateStream(
    prompt: string,
    handler: StreamingHandler,
    options?: AIGenerateOptions,
  ): Promise<AIGenerateResponse> {
    const model = options?.model ?? this.getDefaultModel();

    try {
      logger.info(`[STATS] [AnthropicProvider] Generating stream with model: ${model}`);
      const maxTokens = await this.models.maxTokens(model, options?.maxTokens ?? this.config.defaultMaxTokens);

      const messages = await this.buildAnthropicMessages(prompt, options);
      this.addHistoryCacheBreakpoint(messages, options);
      const tools = this.buildAnthropicTools(options);

      // Use HttpClient stream method for streaming requests
      const requestBody: AnthropicStreamRequestBody = {
        model,
        max_tokens: maxTokens,
        messages,
        stream: true,
        ...(await mapReasoningEffortToAnthropic(options?.reasoningEffort, model, this.models)),
        fallbacks: ANTHROPIC_FALLBACKS,
      };
      const explicitSystemStream = this.buildAnthropicSystemPrompt(options);
      if (explicitSystemStream?.length) {
        requestBody.system = explicitSystemStream;
      }
      if (tools.length > 0) {
        requestBody.tools = tools;
        requestBody.tool_choice = { type: 'auto' };
      }

      const stream = await this.httpClient.stream('/messages', {
        method: 'POST',
        body: requestBody,
      });

      const reader = stream.getReader();
      const decoder = new TextDecoder();
      let fullText = '';
      let fullReasoning = '';
      let usage: AIGenerateResponse['usage'] | undefined;

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }

          const chunk = decoder.decode(value, { stream: true });
          const lines = chunk.split('\n').filter((line) => line.trim() && line.startsWith('data: '));

          for (const line of lines) {
            try {
              const jsonStr = line.substring(6); // Remove 'data: ' prefix
              if (jsonStr === '[DONE]') {
                continue;
              }

              const parsed = JSON.parse(jsonStr);
              if (!isAnthropicStreamChunk(parsed)) {
                continue;
              }

              if (parsed.type === 'content_block_delta' && parsed.delta?.text) {
                fullText += parsed.delta.text;
                handler(parsed.delta.text);
              }

              if (parsed.type === 'content_block_delta' && parsed.delta?.thinking) {
                fullReasoning += parsed.delta.thinking;
              }

              if (parsed.type === 'message_stop' && parsed.usage) {
                usage = toUsage(parsed.usage);
              }
            } catch (parseError) {
              logger.debug('[AnthropicProvider] Failed to parse stream chunk:', parseError);
            }
          }
        }
      } finally {
        reader.releaseLock();
      }

      return {
        text: fullText,
        usage,
        reasoningContent: fullReasoning.trim() || undefined,
      };
    } catch (error) {
      const err = error instanceof Error ? error : new Error('Unknown error');
      logger.error('[AnthropicProvider] Stream generation failed:', err);
      throw err;
    }
  }

  async generateWithVision(
    prompt: string,
    images: VisionImage[],
    options?: AIGenerateOptions,
  ): Promise<AIGenerateResponse> {
    const model = options?.model ?? this.config.model ?? 'claude-3-opus-20240229';

    try {
      logger.info(`[STATS] [AnthropicProvider] Generating with vision, model: ${model}`);
      const maxTokens = await this.models.maxTokens(model, options?.maxTokens ?? this.config.defaultMaxTokens);

      // Build content array with text and images
      const content: AnthropicContentBlock[] = [{ type: 'text', text: prompt }];

      // Add images to content
      for (const image of images) {
        let imageData: string;

        // Use ResourceDownloader to handle various input formats
        if (image.base64) {
          imageData = image.base64;
        } else if (image.url) {
          // Download from URL and convert to base64
          // Anthropic API limit: 5MB per image, 32MB per request
          imageData = await ResourceDownloader.downloadToBase64(image.url, {
            timeout: 30000, // 30 seconds timeout
            maxSize: 5 * 1024 * 1024, // 5MB maximum (Anthropic API limit)
            savePath: this.config.resourceSavePath, // Use provider-specific save path if configured
            filename: `anthropic_image_${Date.now()}`,
          });
        } else if (image.file) {
          // Read file and convert to base64
          // Anthropic API limit: 5MB per image, 32MB per request
          imageData = await ResourceDownloader.downloadToBase64(image.file, {
            timeout: 5000, // 5 seconds for local file
            maxSize: 5 * 1024 * 1024, // 5MB maximum (Anthropic API limit)
            savePath: this.config.resourceSavePath, // Use provider-specific save path if configured
            filename: `anthropic_image_${Date.now()}`,
          });
        } else {
          throw new Error('Invalid image format. Must provide base64, url, or file.');
        }

        const mimeType = await detectMimeType(Buffer.from(imageData, 'base64'));
        content.push({
          type: 'image',
          source: {
            type: 'base64',
            media_type: mimeType,
            data: imageData,
          },
        });
      }

      const requestBody: AnthropicVisionRequestBody = {
        model,
        max_tokens: maxTokens,
        messages: [
          {
            role: 'user',
            content,
          },
        ],
        fallbacks: ANTHROPIC_FALLBACKS,
      };
      if (options?.systemPrompt?.trim()) {
        requestBody.system = [{ type: 'text', text: options.systemPrompt, cache_control: { type: 'ephemeral' } }];
      }

      const data = await this.httpClient.post<AnthropicMessagesResponse>('/messages', requestBody);
      assertTurnUsable(data, data.content);

      const text = extractAnthropicText(servedContent(data.content));
      const usage = data.usage ? toUsage(data.usage) : undefined;

      return {
        text,
        usage,
        resolvedModel: model,
        metadata: {
          model: data.model,
        },
      };
    } catch (error) {
      const err = error instanceof Error ? error : new Error('Unknown error');
      logger.error('[AnthropicProvider] Vision generation failed:', err);
      throw err;
    }
  }

  /**
   * Explain image(s): describe image content as text. Prompt is the full rendered text from the dedicated explain-image template.
   */
  async explainImages(images: VisionImage[], prompt: string, options?: AIGenerateOptions): Promise<AIGenerateResponse> {
    return this.generateWithVision(prompt, images, options);
  }

  async generateStreamWithVision(
    prompt: string,
    images: VisionImage[],
    handler: StreamingHandler,
    options?: AIGenerateOptions,
  ): Promise<AIGenerateResponse> {
    // Similar to generateWithVision but with streaming
    // Implementation would be similar to generateStream but with image content
    // For brevity, we'll use the non-streaming version and convert
    const response = await this.generateWithVision(prompt, images, options);
    // In a real implementation, you would stream the response
    handler(response.text);
    return response;
  }

  private buildAnthropicSystemPrompt(options?: AIGenerateOptions): AnthropicSystemBlock[] | undefined {
    const systemParts: string[] = [];

    const explicitSystem = options?.messages
      ?.filter((m) => m.role === 'system')
      .map((m) => contentToPlainString(m.content))
      .join('\n\n');
    if (explicitSystem?.trim()) {
      systemParts.push(explicitSystem);
    } else if (options?.systemPrompt?.trim()) {
      systemParts.push(options.systemPrompt);
    }

    if (systemParts.length === 0) {
      return undefined;
    }

    // Return system blocks with cache_control on the last block.
    // Anthropic caches everything up to and including the block with cache_control.
    return systemParts.map((text, i) => {
      const block: AnthropicSystemBlock = { type: 'text', text };
      if (i === systemParts.length - 1) {
        block.cache_control = { type: 'ephemeral' };
      }
      return block;
    });
  }

  private async buildAnthropicMessages(prompt: string, options?: AIGenerateOptions): Promise<AnthropicMessage[]> {
    if (options?.messages?.length) {
      return this.mapChatMessagesToAnthropic(options.messages);
    }

    return [{ role: 'user', content: prompt }];
  }

  private mapChatMessagesToAnthropic(messages: ChatMessage[]): AnthropicMessage[] {
    const mapped: AnthropicMessage[] = [];

    for (const message of messages) {
      if (message.role === 'system') {
        continue;
      }

      if (message.role === 'assistant' && message.tool_calls?.length) {
        const content: AnthropicContentBlock[] = [];
        // Replay this turn's thinking blocks verbatim, ahead of text/tool_use — the
        // order the API produced them in. Only Anthropic responses carry
        // thinking_blocks, so presence implies this provider produced the turn.
        for (const block of message.thinking_blocks ?? []) {
          if (block.type === 'redacted_thinking') {
            content.push({ type: 'redacted_thinking', data: block.data ?? '' });
          } else {
            content.push({ type: 'thinking', thinking: block.thinking ?? '', signature: block.signature });
          }
        }
        const assistantText = contentToPlainString(message.content).trim();
        if (assistantText) {
          content.push(...toAnthropicTextBlocks(assistantText));
        }
        for (const toolCall of message.tool_calls) {
          content.push({
            type: 'tool_use',
            id: toolCall.id,
            name: toolCall.name,
            input: parseToolArguments(toolCall.arguments),
          });
        }
        mapped.push({ role: 'assistant', content });
        continue;
      }

      if (message.role === 'tool') {
        mapped.push({
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: message.tool_call_id ?? '',
              content: stringifyToolResultContent(message.content),
            },
          ],
        });
        continue;
      }

      mapped.push({
        role: message.role === 'assistant' ? 'assistant' : 'user',
        content: toAnthropicContent(message.content),
      });
    }

    return mapped;
  }

  /**
   * Add cache_control breakpoint at a stable position in conversation history.
   * First request for a session: set breakpoint at the end of history (2nd-to-last message) → cache write.
   * Subsequent requests: reuse the same absolute index → prefix matches → cache read.
   * New messages after the anchor are regular input (1x), avoiding the 1.25x write penalty.
   */
  private addHistoryCacheBreakpoint(messages: AnthropicMessage[], options?: AIGenerateOptions): void {
    const cacheKey = options?.episodeKey;
    if (!cacheKey || messages.length < 3) return;

    // Determine the anchor: reuse previous position or set a new one
    let anchorIndex = this.historyCacheAnchors.get(cacheKey);

    if (anchorIndex === undefined) {
      // First request: anchor at end of history (2nd-to-last message)
      anchorIndex = messages.length - 2;
      // Evict oldest entries if map is too large
      if (this.historyCacheAnchors.size >= AnthropicProvider.MAX_CACHE_ANCHORS) {
        const firstKey = this.historyCacheAnchors.keys().next().value;
        if (firstKey !== undefined) this.historyCacheAnchors.delete(firstKey);
      }
      this.historyCacheAnchors.set(cacheKey, anchorIndex);
    }

    // Ensure anchor is within bounds (history may have been trimmed/summarized)
    if (anchorIndex >= messages.length - 1 || anchorIndex < 0) return;

    const target = messages[anchorIndex];
    if (typeof target.content === 'string') {
      target.content = [{ type: 'text', text: target.content, cache_control: { type: 'ephemeral' } }];
    } else if (Array.isArray(target.content) && target.content.length > 0) {
      (target.content[target.content.length - 1] as AnthropicTextBlock).cache_control = { type: 'ephemeral' };
    }
  }

  private buildAnthropicTools(options?: AIGenerateOptions): AnthropicTool[] {
    const tools: AnthropicTool[] = [];

    // Effective flag: explicit call-site value wins; otherwise fall back to provider config.
    // Native search supersedes our local `search` tool — when active, we filter it from the
    // caller's tool list so the model sees one search affordance, not two.
    const useNativeWebSearch = options?.nativeWebSearch ?? this.config.nativeWebSearch ?? false;

    if (useNativeWebSearch) {
      tools.push({
        type: ANTHROPIC_WEB_SEARCH_TOOL_TYPE,
        name: ANTHROPIC_WEB_SEARCH_TOOL_NAME,
        max_uses: ANTHROPIC_WEB_SEARCH_MAX_USES,
      });
    }

    if (options?.tools?.length) {
      const callerTools = useNativeWebSearch
        ? options.tools.filter((t) => t.name !== ANTHROPIC_WEB_SEARCH_TOOL_NAME && t.name !== 'search')
        : options.tools;
      tools.push(
        ...callerTools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          input_schema: tool.parameters,
        })),
      );
    }

    // Add cache_control to the last tool so Anthropic caches system + tools prefix
    if (tools.length > 0) {
      (tools[tools.length - 1] as Record<string, unknown>).cache_control = { type: 'ephemeral' };
    }

    return tools;
  }
}
