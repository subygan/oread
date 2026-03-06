// Migration script: fetches data from olivier.fly.dev and writes to oread
// Usage: npx tsx scripts/migrate.ts

const SOURCE_URL = "https://olivier.fly.dev/combined/575182560/suriya/";
const OREAD_URL = process.env.OREAD_URL ?? "https://oread.suriya.cc";
const WEBHOOK_SECRET = process.env.TELEGRAM_WEBHOOK_SECRET ?? "";
const CHAT_ID = 575182560;

interface OldMessage {
  text: string;
  sub_text: string;
}

interface OldData {
  [date: string]: {
    _telegram_messages?: OldMessage[];
    [url: string]: string[] | OldMessage[] | undefined;
  };
}

function extractUrlsFromText(text: string | null | undefined): string[] {
  if (!text) return [];
  const urlRegex = /https?:\/\/[^\s]+/g;
  return text.match(urlRegex) ?? [];
}

function stripHtml(html: string): string {
  return html
    .replace(/<li>/g, "- ")
    .replace(/<\/li>/g, "\n")
    .replace(/<[^>]*>/g, "")
    .trim();
}

async function writeToOread(items: Array<{ type: string; content?: string; caption?: string }>) {
  // We'll POST directly to the telegram webhook with a synthetic message
  // But it's simpler to add a direct write endpoint. Let's use the webhook format.
  // Actually, let's just call the DO's write method through a migration endpoint.
  // For now, craft synthetic telegram webhook payloads.

  for (const item of items) {
    const message: Record<string, unknown> = {
      message_id: Date.now() + Math.floor(Math.random() * 10000),
      chat: { id: CHAT_ID },
    };

    if (item.type === "url") {
      const url = item.content!;
      message.text = item.caption ? `${item.caption}\n${url}` : url;
      message.entities = [
        {
          type: "url",
          offset: item.caption ? item.caption.length + 1 : 0,
          length: url.length,
        },
      ];
    } else {
      message.text = item.content;
    }

    const payload = { update_id: Date.now(), message };

    const resp = await fetch(`${OREAD_URL}/webhook/telegram`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET,
      },
      body: JSON.stringify(payload),
    });

    if (!resp.ok) {
      console.error(`Failed to write item: ${resp.status} ${await resp.text()}`);
      console.error("Item:", JSON.stringify(item).slice(0, 200));
    }
  }
}

async function migrate() {
  console.log(`Fetching data from ${SOURCE_URL}...`);
  const resp = await fetch(SOURCE_URL);
  const json = (await resp.json()) as { data: OldData };
  const data = json.data;

  const dates = Object.keys(data).sort();
  console.log(`Found ${dates.length} dates to migrate`);

  let totalItems = 0;

  for (const date of dates) {
    const entry = data[date];
    const items: Array<{ type: string; content?: string; caption?: string }> = [];

    // Process URL-keyed entries (not _telegram_messages)
    for (const [key, value] of Object.entries(entry)) {
      if (key === "_telegram_messages") continue;
      if (key.startsWith("http") && Array.isArray(value)) {
        const title = (value as string[])[0] ?? "";
        items.push({
          type: "url",
          content: key,
          caption: title || undefined,
        });
      }
    }

    // Process _telegram_messages
    if (entry._telegram_messages) {
      for (const msg of entry._telegram_messages) {
        const urls = extractUrlsFromText(msg.text);
        const subText = msg.sub_text ? stripHtml(msg.sub_text) : "";

        if (urls.length > 0) {
          // Text with URL(s)
          const textWithoutUrls = msg.text
            .replace(/https?:\/\/[^\s]+/g, "")
            .trim();
          const caption = [textWithoutUrls, subText].filter(Boolean).join("\n") || undefined;

          for (const url of urls) {
            items.push({ type: "url", content: url, caption });
          }
        } else {
          // Plain text
          const content = [msg.text, subText].filter(Boolean).join("\n");
          if (content) {
            items.push({ type: "text", content });
          }
        }
      }
    }

    if (items.length > 0) {
      console.log(`[${date}] Migrating ${items.length} items...`);
      await writeToOread(items);
      totalItems += items.length;
    }
  }

  console.log(`\nDone! Migrated ${totalItems} items across ${dates.length} dates.`);
}

migrate().catch(console.error);
