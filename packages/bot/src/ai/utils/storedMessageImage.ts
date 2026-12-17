// Resolves an <image_segment id="messageId:imageIndex"> reference back to the picture it names

import type { VisionImage } from '@qqbot/llm';
import type { MessageAPI } from '@/api/methods/MessageAPI';
import type { DatabaseManager } from '@/database/DatabaseManager';
import type { Message } from '@/database/models/types';
import type { NormalizedMessageEvent } from '@/events/types';
import { collectViewableImageSegments } from '@/message/imageSegments';
import type { MessageSegment } from '@/message/types';
import { extractImagesFromSegmentsAsync } from './imageUtils';

/** A reference that leads to no picture. `reply` is worded for the model, `message` for the log. */
export class ImageReferenceError extends Error {
  constructor(
    public readonly reply: string,
    message: string,
  ) {
    super(message);
    this.name = 'ImageReferenceError';
  }
}

export interface StoredMessageImage {
  messageId: string;
  imageIndex: number;
  image: VisionImage;
}

/**
 * Look up the picture an `image_id` names in the stored messages.
 * `message` is the one being answered; resource ids can only be turned into URLs in its context.
 */
export async function resolveStoredMessageImage(
  imageId: string,
  deps: { databaseManager: DatabaseManager; messageAPI: MessageAPI },
  message: NormalizedMessageEvent | undefined,
): Promise<StoredMessageImage> {
  const colonIndex = imageId.lastIndexOf(':');
  if (colonIndex === -1) {
    throw new ImageReferenceError(
      `无效的图片标识符格式: ${imageId}。应为 "messageId:imageIndex"`,
      `Invalid image_id format: ${imageId}`,
    );
  }

  const messageId = imageId.substring(0, colonIndex);
  const imageIndex = parseInt(imageId.substring(colonIndex + 1), 10);
  if (Number.isNaN(imageIndex) || imageIndex < 0) {
    throw new ImageReferenceError(
      `无效的图片索引: ${imageId.substring(colonIndex + 1)}`,
      `Invalid image index in image_id: ${imageId}`,
    );
  }

  const adapter = deps.databaseManager.getAdapter();
  if (!adapter?.isConnected()) {
    throw new ImageReferenceError('数据库未连接', 'Database not connected');
  }

  const stored: Message | null = await adapter.getModel('messages').findById(messageId);
  if (!stored) {
    throw new ImageReferenceError(`未找到消息: ${messageId}`, `Message not found: ${messageId}`);
  }

  // The index comes from an <image_segment> tag, so this list must be the one that produced it.
  const imageSegments = collectViewableImageSegments(parseSegments(stored.rawContent));
  if (imageSegments.length === 0) {
    throw new ImageReferenceError('该消息中没有图片', 'No image segments in message');
  }
  if (imageIndex >= imageSegments.length) {
    throw new ImageReferenceError(
      `图片索引 ${imageIndex} 超出范围，该消息共有 ${imageSegments.length} 张图片`,
      `Image index ${imageIndex} out of range (${imageSegments.length} images)`,
    );
  }

  const getResourceUrl = message
    ? (resourceId: string) => deps.messageAPI.getResourceTempUrl(resourceId, message)
    : undefined;
  const [image] = await extractImagesFromSegmentsAsync([imageSegments[imageIndex]], getResourceUrl);
  if (!image) {
    throw new ImageReferenceError(
      '无法提取图片数据（URL 和 resource_id 均不可用）',
      'Failed to extract image from segment',
    );
  }
  return { messageId, imageIndex, image };
}

/** The SQLite adapter parses JSON fields itself, so rawContent may already be an array. */
function parseSegments(rawContent: unknown): MessageSegment[] {
  if (!rawContent) {
    throw new ImageReferenceError('该消息没有保存原始内容（无图片数据）', 'Message has no rawContent');
  }
  let parsed = rawContent;
  if (typeof rawContent === 'string') {
    try {
      parsed = JSON.parse(rawContent);
    } catch {
      throw new ImageReferenceError('消息原始内容解析失败', 'Failed to parse rawContent');
    }
  }
  if (!Array.isArray(parsed)) {
    throw new ImageReferenceError('消息原始内容格式无效', 'rawContent is not an array');
  }
  return parsed as MessageSegment[];
}
