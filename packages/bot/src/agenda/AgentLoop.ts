// AgentLoop - LLM Q&A loop driven by scheduled intent (not by user message).
// Bot uses the schedule's intent as the "question" to the LLM; the loop runs multi-round (plan → tool calls → message) until the task is done, then sends the final reply.
// Also supports direct subagent execution (actionType === 'subagent') which bypasses the LLM interpretation loop.

import type { AIProvider, ChatMessage, ConcreteLLMTarget, ToolDefinition } from '@qqbot/llm';
import { formatTimeOnly, getCurrentDateTimeForPrompt, logger } from '@qqbot/shared';
import { inject, injectable } from 'tsyringe';
import { SubAgentOrchestrator } from '@/agent/SubAgentOrchestrator';
import { getRolePreset } from '@/agent/SubAgentRolePresets';
import type { PromptManager } from '@/ai';
import { AIService } from '@/ai/AIService';
import { LLMService } from '@/ai/services/LLMService';
import { executeToolCall, formatToolCatalog } from '@/ai/tools/replyTools';
import { recordActiveTarget, servedTargetOf } from '@/ai/utils/servedTarget';
import { MessageAPI } from '@/api/methods/MessageAPI';
import { getQueuedCard, withTrailingText } from '@/context/HookContextHelpers';
import { ConversationHistoryService, normalizeGroupId } from '@/conversation/history/ConversationHistoryService';
import type { Config } from '@/core/config';
import type { ProtocolName } from '@/core/config/types/protocol';
import { DITokens } from '@/core/DITokens';
import { HookManager } from '@/hooks/HookManager';
import type { HookContext } from '@/hooks/types';
import type { MessageSegment } from '@/message/types';
import { END_TURN_TOOL_NAME } from '@/tools/executors/EndTurnToolExecutor';
import type { ToolManager } from '@/tools/ToolManager';
import { parseDeliveryMarkers } from '@/utils/contentMarkers';
import type { ActionHandlerRegistry } from './ActionHandlerRegistry';
import { buildAgendaHookContext } from './AgendaHookContext';
import type { IntervalSlot } from './intervalSchedule';
import { threadEntriesForSlot } from './intervalSchedule';
import type { AgendaEventContext, AgendaItem } from './types';

/**
 * Result of the LLM loop. `hookContext` carries any reply already queued by
 * tools (e.g. `send_card` writes the rendered card into `hookContext.reply` and
 * sets `cardSent`). Direct callers (subagent/action) have no such context.
 */
interface GeneratedReply {
  text: string;
  /** The LLM that wrote `text`; null when none did, so the text is never rendered as a card. */
  servedBy: ConcreteLLMTarget | null;
  hookContext?: HookContext;
}

/**
 * AgentLoop
 *
 * Same shape as the normal reply LLM loop (user question → LLM + tools → reply), but the "question" is the schedule's intent.
 * toolManager and hookManager are required: the loop always uses generateWithTools and runs over multiple rounds to complete the task.
 * System prompt from template agenda.agent_loop_system (PromptManager).
 *
 * Also supports direct subagent spawning via `runSubAgent()` for agenda items with actionType === 'subagent'.
 */
@injectable()
export class AgentLoop {
  private readonly preferredProtocol: ProtocolName;
  private readonly botUserId: number;

  constructor(
    @inject(LLMService) private llmService: LLMService,
    @inject(MessageAPI) private messageAPI: MessageAPI,
    @inject(ConversationHistoryService) private conversationHistoryService: ConversationHistoryService,
    @inject(DITokens.PROMPT_MANAGER) private promptManager: PromptManager,
    @inject(DITokens.TOOL_MANAGER) private toolManager: ToolManager,
    @inject(HookManager) private hookManager: HookManager,
    @inject(AIService) private aiService: AIService,
    @inject(SubAgentOrchestrator) private subAgents: SubAgentOrchestrator,
    @inject(DITokens.CONFIG) config: Config,
  ) {
    this.preferredProtocol = config.getAPIConfig().preferredProtocol;
    this.botUserId = config.getBotUserId();
  }

