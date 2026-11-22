type Supported = { supported: boolean };

/** The subset of a Models API record (`GET /v1/models/{id}`) the provider acts on. */
export interface AnthropicModelInfo {
  max_tokens: number;
  capabilities: {
    thinking: {
      types: {
        disabled: Supported;
        between_tools: Supported;
      };
    };
  };
}

/** The `thinking` value that turns extended thinking off on a given model. */
export type AnthropicThinkingOff = { type: 'disabled' } | { type: 'between_tools' };

/**
 * Per-model facts read from the Models API once per model per process.
 *
 * Anthropic requests ask for the model's own output ceiling: any lower cap is a policy
 * truncation, and with adaptive thinking it also cuts the chain of thought, which is
 * charged against the same budget. The ceiling differs per model (128K on current
 * models, 64K on Haiku 4.5), and a value above it is a 400, so it is looked up rather
 * than written down.
 *
 * How thinking is turned off differs per model too, and the wrong value is a 400:
 * most models take `{type:'disabled'}`, Claude Sonnet 5.5 takes only
 * `{type:'between_tools'}`, and some (Claude Opus 5.5, Fable) accept neither. The
 * record's `capabilities.thinking.types` says which, so that is looked up as well.
 */
export class AnthropicModelCatalog {
  private readonly models = new Map<string, Promise<AnthropicModelInfo>>();

  constructor(private readonly getModel: (model: string) => Promise<AnthropicModelInfo>) {}

  /** The model's ceiling, or `requested` when a caller asks for less. */
  async maxTokens(model: string, requested?: number): Promise<number> {
    const ceiling = (await this.info(model)).max_tokens;
    if (requested === undefined) {
      return ceiling;
    }
    return Math.min(Math.max(1, Math.floor(requested)), ceiling);
  }

  /** The model's thinking-off setting, or `null` when thinking cannot be turned off. */
  async thinkingOff(model: string): Promise<AnthropicThinkingOff | null> {
    const types = (await this.info(model)).capabilities.thinking.types;
    if (types.disabled.supported) {
      return { type: 'disabled' };
    }
    if (types.between_tools.supported) {
      return { type: 'between_tools' };
    }
    return null;
  }

  private info(model: string): Promise<AnthropicModelInfo> {
    const known = this.models.get(model);
    if (known) {
      return known;
    }
    const lookup = this.getModel(model);
    // A failed lookup is not remembered, so the next request asks again.
    lookup.catch(() => this.models.delete(model));
    this.models.set(model, lookup);
    return lookup;
  }
}
