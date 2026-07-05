import { Hono } from "hono";
import { cors } from "hono/cors";
import type { Env } from "./types";
import { handleTelegramWebhook } from "./writers/telegram";

export { BookmarkStore } from "./store";

type HonoEnv = { Bindings: Env };
const app = new Hono<HonoEnv>();

app.use(
  "*",
  cors({
    origin: (origin) => {
      const host = origin.replace(/^https?:\/\//, "").replace(/:\d+$/, "");
      if (host === "localhost") return origin;
      return host === "suriya.cc" || host.endsWith(".suriya.cc") ||
        host === "oread.pw" || host.endsWith(".oread.pw")
        ? origin
        : "";
    },
    allowMethods: ["GET", "POST", "OPTIONS"],
    allowHeaders: ["Content-Type", "X-Telegram-Bot-Api-Secret-Token"],
    maxAge: 86400,
  })
);

// Singleton DO stub — all data lives in one instance
function getStore(env: Env) {
  const id = env.STORE.idFromName("default");
  return env.STORE.get(id);
}

// Telegram webhook
app.post("/webhook/telegram", async (c) => {
  // Verify webhook secret if set
  const secret = c.req.header("X-Telegram-Bot-Api-Secret-Token");
  if (c.env.TELEGRAM_WEBHOOK_SECRET && secret !== c.env.TELEGRAM_WEBHOOK_SECRET) {
    return c.json({ error: "invalid secret" }, 403);
  }

  const update = await c.req.json();
  const store = getStore(c.env);
  return handleTelegramWebhook(update, store, c.env);
});

// Read all sections
app.get("/items", async (c) => {
  const store = getStore(c.env);
  const channel = c.req.query("channel");
  const sections = await store.listSections(channel);
  const base = c.env.PUBLIC_URL.replace(/\/$/, "");

  const withUrls = sections.map((section) => ({
    ...section,
    items: section.items.map(({ asset_mime_type, asset_filename, asset_size, ...item }) => ({
      ...item,
      asset: item.asset_id
        ? {
            url: `${base}/assets/${item.asset_id}`,
            mime_type: asset_mime_type,
            filename: asset_filename,
            size: asset_size,
          }
        : null,
    })),
  }));

  return c.json({ sections: withUrls });
});

// Serve an asset from R2
app.get("/assets/:id", async (c) => {
  const assetId = c.req.param("id");
  const object = await c.env.ASSETS_BUCKET.get(assetId);
  if (!object) return c.json({ error: "not found" }, 404);

  const headers: Record<string, string> = {
    "Content-Type": object.httpMetadata?.contentType ?? "application/octet-stream",
    "Cache-Control": "public, max-age=31536000, immutable",
    "ETag": object.httpEtag,
  };
  if (object.size) headers["Content-Length"] = object.size.toString();
  const filename = object.customMetadata?.filename;
  if (filename) headers["Content-Disposition"] = `inline; filename="${filename}"`;

  return new Response(object.body, { headers });
});

// Migration: fetch from old service and import with correct dates
app.post("/migrate", async (c) => {
  const secret = c.req.header("X-Telegram-Bot-Api-Secret-Token");
  if (c.env.TELEGRAM_WEBHOOK_SECRET && secret !== c.env.TELEGRAM_WEBHOOK_SECRET) {
    return c.json({ error: "unauthorized" }, 403);
  }

  const SOURCE_URL = "https://olivier.fly.dev/combined/575182560/suriya/";
  const resp = await fetch(SOURCE_URL);
  const json = (await resp.json()) as { data: Record<string, Record<string, unknown>> };
  const data = json.data;

  const store = getStore(c.env);
  await store.clearAll();

  const dates = Object.keys(data).sort();
  let totalItems = 0;

  const batch: { date: string; items: { type: string; content: string | null; caption: string | null }[] }[] = [];

  for (const date of dates) {
    const entry = data[date];
    const items: { type: string; content: string | null; caption: string | null }[] = [];

    // URL-keyed entries
    for (const [key, value] of Object.entries(entry)) {
      if (key === "_telegram_messages") continue;
      if (key.startsWith("http") && Array.isArray(value)) {
        const title = (value as string[])[0] ?? null;
        items.push({ type: "url", content: key, caption: title });
      }
    }

    // _telegram_messages
    const messages = entry._telegram_messages as { text: string | null; sub_text: string }[] | undefined;
    if (messages) {
      for (const msg of messages) {
        if (!msg.text) continue;
        const urlRegex = /https?:\/\/[^\s]+/g;
        const urls = msg.text.match(urlRegex) ?? [];
        const subText = msg.sub_text
          ? msg.sub_text.replace(/<li>/g, "- ").replace(/<\/li>/g, "\n").replace(/<[^>]*>/g, "").trim()
          : "";

        if (urls.length > 0) {
          const textWithoutUrls = msg.text.replace(urlRegex, "").trim();
          const caption = [textWithoutUrls, subText].filter(Boolean).join("\n") || null;
          for (const url of urls) {
            items.push({ type: "url", content: url, caption });
          }
        } else {
          const content = [msg.text, subText].filter(Boolean).join("\n");
          if (content) items.push({ type: "text", content, caption: null });
        }
      }
    }

    if (items.length > 0) {
      batch.push({ date, items });
      totalItems += items.length;
    }
  }

  await store.migrateBatch(batch, "telegram");

  return c.json({ migrated: { dates: dates.length, items: totalItems } });
});

// Health check
app.get("/", (c) => c.json({ status: "ok", service: "oread" }));

export default app;
