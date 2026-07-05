import { DurableObject } from "cloudflare:workers";
import type { Env, Item, Section, Asset, WriteRequest } from "./types";

export class BookmarkStore extends DurableObject<Env> {
  private initialized = false;

  private ensureSchema() {
    if (this.initialized) return;
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS sections (
        id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        source TEXT NOT NULL,
        channel TEXT NOT NULL DEFAULT 'inbox'
      );

      CREATE TABLE IF NOT EXISTS items (
        id TEXT PRIMARY KEY,
        section_id TEXT NOT NULL REFERENCES sections(id),
        type TEXT NOT NULL,
        content TEXT,
        caption TEXT,
        asset_id TEXT,
        metadata TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        source TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS assets (
        id TEXT PRIMARY KEY,
        mime_type TEXT NOT NULL,
        filename TEXT,
        size INTEGER NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS telegram_messages (
        message_id INTEGER NOT NULL,
        chat_id INTEGER NOT NULL,
        item_id TEXT NOT NULL REFERENCES items(id),
        section_id TEXT NOT NULL REFERENCES sections(id),
        PRIMARY KEY (message_id, chat_id)
      );
    `);

    // Backfill the channel column for databases created before it existed.
    // ALTER throws if the column is already present, so ignore that error.
    try {
      this.ctx.storage.sql.exec(
        `ALTER TABLE sections ADD COLUMN channel TEXT NOT NULL DEFAULT 'inbox'`
      );
    } catch {
      // column already exists — nothing to do
    }

    this.initialized = true;
  }

  async write(request: WriteRequest): Promise<Section> {
    this.ensureSchema();

    const sectionId = request.section_id ?? crypto.randomUUID();

    // Create section if it doesn't exist
    this.ctx.storage.sql.exec(
      `INSERT OR IGNORE INTO sections (id, source, channel) VALUES (?, ?, ?)`,
      sectionId,
      request.source,
      request.channel ?? "inbox"
    );

    const items: Item[] = [];
    for (const newItem of request.items) {
      const itemId = crypto.randomUUID();
      let assetId: string | null = null;

      if (newItem.asset) {
        assetId = newItem.asset.id;
        this.ctx.storage.sql.exec(
          `INSERT INTO assets (id, mime_type, filename, size) VALUES (?, ?, ?, ?)`,
          assetId,
          newItem.asset.mime_type,
          newItem.asset.filename ?? null,
          newItem.asset.size
        );
      }

      this.ctx.storage.sql.exec(
        `INSERT INTO items (id, section_id, type, content, caption, asset_id, metadata, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        itemId,
        sectionId,
        newItem.type,
        newItem.content ?? null,
        newItem.caption ?? null,
        assetId,
        newItem.metadata ? JSON.stringify(newItem.metadata) : null,
        request.source
      );

      items.push({
        id: itemId,
        section_id: sectionId,
        type: newItem.type,
        content: newItem.content ?? null,
        caption: newItem.caption ?? null,
        asset_id: assetId,
        asset_mime_type: newItem.asset?.mime_type ?? null,
        asset_filename: newItem.asset?.filename ?? null,
        asset_size: newItem.asset?.size ?? null,
        metadata: newItem.metadata ? JSON.stringify(newItem.metadata) : null,
        created_at: new Date().toISOString(),
        source: request.source,
      });
    }

    const section = this.ctx.storage.sql
      .exec(`SELECT id, created_at, source, channel FROM sections WHERE id = ?`, sectionId)
      .one() as { id: string; created_at: string; source: string; channel: string };

    return { ...section, items };
  }

  async linkTelegramMessage(
    messageId: number,
    chatId: number,
    itemId: string,
    sectionId: string
  ) {
    this.ensureSchema();
    this.ctx.storage.sql.exec(
      `INSERT OR IGNORE INTO telegram_messages (message_id, chat_id, item_id, section_id) VALUES (?, ?, ?, ?)`,
      messageId,
      chatId,
      itemId,
      sectionId
    );
  }

  async updateItemByTelegramMessage(
    messageId: number,
    chatId: number,
    content: string | null,
    caption: string | null
  ) {
    this.ensureSchema();
    this.ctx.storage.sql.exec(
      `UPDATE items SET content = ?, caption = ?
       WHERE id = (SELECT item_id FROM telegram_messages WHERE message_id = ? AND chat_id = ? LIMIT 1)`,
      content,
      caption,
      messageId,
      chatId
    );
  }

  async findSectionByTelegramMessage(
    messageId: number,
    chatId: number
  ): Promise<string | null> {
    this.ensureSchema();
    const row = this.ctx.storage.sql
      .exec(
        `SELECT section_id FROM telegram_messages WHERE message_id = ? AND chat_id = ?`,
        messageId,
        chatId
      )
      .toArray();
    return row.length > 0 ? (row[0].section_id as string) : null;
  }

  async listSections(channel?: string): Promise<Section[]> {
    this.ensureSchema();
    const sections = (
      channel
        ? this.ctx.storage.sql.exec(
            `SELECT id, created_at, source, channel FROM sections WHERE channel = ? ORDER BY created_at DESC`,
            channel
          )
        : this.ctx.storage.sql.exec(
            `SELECT id, created_at, source, channel FROM sections ORDER BY created_at DESC`
          )
    ).toArray() as { id: string; created_at: string; source: string; channel: string }[];

    const items = this.ctx.storage.sql
      .exec(
        `SELECT i.id, i.section_id, i.type, i.content, i.caption, i.asset_id, i.metadata, i.created_at, i.source,
                a.mime_type AS asset_mime_type, a.filename AS asset_filename, a.size AS asset_size
         FROM items i
         LEFT JOIN assets a ON i.asset_id = a.id
         ORDER BY i.created_at ASC`
      )
      .toArray() as unknown as Item[];

    const itemsBySection = new Map<string, Item[]>();
    for (const item of items) {
      const list = itemsBySection.get(item.section_id) ?? [];
      list.push(item);
      itemsBySection.set(item.section_id, list);
    }

    return sections.map((s) => ({
      ...s,
      items: itemsBySection.get(s.id) ?? [],
    }));
  }

  async clearAll() {
    this.ensureSchema();
    this.ctx.storage.sql.exec(`DELETE FROM telegram_messages`);
    this.ctx.storage.sql.exec(`DELETE FROM items`);
    this.ctx.storage.sql.exec(`DELETE FROM assets`);
    this.ctx.storage.sql.exec(`DELETE FROM sections`);
  }

  async migrateBatch(
    entries: { date: string; items: { type: string; content: string | null; caption: string | null }[] }[],
    source: string
  ) {
    this.ensureSchema();
    for (const entry of entries) {
      const createdAt = `${entry.date} 00:00:00`;
      for (const item of entry.items) {
        const sectionId = crypto.randomUUID();
        const itemId = crypto.randomUUID();
        this.ctx.storage.sql.exec(
          `INSERT INTO sections (id, created_at, source) VALUES (?, ?, ?)`,
          sectionId, createdAt, source
        );
        this.ctx.storage.sql.exec(
          `INSERT INTO items (id, section_id, type, content, caption, asset_id, metadata, created_at, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          itemId, sectionId, item.type, item.content, item.caption, null, null, createdAt, source
        );
      }
    }
  }

  async getAssetMeta(id: string): Promise<Omit<Asset, "data"> | null> {
    this.ensureSchema();
    const rows = this.ctx.storage.sql
      .exec(
        `SELECT id, mime_type, filename, size, created_at FROM assets WHERE id = ?`,
        id
      )
      .toArray();
    if (rows.length === 0) return null;
    return rows[0] as unknown as Omit<Asset, "data">;
  }
}