  /**
   * Execute an agenda item via LLM loop (actionType === 'intent' or default).
   * @param item - The agenda item to run
   * @param eventContext - Optional event context (for onEvent items)
   * @returns The delivered text, or null when nothing was sent
   */
  async run(item: AgendaItem, eventContext: AgendaEventContext): Promise<string | null> {
    const { groupId, userId, isPrivate, target, contextId } = this.resolveTarget(item, eventContext);
    if (!groupId && !userId) {
      logger.warn(`[AgentLoop] Item "${item.name}" has no groupId or userId; skipping`);
      return null;
    }

    logger.info(`[AgentLoop] Running item "${item.name}" → ${target}`);

    const generated = await this.generateReply(item, contextId, eventContext);
    if (!generated) {
      logger.debug(`[AgentLoop] Item "${item.name}": no reply generated, skipping send`);
      return null;
    }

    return this.deliverReply(generated, item.name, groupId, userId, isPrivate, contextId);
  }

  /**
   * Execute an agenda item by directly spawning a subagent (actionType === 'subagent').
   * Bypasses the LLM interpretation loop — the subagent preset determines execution.
   * @param item - The agenda item with actionType='subagent' and actionTarget set
   * @param eventContext - Optional event context (for onEvent items)
   * @returns The delivered text, or null when nothing was sent
   */
  async runSubAgent(item: AgendaItem, eventContext: AgendaEventContext): Promise<string | null> {
    const presetKey = item.actionTarget;
    if (!presetKey) {
      logger.error(`[AgentLoop] Item "${item.name}" has actionType=subagent but no actionTarget`);
      return null;
    }

    const { groupId, userId, isPrivate, target, contextId } = this.resolveTarget(item, eventContext);
    if (!groupId && !userId) {
      logger.warn(`[AgentLoop] Item "${item.name}" has no groupId or userId; skipping`);
      return null;
    }

    logger.info(`[AgentLoop] Running subagent "${presetKey}" for item "${item.name}" → ${target}`);

    const preset = getRolePreset(presetKey);

    // Build task description: render preset's task.txt with intent as {{message}}, or use intent directly
    const description = this.buildSubAgentDescription(presetKey, item);

    // Parse actionParams JSON → task input
    const taskInput = this.buildSubAgentInput(item, eventContext);

    // Build parent context for the subagent
    const parentContext = {
      userId: userId ? Number(userId) : 0,
      groupId: groupId ? Number(groupId) : undefined,
      messageType: (isPrivate ? 'private' : 'group') as 'private' | 'group',
      protocol: this.preferredProtocol as string,
    };

    const configOverrides = {
      ...preset.configOverrides,
      ...(preset.defaultAllowedTools.length > 0 ? { allowedTools: preset.defaultAllowedTools } : {}),
    };

    try {
      const { output: resultText, servedBy } = await this.subAgents.run(
        preset.type,
        { description, input: taskInput, parentContext },
        configOverrides,
      );

      if (!resultText.trim()) {
        logger.warn(`[AgentLoop] Item "${item.name}": subagent returned empty result`);
        return null;
      }

      return await this.deliverReply({ text: resultText, servedBy }, item.name, groupId, userId, isPrivate, contextId);
    } catch (err) {
      logger.error(`[AgentLoop] Subagent execution failed for item "${item.name}":`, err);
      throw err;
    }
  }

  /**
   * Execute an agenda item by directly invoking a registered action handler (actionType === 'action').
   * No LLM involved — the handler runs code directly.
   * @param item - The agenda item with actionType='action' and actionTarget set
   * @param eventContext - Optional event context
   * @param registry - Action handler registry
   * @returns The delivered text, or null when nothing was sent
   */
  async runAction(
    item: AgendaItem,
    eventContext: AgendaEventContext,
    registry: ActionHandlerRegistry,
  ): Promise<string | null> {
    const handlerName = item.actionTarget;
    if (!handlerName) {
      logger.error(`[AgentLoop] Item "${item.name}" has actionType=action but no actionTarget`);
      return null;
    }

    const handler = registry.get(handlerName);
    if (!handler) {
      logger.error(`[AgentLoop] No action handler registered for "${handlerName}"`);
      return null;
    }

    const { groupId, userId, isPrivate, target, contextId } = this.resolveTarget(item, eventContext);
    const hasChatTarget = !!(groupId || userId);

    if (hasChatTarget) {
      logger.info(`[AgentLoop] Running action "${handlerName}" for item "${item.name}" → ${target}`);
    } else {
      logger.info(`[AgentLoop] Running action "${handlerName}" for item "${item.name}" (no chat target)`);
    }

    try {
      const result = await handler.execute({
        item,
        eventContext,
        groupId,
        userId,
        protocol: this.preferredProtocol,
      });

      if (result && hasChatTarget) {
        return await this.deliverReply(
          { text: result, servedBy: this.aiService.defaultCardAttribution() },
          item.name,
          groupId,
          userId,
          isPrivate,
          contextId,
        );
      }
      if (result) {
        logger.info(`[AgentLoop] Action "${handlerName}" (${item.name}): ${result}`);
      }
      return null;
    } catch (err) {
      logger.error(`[AgentLoop] Action handler "${handlerName}" failed for item "${item.name}":`, err);
      throw err;
    }
  }

