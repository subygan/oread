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
  const sections = await store.listSections();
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

// Health check
app.get("/", (c) => c.json({ status: "ok", service: "oread" }));

export default app;
