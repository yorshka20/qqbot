// ScheduleFileService - reads a human-editable markdown schedule file and syncs items to AgendaService DB.
//
// File format (data/agenda/schedule.md):
//
//   # Bot Schedule
//
//   ## 每日热搜播报
//   - 触发: `cron 0 8 * * *`
//   - 群: `123456789`
//   - 冷却: `23h`
//
//   搜索今日微博热搜前10，整理成简洁的列表发送到群里，语气轻松活泼。
//
//   ---
//
//   ## 白天喝水提醒
//   - 触发: `interval 2h 09:00-23:00`
//   - 用户: `10000001`
//
//   提醒我按时喝水，今天目标 2 升。
//
//   ---
//
//   ## 新人欢迎
//   - 触发: `onEvent group_member_join`
//   - 群: `123456789`
//   - 冷却: `1min`
//
//   热情欢迎新成员加入群聊，介绍群的主要话题和bot的功能。
//
// Rules:
//   - Each `## Heading` → one AgendaItem (name = heading text)
//   - Metadata = list items `- key: \`value\`` or `- key: value`
//   - Intent = paragraph text after metadata block (non-list, non-empty)
//   - File-sourced items (metadata.source === 'file') are tombstone (disabled) when removed from file
//   - Manual DB items (no source tag) are never touched by sync
//   - `enabled` is owned by the file: every sync rewrites the DB flag from `- 启用:`
//   - `---` separators are cosmetic, ignored by parser

import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { logger } from '@qqbot/shared';
import type { PromptManager } from '@/ai';
import type { AgendaService } from './AgendaService';
import { formatAgendaTrigger } from './formatTrigger';
import { parseIntervalTrigger } from './intervalSchedule';
import type { AgendaItem, AgendaTriggerType, CreateAgendaItemData } from './types';

/** Parsed item from one markdown section */
interface ParsedScheduleItem {
  name: string;
  /** onMessage is excluded: the file syntax has no watch-condition representation */
  triggerType: Exclude<AgendaTriggerType, 'onMessage'>;
  cronExpr?: string;
  triggerAt?: string;
  intervalMs?: number;
  activeHours?: string;
  eventType?: string;
  eventFilter?: string;
  groupId?: string;
  userId?: string;
  intent: string;
  cooldownMs: number;
  maxSteps: number;
  enabled: boolean;
  actionType?: 'intent' | 'subagent' | 'action';
  actionTarget?: string;
  actionParams?: string;
}

/** Data for appending a new section to schedule.md (e.g. from /schedule command) */
export interface AppendItemData {
  name: string;
  /** onMessage is excluded: LLM-registered watches are ephemeral and never synced to schedule.md */
  triggerType: Exclude<AgendaTriggerType, 'onMessage'>;
  cronExpr?: string;
  triggerAt?: string;
  intervalMs?: number;
  activeHours?: string;
  eventType?: string;
  groupId?: string;
  /** Written as `- 用户:` so a private-chat task keeps its target when the file is re-synced */
  userId?: string;
  cooldownMs?: number;
  intent: string;
  actionType?: 'intent' | 'subagent' | 'action';
  actionTarget?: string;
  actionParams?: string;
}

/** JSON metadata tag that marks a DB item as originating from the schedule file */
const FILE_SOURCE_META = { source: 'file' } as const;