  // ─── Target Resolution ──────────────────────────────────────────────────────

  private resolveTarget(
    item: AgendaItem,
    eventContext: AgendaEventContext,
  ): {
    groupId: string | undefined;
    userId: string | undefined;
    isPrivate: boolean;
    target: string;
    contextId: string;
  } {
    const groupId = item.groupId ?? eventContext?.groupId;
    const userId = item.userId ?? eventContext?.userId;
    const isPrivate = !groupId && !!userId;
    const target = isPrivate ? `user ${userId}` : `group ${groupId}`;
    const contextId = groupId ?? `private:${userId}`;
    return { groupId, userId, isPrivate, target, contextId };
  }

  // ─── Reply Delivery ─────────────────────────────────────────────────────────

  /**
   * Deliver a generated reply: resolve what to send (queued card / rendered card /
   * plain text), send via messageAPI, and write it to the session history — a send outside
   * the reply pipeline never reaches `onMessageSent`, and without the write the chat's next
   * turn would not know the bot said it. Returns the delivered text (card text for a card).
   */
  private async deliverReply(
    reply: GeneratedReply,
    itemName: string,
    groupId: string | undefined,
    userId: string | undefined,
    isPrivate: boolean,
    contextId: string,
  ): Promise<string | null> {
    const outgoing = await this.resolveOutgoing(reply, contextId);
    if (!outgoing) {
      logger.debug(`[AgentLoop] Item "${itemName}": empty reply, nothing to send`);
      return null;
    }

    let messageSeq: number;
    try {
      messageSeq = isPrivate
        ? await this.messageAPI.sendPrivateMessage(Number(userId), outgoing.message, this.preferredProtocol)
        : await this.messageAPI.sendGroupMessage(Number(groupId), outgoing.message, this.preferredProtocol);
      logger.info(
        `[AgentLoop] Item "${itemName}": sent ${outgoing.isCard ? 'card image' : `${outgoing.length} chars`} → ${isPrivate ? `user ${userId}` : `group ${groupId}`}`,
      );
    } catch (err) {
      logger.error(`[AgentLoop] Item "${itemName}": send failed`, err);
      throw err;
    }

    await this.conversationHistoryService.appendBotMessageToSession(
      { sessionType: isPrivate ? 'user' : 'group', targetId: (isPrivate ? userId : groupId) ?? '' },
      outgoing.text,
      this.preferredProtocol,
      { botUserId: this.botUserId, messageSeq },
    );
    return outgoing.text;
  }

  /**
   * Resolve the outgoing message from a generated reply. Mirrors the normal reply
   * pipeline's ResponseDispatchStage:
   *   Path 1: a tool (send_card) already rendered the card into hookContext.reply —
   *           ship those segments; trailing prose, if any, is appended after the card
   *           (delivery contract: the model's final text is always sent).
   *   Path 2: the reply text itself is card-shaped (card JSON / markdown) — render it.
   *   Path 3: plain text.
   * Returns null when there is nothing to send (including an explicit end_turn with
   * no trailing text).
   */
  private async resolveOutgoing(
    reply: GeneratedReply,
    contextId: string,
  ): Promise<{ message: string | MessageSegment[]; text: string; isCard: boolean; length: number } | null> {
    const { hookContext } = reply;
    const { text: cleanReply, skipCard } = parseDeliveryMarkers(reply.text);

    const queuedCard = hookContext ? getQueuedCard(hookContext) : null;
    if (queuedCard) {
      const { segments, textForHistory } = withTrailingText(queuedCard, cleanReply);
      return { message: segments, text: textForHistory, isCard: true, length: segments.length };
    }

    const card = skipCard ? null : await this.tryRenderCard(cleanReply, reply.servedBy, contextId);
    if (card) {
      return { message: card.segments, text: card.textForHistory, isCard: true, length: card.segments.length };
    }

    if (!cleanReply) return null;
    return { message: cleanReply, text: cleanReply, isCard: false, length: cleanReply.length };
  }

  // ─── Card Rendering ────────────────────────────────────────────────────────

