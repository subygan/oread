import type { BookmarkStore } from "./store";

export interface Env {
  STORE: DurableObjectNamespace<BookmarkStore>;
  ASSETS_BUCKET: R2Bucket;
  TELEGRAM_BOT_TOKEN: string;
  TELEGRAM_WEBHOOK_SECRET: string;
  ALLOWED_CHAT_IDS: string;
  PUBLIC_URL: string;
}

export interface Item {
  id: string;
  section_id: string;
  type: "text" | "url" | "image" | "file" | "video" | "audio" | "voice";
  content: string | null;
  caption: string | null;
  asset_id: string | null;
  asset_mime_type: string | null;
  asset_filename: string | null;
  asset_size: number | null;
  metadata: string | null;
  created_at: string;
  source: string;
}

export interface Section {
  id: string;
  created_at: string;
  source: string;
  channel: string;
  items: Item[];
}

export interface Asset {
  id: string;
  mime_type: string;
  filename: string | null;
  size: number;
  created_at: string;
}

// Writer interface — implement this to add new ingest sources
// Assets must be uploaded to R2 BEFORE calling store.write().
// Pass the resulting asset metadata (no raw data) in the WriteRequest.
export interface WriteRequest {
  section_id?: string; // attach to existing section, or omit to create new
  items: NewItem[];
  source: string;
  channel?: string; // logical bucket, e.g. "inbox" (default) or "read-later"
}

export interface NewItem {
  type: Item["type"];
  content?: string;
  caption?: string;
  asset?: {
    id: string; // R2 object key (upload to R2 first)
    mime_type: string;
    filename?: string;
    size: number;
  };
  metadata?: Record<string, unknown>;
}