/** Metadata line inside a `## ` section: `- key: value` or `- key: \`value\`` */
const META_LINE_RE = /^-\s+([^:：]+)[：:]\s+`?([^`\n]+)`?\s*$/;

/** Parsed section metadata keys (camelCase only). Raw file keys are normalized to these. */
interface ScheduleSectionMeta {
  trigger?: string;
  groupId?: string;
  userId?: string;
  cooldown?: string;
  steps?: string;
  enabled?: string;
  eventFilter?: string;
  action?: string;
  params?: string;
}

export class ScheduleFileService {
  constructor(
    private scheduleFilePath: string,
    private agendaService: AgendaService,
    private promptManager: PromptManager,
  ) {}

  /**
   * Read schedule.md, parse items, upsert them into the AgendaService DB,
   * and tombstone (disable) any file-sourced DB items no longer present in the file.
   * Called on startup and can be called to hot-reload.
   */
  async syncFromFile(): Promise<void> {
    const content = await this.readFile();
    if (!content) return;

    const parsed = this.parseSchedule(content);
    if (!parsed.length) {
      logger.debug('[ScheduleFileService] No items found in schedule file');
      return;
    }

    let created = 0;
    let updated = 0;
    const fileNames = new Set(parsed.map((p) => p.name));

    for (const p of parsed) {
      const existing = await this.findByName(p.name);
      if (existing) {
        // Update trigger/intent/cooldown fields but preserve runtime state (lastRunAt, etc.)
        // Always (re-)tag as file-sourced so tombstone logic can track it.
        await this.agendaService.updateItem(existing.id, {
          triggerType: p.triggerType,
          cronExpr: p.cronExpr,
          triggerAt: p.triggerAt,
          intervalMs: p.intervalMs,
          activeHours: p.activeHours,
          eventType: p.eventType,
          eventFilter: p.eventFilter,
          groupId: p.groupId ?? existing.groupId,
          userId: p.userId ?? existing.userId,
          intent: p.intent,
          cooldownMs: p.cooldownMs,
          maxSteps: p.maxSteps,
          enabled: p.enabled,
          metadata: FILE_SOURCE_META,
          actionType: p.actionType,
          actionTarget: p.actionTarget,
          actionParams: p.actionParams,
        });
        updated++;
      } else {
        await this.agendaService.createItem({
          ...(p as CreateAgendaItemData),
          metadata: FILE_SOURCE_META,
        });
        created++;
      }
    }

    // Tombstone: disable file-sourced DB items that are no longer in the file
    const allItems = await this.agendaService.listItems();
    let tombstoned = 0;
    for (const item of allItems) {
      if (item.metadata?.source !== 'file') continue;
      if (!fileNames.has(item.name) && item.enabled) {
        await this.agendaService.setEnabled(item.id, false);
        tombstoned++;
        logger.info(`[ScheduleFileService] Tombstoned removed item "${item.name}" (disabled)`);
      }
    }

    logger.info(
      `[ScheduleFileService] Sync done: ${created} created, ${updated} updated, ${tombstoned} tombstoned from ${this.scheduleFilePath}`,
    );
  }

  /**
   * Write a default template file if none exists. Called on first startup.
   */
  async ensureFileExists(): Promise<void> {
    try {
      await readFile(this.scheduleFilePath, 'utf-8');
      // File exists, nothing to do
    } catch {
      // File not found — write the template from prompts/agenda/schedule_default.txt
      await mkdir(dirname(this.scheduleFilePath), { recursive: true });
      const templateContent = this.promptManager.render('agenda.schedule_default');
      await writeFile(this.scheduleFilePath, `${templateContent}\n`, 'utf-8');
      logger.info(`[ScheduleFileService] Created default schedule file at ${this.scheduleFilePath}`);
    }
  }

  /**
   * Append a new ## section to schedule.md.
   * Used by /schedule command to persist a newly created task to the file.
   */
  async appendItem(data: AppendItemData): Promise<void> {
    const triggerStr = formatAgendaTrigger(data);
    const cooldownStr = data.cooldownMs != null ? String(data.cooldownMs) : '60000';

    const lines: string[] = ['', '---', '', `## ${data.name}`, `- 触发: \`${triggerStr}\``];

    if (data.groupId) {
      lines.push(`- 群: \`${data.groupId}\``);
    } else if (data.userId) {
      lines.push(`- 用户: \`${data.userId}\``);
    }

    lines.push(`- 冷却: \`${cooldownStr}\``);

    if (data.actionType && data.actionTarget) {
      lines.push(`- 执行: \`${data.actionType} ${data.actionTarget}\``);
    }
    if (data.actionParams) {
      lines.push(`- 参数: \`${data.actionParams}\``);
    }

    lines.push('');
    lines.push(data.intent);
    lines.push('');

    await mkdir(dirname(this.scheduleFilePath), { recursive: true });
    await appendFile(this.scheduleFilePath, lines.join('\n'), 'utf-8');
    logger.info(`[ScheduleFileService] Appended item "${data.name}" to ${this.scheduleFilePath}`);
  }

  /**
   * Remove a named section from schedule.md.
   * Used when deleting a file-sourced agenda item via command.
   */
  async removeItemByName(name: string): Promise<boolean> {
    const content = await this.readFile();
    if (!content) return false;

    // Split into sections by `## ` headings, rebuild without the matching one
    const lines = content.split('\n');
    const result: string[] = [];
    let skipping = false;
    let found = false;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.startsWith('## ')) {
        const sectionName = line.replace(/^##\s+/, '').trim();
        if (sectionName === name) {
          skipping = true;
          found = true;
          // Also skip preceding `---` separator if present
          while (result.length > 0 && result[result.length - 1].trim() === '---') {
            result.pop();
          }
          // Remove trailing blank lines before separator
          while (result.length > 0 && result[result.length - 1].trim() === '') {
            result.pop();
          }
          continue;
        }
        skipping = false;
      }

      if (!skipping) {
        result.push(line);
      }
    }

    if (found) {
      await writeFile(this.scheduleFilePath, result.join('\n'), 'utf-8');
      logger.info(`[ScheduleFileService] Removed item "${name}" from ${this.scheduleFilePath}`);
    }
    return found;
  }

  /**
   * Set the `启用` metadata line of a named section, inserting it when absent.
   *
   * syncFromFile() rewrites every file-sourced item's `enabled` from this file on each
   * startup, so schedule.md — not the DB — is the authoritative store for that flag: a
   * DB-only toggle would be reverted on the next restart.
   */
  async setItemEnabledByName(name: string, enabled: boolean): Promise<boolean> {
    const content = await this.readFile();
    if (!content) return false;

    const lines = content.split('\n');
    const heading = lines.findIndex((l) => l.startsWith('## ') && l.replace(/^##\s+/, '').trim() === name);
    if (heading === -1) return false;

    const enabledLine = `- 启用: \`${enabled}\``;
    let lastMeta = heading;
    let replaced = false;

    for (let i = heading + 1; i < lines.length && !replaced; i++) {
      const line = lines[i];
      const meta = line.match(META_LINE_RE);
      if (!meta) {
        // Blank lines may sit inside the metadata block; any other text ends it
        if (line.trim()) break;
        continue;
      }
      if (this.normalizeMetaKey(meta[1].trim()) === 'enabled') {
        lines[i] = enabledLine;
        replaced = true;
      } else {
        lastMeta = i;
      }
    }

    if (!replaced) {
      lines.splice(lastMeta + 1, 0, enabledLine);
    }

    await writeFile(this.scheduleFilePath, lines.join('\n'), 'utf-8');
    logger.info(`[ScheduleFileService] Set "${name}" enabled=${enabled} in ${this.scheduleFilePath}`);
    return true;
  }

  // ─── Parsing ─────────────────────────────────────────────────────────────────

  parseSchedule(content: string): ParsedScheduleItem[] {
    const items: ParsedScheduleItem[] = [];

    // Split into sections by `## ` headings (keep heading text)
    const sections = content.split(/\n(?=## )/);

    for (const section of sections) {
      const trimmed = section.trim();
      if (!trimmed.startsWith('## ')) continue;

      const parsed = this.parseSection(trimmed);
      if (parsed) items.push(parsed);
    }

    return items;
  }

  private parseSection(section: string): ParsedScheduleItem | null {
    const lines = section.split('\n');
    const name = lines[0].replace(/^##\s+/, '').trim();
    if (!name) return null;

    const meta: ScheduleSectionMeta = {};
    const intentLines: string[] = [];
    let inMetaBlock = true; // metadata comes first (list items)

    for (let i = 1; i < lines.length; i++) {
      const line = lines[i];

      // Skip HTML comments and horizontal rules
      if (line.trim().startsWith('<!--') || line.trim() === '---') {
        inMetaBlock = false;
        continue;
      }

      // Metadata: `- key: value` or `- key: \`value\`` (keys normalized to camelCase)
      const metaMatch = line.match(META_LINE_RE);
      if (metaMatch && inMetaBlock) {
        const rawKey = metaMatch[1].trim();
        const value = metaMatch[2].trim();
        const key = this.normalizeMetaKey(rawKey);
        if (key) meta[key] = value;
        continue;
      }

      // Once we hit a non-list, non-empty line, metadata block is done
      if (inMetaBlock && line.trim() && !line.trim().startsWith('-')) {
        inMetaBlock = false;
      }

      // Collect intent lines (non-metadata, non-empty meaningful content)
      const trimLine = line.trim();
      if (
        trimLine &&
        !trimLine.startsWith('#') &&
        !trimLine.startsWith('<!--') &&
        !trimLine.startsWith('-->') &&
        trimLine !== '---'
      ) {
        intentLines.push(trimLine);
      }
    }

    const intent = intentLines.join(' ').trim();

    const triggerRaw = meta.trigger ?? '';
    const trigger = this.parseTrigger(triggerRaw, name);
    if (!trigger) return null;

    // For subagent/action actions, intent is optional (task.txt or handler provides the behavior)
    const hasAction = meta.action?.trim().startsWith('subagent ') || meta.action?.trim().startsWith('action ');
    if (!intent && !hasAction) {
      logger.warn(`[ScheduleFileService] Section "## ${name}": no intent text found, skipping`);
      return null;
    }

    const groupId = meta.groupId;
    const userId = meta.userId;
    const cooldownRaw = meta.cooldown ?? '60000';
    const cooldownMs = this.parseDuration(cooldownRaw);
    const stepsRaw = meta.steps ?? '15';
    const maxSteps = Math.max(1, Number.parseInt(stepsRaw, 10) || 15);
    const enabledRaw = meta.enabled ?? 'true';
    const enabled = enabledRaw.toLowerCase() !== 'false' && enabledRaw !== '0';
    const eventFilter = meta.eventFilter;

    // Parse action field: `subagent <presetKey>` → actionType + actionTarget
    const actionParsed = this.parseAction(meta.action, name);
    const actionParams = meta.params;

    return {
      name,
      ...trigger,
      groupId,
      userId,
      intent,
      cooldownMs,
      maxSteps,
      enabled,
      eventFilter,
      ...actionParsed,
      actionParams,
    };
  }

  /**
   * Parse trigger string: `cron 0 8 * * *` | `interval 2h 09:00-23:00` | `onEvent group_member_join` |
   * `once 2026-06-01T08:00:00`.
   * Public so external callers (e.g. ScheduleCommandHandler) can validate trigger strings.
   */
  parseTrigger(
    raw: string,
    name: string,
  ): Pick<
    ParsedScheduleItem,
    'triggerType' | 'cronExpr' | 'triggerAt' | 'intervalMs' | 'activeHours' | 'eventType'
  > | null {
    const s = raw.trim();

    if (s.startsWith('interval ')) {
      const spec = parseIntervalTrigger(s.slice('interval '.length));
      if (!spec) {
        logger.warn(
          `[ScheduleFileService] Section "## ${name}": cannot parse interval trigger "${raw}" (expected e.g. "interval 90m 09:00-23:00", interval >= 1m)`,
        );
        return null;
      }
      return { triggerType: 'interval', ...spec };
    }

    if (s.startsWith('cron ')) {
      const cronExpr = s.slice(5).trim();
      return { triggerType: 'cron', cronExpr };
    }

    if (s.startsWith('onEvent ') || s.startsWith('onevent ')) {
      const eventType = s.replace(/^onevent\s+/i, '').trim();
      return { triggerType: 'onEvent', eventType };
    }

    if (s.startsWith('once ')) {
      const triggerAt = s.replace(/^once\s+/i, '').trim();
      return { triggerType: 'once', triggerAt };
    }

    logger.warn(`[ScheduleFileService] Section "## ${name}": cannot parse trigger "${raw}", skipping`);
    return null;
  }

  /**
   * Parse action string: `subagent <presetKey>`
   * Returns actionType + actionTarget, or empty object if no action specified.
   */
  parseAction(raw: string | undefined, name: string): Pick<ParsedScheduleItem, 'actionType' | 'actionTarget'> {
    if (!raw) return {};
    const s = raw.trim();

    if (s.startsWith('subagent ')) {
      const actionTarget = s.slice(9).trim();
      if (!actionTarget) {
        logger.warn(`[ScheduleFileService] Section "## ${name}": subagent action has no preset key`);
        return {};
      }
      return { actionType: 'subagent', actionTarget };
    }

    if (s.startsWith('action ')) {
      const actionTarget = s.slice(7).trim();
      if (!actionTarget) {
        logger.warn(`[ScheduleFileService] Section "## ${name}": action has no handler name`);
        return {};
      }
      return { actionType: 'action', actionTarget };
    }

    logger.warn(`[ScheduleFileService] Section "## ${name}": unknown action type "${s}"`);
    return {};
  }

  /**
   * Parse duration: `30s`, `5min`, `2h`, `1d`, or raw ms number string.
   * Public so external callers (e.g. ScheduleCommandHandler) can reuse the parser.
   */
  parseDuration(raw: string): number {
    const s = raw.trim().toLowerCase();

    const units: Record<string, number> = {
      ms: 1,
      s: 1_000,
      sec: 1_000,
      min: 60_000,
      h: 3_600_000,
      hr: 3_600_000,
      d: 86_400_000,
      day: 86_400_000,
    };

    for (const [suffix, multiplier] of Object.entries(units)) {
      if (s.endsWith(suffix)) {
        const num = Number.parseFloat(s.slice(0, -suffix.length));
        if (!Number.isNaN(num)) return Math.round(num * multiplier);
      }
    }

    const ms = Number.parseInt(s, 10);
    return Number.isNaN(ms) ? 60_000 : ms;
  }

  // ─── Private Helpers ──────────────────────────────────────────────────────────

  /** Normalize metadata key to camelCase (keyof ScheduleSectionMeta). Returns the key to set on meta. */
  private normalizeMetaKey(rawKey: string): keyof ScheduleSectionMeta | null {
    const lower = rawKey.toLowerCase();
    const map: Record<string, keyof ScheduleSectionMeta> = {
      触发: 'trigger',
      trigger: 'trigger',
      群: 'groupId',
      group: 'groupId',
      用户: 'userId',
      user: 'userId',
      冷却: 'cooldown',
      cooldown: 'cooldown',
      步数: 'steps',
      steps: 'steps',
      启用: 'enabled',
      enabled: 'enabled',
      事件过滤: 'eventFilter',
      eventFilter: 'eventFilter',
      执行: 'action',
      action: 'action',
      参数: 'params',
      params: 'params',
    };
    return map[rawKey] ?? map[lower] ?? null;
  }

  private async readFile(): Promise<string | null> {
    try {
      return await readFile(this.scheduleFilePath, 'utf-8');
    } catch {
      logger.debug(`[ScheduleFileService] Schedule file not found at ${this.scheduleFilePath}`);
      return null;
    }
  }

  private async findByName(name: string): Promise<AgendaItem | null> {
    const items = await this.agendaService.listItems();
    return items.find((i) => i.name === name) ?? null;
  }
}