  /**
   * Try to render reply text as a card image.
   * Returns the card on success, null on failure or if not suitable for card rendering.
   */
  private async tryRenderCard(
    reply: string,
    servedBy: ConcreteLLMTarget | null,
    sessionId: string,
  ): Promise<{ segments: MessageSegment[]; textForHistory: string } | null> {
    if (!servedBy) {
      return null;
    }
    try {
      const result = await this.aiService.processReplyMaybeCard(reply, sessionId, servedBy);
      if (result) {
        logger.info('[AgentLoop] Reply rendered as card image');
        return result;
      }
    } catch (err) {
      logger.warn('[AgentLoop] Card rendering failed, falling back to text:', err);
    }
    return null;
  }

  // ─── SubAgent Helpers ────────────────────────────────────────────────────────

  /**
   * Build task description for a subagent: try preset's task.txt template, fall back to intent text.
   */
  private buildSubAgentDescription(presetKey: string, item: AgendaItem): string {
    const templateName = `subagent.${presetKey}.task`;
    const tpl = this.promptManager.getTemplate(templateName);

    if (!tpl) {
      // No task.txt template — use intent directly or generic fallback
      return item.intent || `Execute scheduled task: ${item.name}`;
    }

    // Build template variables: intent as {{message}}, plus any actionParams keys
    const vars: Record<string, string> = { message: item.intent || '' };

    if (item.actionParams) {
      try {
        const params = JSON.parse(item.actionParams) as Record<string, unknown>;
        for (const [key, value] of Object.entries(params)) {
          vars[key] = typeof value === 'string' ? value : JSON.stringify(value);
        }
      } catch {
        logger.warn(`[AgentLoop] Item "${item.name}": failed to parse actionParams as template variables`);
      }
    }

    return this.promptManager.render(templateName, vars);
  }

  /**
   * Build task input for a subagent from actionParams + context fields.
   */
  private buildSubAgentInput(item: AgendaItem, eventContext: AgendaEventContext): Record<string, unknown> {
    const input: Record<string, unknown> = {
      groupId: item.groupId ?? eventContext?.groupId,
      userId: item.userId ?? eventContext?.userId,
      timestamp: new Date().toISOString(),
    };

    // Merge actionParams into input
    if (item.actionParams) {
      try {
        const params = JSON.parse(item.actionParams) as Record<string, unknown>;
        Object.assign(input, params);
      } catch {
        logger.warn(`[AgentLoop] Item "${item.name}": failed to parse actionParams JSON`);
      }
    }

    return input;
  }

  // ─── LLM Loop Helpers ────────────────────────────────────────────────────────

  /**
   * Run the LLM loop for this intent: build messages (intent as "user question"), then generateWithTools (multi-round) until done.
   */
  private async generateReply(
    item: AgendaItem,
    groupId: string,
    eventContext: AgendaEventContext,
  ): Promise<GeneratedReply | null> {
    const conversationContext = await this.fetchRecentContext(groupId);
    // Agenda tasks are system-level: include both reply and subagent scoped tools
    // so the LLM can access specialized tools (e.g. wechat_stats, wechat_report)
    const tools = this.getAgendaToolDefinitions();
    const toolInstruct = await this.buildAgendaToolInstructions(tools);
    const messages = this.buildPrompt(item, conversationContext, eventContext, toolInstruct, tools);

    try {
      const agendaContext = buildAgendaHookContext(item, groupId, eventContext, this.preferredProtocol);
      const toolExecutor = (call: { name: string; arguments: string }) =>
        executeToolCall(call, agendaContext, this.toolManager, this.hookManager);
      const response = await this.llmService.generateWithTools(messages, tools, {
        maxToolRounds: Math.max(1, item.maxSteps ?? 15),
        toolExecutor,
        reasoningEffort: 'low',
        onProviderResolved: recordActiveTarget(agendaContext),
      });
      return { text: response.text?.trim() ?? '', servedBy: servedTargetOf(response), hookContext: agendaContext };
    } catch (err) {
      logger.error(`[AgentLoop] LLM call failed for item "${item.name}":`, err);
      return null;
    }
  }

