import type { Env, NewItem, WriteRequest } from "../types";
import type { BookmarkStore } from "../store";

interface TelegramFile {
  file_id: string;
  file_unique_id: string;
  file_size?: number;
}

interface TelegramMessage {
  message_id: number;
  chat: { id: number };
  text?: string;
  caption?: string;
  photo?: (TelegramFile & { width: number; height: number })[];
  document?: TelegramFile & { file_name?: string; mime_type?: string };
  video?: TelegramFile & { file_name?: string; mime_type?: string };
  audio?: TelegramFile & { file_name?: string; mime_type?: string };
  voice?: TelegramFile & { mime_type?: string };
  reply_to_message?: TelegramMessage;
  entities?: { type: string; offset: number; length: number; url?: string }[];
}

interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  edited_message?: TelegramMessage;
}

function extractUrls(message: TelegramMessage): string[] {
  const urls: string[] = [];
  if (message.entities) {
    for (const entity of message.entities) {
      if (entity.type === "url" && message.text) {
        urls.push(message.text.substring(entity.offset, entity.offset + entity.length));
      } else if (entity.type === "text_link" && entity.url) {
        urls.push(entity.url);
      }
    }
  }
  return urls;
}

async function downloadAndUploadToR2(
  fileId: string,
  botToken: string,
  bucket: R2Bucket,
  mimeTypeHint?: string
): Promise<{ id: string; mime_type: string; filename?: string; size: number }> {
  const fileInfo = await fetch(
    `https://api.telegram.org/bot${botToken}/getFile?file_id=${fileId}`
  );
  const fileData = (await fileInfo.json()) as {
    ok: boolean;
    result: { file_path: string; file_size?: number };
  };
  if (!fileData.ok) throw new Error("Failed to get file info from Telegram");

  const fileResp = await fetch(
    `https://api.telegram.org/file/bot${botToken}/${fileData.result.file_path}`
  );
  const data = await fileResp.arrayBuffer();
  const mime_type = mimeTypeHint ?? fileResp.headers.get("content-type") ?? "application/octet-stream";
  const filename = fileData.result.file_path.split("/").pop();

  const id = crypto.randomUUID();
  await bucket.put(id, data, {
    httpMetadata: { contentType: mime_type },
    customMetadata: { ...(filename ? { filename } : {}) },
  });

  return { id, mime_type, filename, size: data.byteLength };
}

export async function handleTelegramWebhook(
  update: TelegramUpdate,
  store: DurableObjectStub<BookmarkStore>,
  env: Env
): Promise<Response> {
  const message = update.message ?? update.edited_message;
  if (!message) return new Response("ok");
  const isEdit = !!update.edited_message;

  // Auth: check chat ID whitelist
  const allowedIds = env.ALLOWED_CHAT_IDS.split(",").map((id) => parseInt(id.trim(), 10));
  if (!allowedIds.includes(message.chat.id)) {
    return new Response("unauthorized", { status: 403 });
  }

  // Determine section: if replying to a message, attach to the same section
  let sectionId: string | undefined;
  if (message.reply_to_message) {
    const existingSection = await store.findSectionByTelegramMessage(
      message.reply_to_message.message_id,
      message.chat.id
    );
    if (existingSection) {
      sectionId = existingSection;
    }
  }

  const items: NewItem[] = [];

  const bucket = env.ASSETS_BUCKET;

  // Handle photos (pick largest)
  if (message.photo && message.photo.length > 0) {
    const largest = message.photo[message.photo.length - 1];
    const asset = await downloadAndUploadToR2(largest.file_id, env.TELEGRAM_BOT_TOKEN, bucket);
    items.push({
      type: "image",
      caption: message.caption ?? undefined,
      asset,
      metadata: { telegram_file_id: largest.file_id, width: largest.width, height: largest.height },
    });
  }

  // Handle document
  if (message.document) {
    const asset = await downloadAndUploadToR2(
      message.document.file_id, env.TELEGRAM_BOT_TOKEN, bucket, message.document.mime_type
    );
    if (message.document.file_name) asset.filename = message.document.file_name;
    items.push({
      type: "file",
      caption: message.caption ?? undefined,
      asset,
      metadata: { telegram_file_id: message.document.file_id },
    });
  }

  // Handle video
  if (message.video) {
    const asset = await downloadAndUploadToR2(
      message.video.file_id, env.TELEGRAM_BOT_TOKEN, bucket, message.video.mime_type
    );
    if (message.video.file_name) asset.filename = message.video.file_name;
    items.push({
      type: "video",
      caption: message.caption ?? undefined,
      asset,
      metadata: { telegram_file_id: message.video.file_id },
    });
  }

  // Handle audio
  if (message.audio) {
    const asset = await downloadAndUploadToR2(
      message.audio.file_id, env.TELEGRAM_BOT_TOKEN, bucket, message.audio.mime_type
    );
    if (message.audio.file_name) asset.filename = message.audio.file_name;
    items.push({
      type: "audio",
      caption: message.caption ?? undefined,
      asset,
      metadata: { telegram_file_id: message.audio.file_id },
    });
  }

  // Handle voice
  if (message.voice) {
    const asset = await downloadAndUploadToR2(
      message.voice.file_id, env.TELEGRAM_BOT_TOKEN, bucket, message.voice.mime_type
    );
    items.push({
      type: "voice",
      asset,
      metadata: { telegram_file_id: message.voice.file_id },
    });
  }

  // Handle text (only if no media — media captions are handled above)
  if (message.text) {
    const urls = extractUrls(message);

    if (urls.length > 0) {
      // Text with URLs: create a URL item per link, with the full text as content
      for (const url of urls) {
        items.push({
          type: "url",
          content: url,
          caption: message.text,
          metadata: { urls },
        });
      }
    } else {
      items.push({
        type: "text",
        content: message.text,
      });
    }
  }

  if (items.length === 0) return new Response("ok");

  // If this is an edit, update existing items instead of creating new ones
  if (isEdit) {
    const item = items[0]; // edits only affect a single message
    await store.updateItemByTelegramMessage(
      message.message_id,
      message.chat.id,
      item.content ?? null,
      item.caption ?? null
    );
    return new Response("ok");
  }

  const writeReq: WriteRequest = {
    section_id: sectionId,
    items,
    source: "telegram",
  };

  const section = await store.write(writeReq);

  // Link telegram message to section/items for reply chain tracking
  for (const item of section.items) {
    await store.linkTelegramMessage(
      message.message_id,
      message.chat.id,
      item.id,
      section.id
    );
  }

  return new Response("ok");
}
