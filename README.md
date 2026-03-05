# oread

A personal bookmark/thoughts service that runs on Cloudflare Workers + Durable Objects with SQLite storage. Scales to zero when idle.

Send links, text, images, files, or anything else to a Telegram bot and it gets stored. Read it back as JSON through a simple API. Reply chains in Telegram are grouped into contiguous sections.

## Architecture

```
Telegram Bot  ──POST──▶  /webhook/telegram  ──▶  BookmarkStore (Durable Object + SQLite)
Browser/curl  ──GET───▶  /items             ──▶  BookmarkStore
Browser/curl  ──GET───▶  /assets/:id        ──▶  BookmarkStore
```

The worker is a thin Hono router. All state lives in a single Durable Object instance backed by SQLite.

### Data model

**Sections** group related items together. A standalone Telegram message creates its own section. When you reply to a message, the reply is added to the same section as the original — forming a thread.

**Items** are the individual pieces of content: text, URLs, images, files, videos, audio, voice notes.

**Assets** are binary blobs (images, PDFs, documents) stored directly in SQLite and served through `/assets/:id`.

### Writers

Telegram is just one way to write data. The `WriteRequest` interface in `src/types.ts` is the contract for any ingest source. To add a new writer (browser extension, email, API endpoint), create a handler that builds a `WriteRequest` and calls `store.write()`.

```
src/
  index.ts              Hono routes
  store.ts              BookmarkStore Durable Object (SQLite schema + queries)
  types.ts              Shared types, WriteRequest interface
  writers/
    telegram.ts         Telegram webhook handler
```

## API

### `POST /webhook/telegram`

Telegram bot webhook endpoint. Accepts updates from Telegram and stores messages, media, and files. Authenticated via:
- `X-Telegram-Bot-Api-Secret-Token` header (set when registering the webhook)
- Chat ID whitelist (`ALLOWED_CHAT_IDS` env var)

### `GET /items`

Returns all stored sections and their items as JSON.

```json
{
  "sections": [
    {
      "id": "uuid",
      "created_at": "2025-01-15T10:30:00",
      "source": "telegram",
      "items": [
        {
          "id": "uuid",
          "section_id": "uuid",
          "type": "url",
          "content": "https://example.com",
          "caption": "check this out",
          "asset_id": null,
          "metadata": "{\"urls\":[\"https://example.com\"]}",
          "created_at": "2025-01-15T10:30:00",
          "source": "telegram"
        },
        {
          "id": "uuid",
          "section_id": "uuid",
          "type": "text",
          "content": "this is a reply adding context",
          "caption": null,
          "asset_id": null,
          "metadata": null,
          "created_at": "2025-01-15T10:31:00",
          "source": "telegram"
        }
      ]
    }
  ]
}
```

### `GET /assets/:id`

Serves a stored asset (image, PDF, file) with the correct `Content-Type`. Responses are cached with `Cache-Control: public, max-age=31536000, immutable`.

### `GET /`

Health check. Returns `{ "status": "ok", "service": "oread" }`.

## Setup

### Prerequisites

- A Cloudflare account
- Node.js
- A Telegram bot token from [@BotFather](https://t.me/BotFather)
- Your Telegram chat ID (send a message to [@userinfobot](https://t.me/userinfobot) to find it)

### Install

```bash
npm install
```

### Local development

Edit `.dev.vars` with your secrets:

```
TELEGRAM_BOT_TOKEN=your-bot-token
TELEGRAM_WEBHOOK_SECRET=any-secret-string-you-choose
ALLOWED_CHAT_IDS=your-chat-id
PUBLIC_UR
```

```bash
npm run dev
```

### Deploy

```bash
# Set secrets in Cloudflare
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put TELEGRAM_WEBHOOK_SECRET
npx wrangler secret put ALLOWED_CHAT_IDS

# Deploy the worker
npm run deploy
```

### Register the Telegram webhook

After deploying, register your worker URL with Telegram. Replace `<TOKEN>` with your bot token, `<URL>` with your worker URL, and `<SECRET>` with your chosen webhook secret:

```bash
curl "https://api.telegram.org/bot<TOKEN>/setWebhook?url=<URL>/webhook/telegram&secret_token=<SECRET>"
```

## Adding a new writer

1. Create a new file in `src/writers/` (e.g. `src/writers/api.ts`)
2. Build a `WriteRequest` from your input:
   ```typescript
   import type { WriteRequest } from "../types";

   const req: WriteRequest = {
     items: [
       { type: "text", content: "something worth remembering" },
       { type: "url", content: "https://example.com", caption: "related link" },
     ],
     source: "api",
   };

   await store.write(req);
   ```
3. Add a route in `src/index.ts` that calls your handler
4. Use `section_id` to append items to an existing section, or omit it to create a new one