  /**
   * Fetch the last messages of the item's chat (group, or `private:<userId>`) for context injection.
   * Returns empty string on failure (graceful degradation).
   */
  private async fetchRecentContext(contextId: string): Promise<string> {
    try {
      const privateUserId = contextId.startsWith('private:') ? contextId.slice('private:'.length) : null;
      const entries = privateUserId
        ? await this.conversationHistoryService.getRecentMessagesForSession(`user:${privateUserId}`, 'user', 15)
        : await this.conversationHistoryService.getRecentMessages(normalizeGroupId(contextId).groupIdNum, 15);
      if (!entries.length) return '';

      return entries
        .slice(-10) // cap at 10 for prompt size
        .map((e) => {
          const role = e.isBotReply ? 'Bot' : `User(${e.userId})`;
          return `${role}: ${e.content}`;
        })
        .join('\n');
    } catch {
      return '';
    }
  }

  /**
   * Get tool definitions for agenda tasks (reply + subagent scopes merged).
   * Agenda tasks are system-level and need access to specialized tools like wechat_*.
   */
  private getAgendaToolDefinitions(): ToolDefinition[] {
    const replySpecs = this.toolManager.getToolsByScope('reply');
    const subagentSpecs = this.toolManager.getToolsByScope('subagent');
    const seen = new Set<string>();
    const merged = [...replySpecs, ...subagentSpecs].filter((s) => {
      if (seen.has(s.name)) return false;
      seen.add(s.name);
      return true;
    });
    return this.toolManager.toToolDefinitions(merged);
  }

  /**
   * Build tool usage instructions for agenda tasks.
   */
  private async buildAgendaToolInstructions(tools: ToolDefinition[]): Promise<string> {
    if (tools.length === 0) {
      return this.promptManager.render('llm.tool.no_tools.local');
    }

    // Default LLM provider supports native function calling → skip toolList,
    // keep only the behaviour note (mirrors buildToolUsageInstructions).
    const defaultLlm = await this.llmService.getAvailableProvider(undefined);
    if ((defaultLlm as unknown as AIProvider | undefined)?.getCapabilities().includes('function_calling')) {
      return this.promptManager.render('llm.tool.note.local');
    }

    return this.promptManager.render('llm.tool.usage', { nativeSearchNote: '', toolList: formatToolCatalog(tools) });
  }

  /**
   * Build the ChatMessage[] prompt for the LLM.
   * System prompt from template agenda.agent_loop_system with toolInstruct.
   */
  private buildPrompt(
    item: AgendaItem,
    conversationContext: string,
    eventContext: AgendaEventContext | undefined,
    toolInstruct: string,
    tools: ToolDefinition[],
  ): ChatMessage[] {
    const systemPrompt = this.promptManager.render('agenda.agent_loop_system', {
      toolInstruct,
      endTurn: tools.some((tool) => tool.name === END_TURN_TOOL_NAME) ? 'true' : '',
    });
    const lines: string[] = [`当前时间: ${getCurrentDateTimeForPrompt()}`, `任务意图: ${item.intent}`];

    if (eventContext) {
      lines.push(`触发事件: ${eventContext.eventType}`);
      if (eventContext.userId) {
        lines.push(`相关用户: ${eventContext.userId}`);
      }
      if (eventContext.data && Object.keys(eventContext.data).length > 0) {
        lines.push(`事件数据: ${JSON.stringify(eventContext.data)}`);
      }
    }

    if (eventContext?.slot) {
      lines.push('', ...this.formatIntervalRound(item, eventContext.slot));
    }

    if (conversationContext) {
      lines.push('', '近期聊天记录:', conversationContext);
    }

    return [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: lines.join('\n') },
    ];
  }

  /** The interval item's place in its window and what its earlier runs of the window sent. */
  private formatIntervalRound(item: AgendaItem, slot: IntervalSlot): string[] {
    const clock = (d: Date | string) => formatTimeOnly(d).slice(0, 5);
    const minutes = Math.round((item.intervalMs ?? 0) / 60_000);
    const every = minutes % 60 === 0 ? `${minutes / 60} 小时` : `${minutes} 分钟`;
    const lines = [
      `本时段进度: 第 ${slot.index} 次，共 ${slot.total} 次（时段 ${clock(slot.windowStart)}–${clock(slot.windowEnd)}，每 ${every}一次）`,
    ];
    const previous = threadEntriesForSlot(item.runThread, slot);
    if (previous.length === 0) {
      lines.push('本时段此前的运行: 无（这是本时段第一次）');
      return lines;
    }
    lines.push('本时段此前的运行:');
    for (const entry of previous) {
      lines.push(`- ${clock(entry.at)} 第 ${entry.round} 次: ${entry.text ?? '（未发送消息）'}`);
    }
    return lines;
  }
}
