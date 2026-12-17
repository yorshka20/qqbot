// Search image source tool executor - reverse image search for a picture in the chat or at a URL

import type { VisionImage } from '@qqbot/llm';
import { type ImageSearchMatch, isInternalUrl } from '@qqbot/retrieval';
import { RetrievalService } from '@qqbot/retrieval/service';
import { logger } from '@qqbot/shared';
import { inject, injectable } from 'tsyringe';
import { extractImagesFromMessageAndReply, normalizeVisionImages } from '@/ai/utils/imageUtils';
import { ImageReferenceError, resolveStoredMessageImage } from '@/ai/utils/storedMessageImage';
import { MessageAPI } from '@/api/methods/MessageAPI';
import { DatabaseManager } from '@/database/DatabaseManager';
import { Tool } from '../decorators';
import type { ToolCall, ToolExecutionContext, ToolResult } from '../types';
import { BaseToolExecutor } from './BaseToolExecutor';

@Tool({
  name: 'search_image_source',
  description:
    '以图搜图（识图）：查找一张图片的出处，返回相似度、标题、作者、出处链接等。擅长动漫插画、漫画、番剧截图，不适合照片或真人。每次调用消耗有限的搜索额度。',
  executor: 'search_image_source',
  // 30s to download the picture, 30s for the search, and room for a fallback provider.
  timeoutMs: 100_000,
  visibility: { reply: { sources: ['qq-private', 'qq-group', 'discord'] } },
  parameters: {
    image_id: {
      type: 'string',
      required: false,
      description:
        '历史消息中的图片：<image_segment id="..." /> 标签的 id 属性，格式为 "messageId:imageIndex"。与 image_url 二选一',
    },
    image_url: {
      type: 'string',
      required: false,
      description:
        '图片的公网直链（http/https）。与 image_id 二选一；两者都省略时，搜索当前消息（或它引用的消息）里的第一张图片',
    },
  },
  examples: ['这张图出处是哪里', '识图', '这是哪个画师画的', '这张截图是什么番'],
  triggerKeywords: ['识图', '搜图', '以图搜图', '出处', '画师', '什么番', 'saucenao'],
  whenToUse:
    '当用户想知道某张图片的出处、作者、原图链接，或截图来自哪部作品时调用。图片就在当前消息或被引用的消息里时，不用传任何参数。只是想看懂图片内容时不要用：当前消息的图片你已经能看到，历史图片用 fetch_image。',
})
@injectable()
export class SearchImageSourceToolExecutor extends BaseToolExecutor {
  name = 'search_image_source';

  constructor(
    @inject(RetrievalService) private retrievalService: RetrievalService,
    @inject(DatabaseManager) private databaseManager: DatabaseManager,
    @inject(MessageAPI) private messageAPI: MessageAPI,
  ) {
    super();
  }

  async execute(call: ToolCall, context: ToolExecutionContext): Promise<ToolResult> {
    const imageSearch = this.retrievalService.getImageSearchService();
    if (!imageSearch.isEnabled()) {
      const reason = imageSearch.getUnavailableReason();
      return this.error(`识图功能未配置，需要管理员处理：${reason}`, reason);
    }

    let image: { data: Uint8Array<ArrayBuffer>; mimeType: string };
    try {
      image = await this.loadImage(await this.locateImage(call, context));
    } catch (err) {
      if (err instanceof ImageReferenceError) {
        return this.error(err.reply, err.message);
      }
      const message = err instanceof Error ? err.message : String(err);
      logger.error(`[SearchImageSourceToolExecutor] Failed to load image: ${message}`);
      return this.error(`图片获取失败，没有执行识图：${message}`, message);
    }

    try {
      const matches = await imageSearch.search(image);
      logger.info(`[SearchImageSourceToolExecutor] ${matches.length} match(es), best=${matches[0]?.similarity ?? '-'}`);
      return this.success(this.formatMatches(matches), { matches });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error(`[SearchImageSourceToolExecutor] Image search failed: ${message}`);
      // As in `search`: a broken backend must not read as "this picture has no source".
      return this.error(`识图后端故障，本次没有查成：${message}。这不等于「没有找到出处」，不要据此下结论。`, message);
    }
  }

  private async locateImage(call: ToolCall, context: ToolExecutionContext): Promise<VisionImage> {
    const imageId = this.readString(call.parameters?.image_id);
    const imageUrl = this.readString(call.parameters?.image_url);
    const message = context.hookContext?.message;

    if (imageId && imageUrl) {
      throw new ImageReferenceError('image_id 和 image_url 只能传一个', 'Both image_id and image_url were given');
    }
    if (imageId) {
      const deps = { databaseManager: this.databaseManager, messageAPI: this.messageAPI };
      return (await resolveStoredMessageImage(imageId, deps, message)).image;
    }
    if (imageUrl) {
      // The model writes this value and the bytes go to a third party, so it may name neither a
      // local file nor a host on the private network.
      if (!/^https?:\/\//i.test(imageUrl) || !URL.canParse(imageUrl) || isInternalUrl(imageUrl)) {
        throw new ImageReferenceError(
          'image_url 必须是公网可访问的 http/https 图片链接',
          `image_url is not a public http(s) URL: ${imageUrl}`,
        );
      }
      return { url: imageUrl };
    }

    const [image] = message
      ? await extractImagesFromMessageAndReply(message, this.messageAPI, this.databaseManager)
      : [];
    if (!image) {
      throw new ImageReferenceError(
        '当前消息和它引用的消息里都没有图片，请传 image_id 或 image_url',
        'No image_id or image_url given, and the current message has no image',
      );
    }
    return image;
  }

  private async loadImage(source: VisionImage): Promise<{ data: Uint8Array<ArrayBuffer>; mimeType: string }> {
    const [{ base64, mimeType }] = await normalizeVisionImages([source]);
    if (!base64 || !mimeType) {
      throw new ImageReferenceError('下载到的图片是空的', 'Image has no data');
    }
    return { data: new Uint8Array(Buffer.from(base64, 'base64')), mimeType };
  }

  private readString(raw: unknown): string {
    return typeof raw === 'string' ? raw.trim() : '';
  }

  private formatMatches(matches: ImageSearchMatch[]): string {
    if (matches.length === 0) {
      return '识图已执行，但没有找到匹配的出处。';
    }

    const list = matches.map((match, index) => this.formatMatch(match, index)).join('\n\n');
    return matches.some((match) => match.confident)
      ? `识图结果（按相似度排序）：\n\n${list}`
      : `没有找到可靠的出处。以下结果的相似度都低于服务端阈值，很可能不是同一张图，不要当作出处告诉用户：\n\n${list}`;
  }

  private formatMatch(match: ImageSearchMatch, index: number): string {
    const rows: [string, string | undefined][] = [
      [
        '相似度',
        match.similarity === undefined ? undefined : `${match.similarity}%${match.confident ? '' : '（低，不可靠）'}`,
      ],
      ['作者', match.author],
      ['来源', match.source],
      ['角色', match.characters],
      ['集/话', match.part],
      ['时间点', match.timestamp],
      ['图库', match.library],
      ['链接', match.urls.join(' ') || undefined],
    ];
    const lines = rows.filter(([, value]) => value).map(([label, value]) => `   ${label}: ${value}`);
    return [`${index + 1}. **${match.title ?? match.source ?? '（无标题）'}**`, ...lines].join('\n');
  }
}
