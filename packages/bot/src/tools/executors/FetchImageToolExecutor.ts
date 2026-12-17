// Fetch image tool executor - retrieves historical images by message ID for AI vision analysis

import type { ContentPart } from '@qqbot/llm';
import { logger } from '@qqbot/shared';
import { inject, injectable } from 'tsyringe';
import { normalizeVisionImages } from '@/ai/utils/imageUtils';
import { ImageReferenceError, resolveStoredMessageImage } from '@/ai/utils/storedMessageImage';
import { MessageAPI } from '@/api/methods/MessageAPI';
import { DatabaseManager } from '@/database/DatabaseManager';
import { Tool } from '../decorators';
import type { ToolCall, ToolExecutionContext, ToolResult } from '../types';
import { BaseToolExecutor } from './BaseToolExecutor';

/**
 * Fetch image tool executor.
 * Retrieves an image from conversation history by its identifier (messageId:imageIndex)
 * and returns it as base64 ContentPart for AI vision analysis.
 */
@Tool({
  name: 'fetch_image',
  description:
    '获取历史消息中的图片或表情内容，返回给你进行视觉分析。使用消息中 <image_segment> 标签的 id 属性来指定要获取的图片。',
  executor: 'fetch_image',
  // Each image download is given 30s and one call may carry several.
  timeoutMs: 90_000,
  visibility: { reply: { sources: ['qq-private', 'qq-group', 'discord'] } },
  parameters: {
    image_id: {
      type: 'string',
      required: true,
      description:
        '图片标识符，格式为 "messageId:imageIndex"，来自历史消息中 <image_segment id="..." /> 标签的 id 属性',
    },
  },
  examples: ['帮我看看这张图片是什么', '分析一下刚才发的那张图', '识别历史消息中的图片内容'],
  triggerKeywords: ['看图', '图片识别', '分析图片', '图片内容', '看看图片'],
  whenToUse:
    '当你需要查看历史消息中某张图片或表情的具体内容时调用。前提：消息中有 <image_segment id="..." /> 标签（自定义表情、商城表情同样是这种标签）。注意：当前消息附带的图片已经自动展示给你，无需调用此工具；此工具仅用于获取历史消息中你尚未看到的图片。',
})
@injectable()
export class FetchImageToolExecutor extends BaseToolExecutor {
  name = 'fetch_image';

  constructor(
    @inject(DatabaseManager) private databaseManager: DatabaseManager,
    @inject(MessageAPI) private messageAPI: MessageAPI,
  ) {
    super();
  }

  async execute(call: ToolCall, context: ToolExecutionContext): Promise<ToolResult> {
    const imageId = call.parameters?.image_id as string | undefined;
    if (!imageId) {
      return this.error('请提供图片标识符 (image_id)', 'Missing required parameter: image_id');
    }

    try {
      const { messageId, imageIndex, image } = await resolveStoredMessageImage(
        imageId,
        { databaseManager: this.databaseManager, messageAPI: this.messageAPI },
        context.hookContext?.message,
      );

      // Normalize to base64
      const normalized = await normalizeVisionImages([image], {
        timeout: 30000,
        maxSize: 10 * 1024 * 1024,
      });

      const base64 = normalized[0]?.base64;
      if (normalized.length === 0 || !base64) {
        return this.error('图片下载或转换失败', 'Failed to normalize image to base64');
      }

      const mime = normalized[0].mimeType || 'image/jpeg';
      const dataUrl = `data:${mime};base64,${base64}`;

      logger.info(
        `[FetchImageToolExecutor] Successfully fetched image | messageId=${messageId} index=${imageIndex} size=${base64.length} bytes`,
      );

      // Build ContentPart[] for vision injection
      const contentParts: ContentPart[] = [{ type: 'image_url', image_url: { url: dataUrl } }];

      return {
        success: true,
        reply: `已获取消息 ${messageId} 的第 ${imageIndex + 1} 张图片`,
        data: {
          messageId,
          imageIndex,
          mimeType: mime,
          sizeBytes: base64.length,
        },
        contentParts,
      };
    } catch (err) {
      if (err instanceof ImageReferenceError) {
        return this.error(err.reply, err.message);
      }
      const errMsg = err instanceof Error ? err.message : String(err);
      logger.error(`[FetchImageToolExecutor] Failed to fetch image: ${errMsg}`);
      return this.error(`图片获取失败: ${errMsg}`, `Image fetch failed: ${errMsg}`);
    }
  }
}
