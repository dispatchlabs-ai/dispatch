import { createHash } from "node:crypto";

type Attachment = { title?: string; text?: string; fallback?: string; fields?: unknown; blocks?: unknown;
  title_link?: string; pretext?: string; image_url?: string; actions?: unknown };
export interface SharedFile {
  id: string; name: string; mimetype: string; size: number; permalink?: string;
  title?: string; filetype?: string; duration_ms?: number; url_private_download?: string;
  is_tombstoned?: boolean; mode?: string;
  transcription?: { status?: string; text?: string; preview?: { content?: string } };
}
export interface SlackMessage {
  ts: string; thread_ts?: string; user?: string; bot_id?: string; username?: string; text?: string;
  subtype?: string; hidden?: boolean; blocks?: unknown; attachments?: Attachment[]; files?: SharedFile[];
  reply_count?: number; edited?: { ts?: string }; latest_reply?: string;
}
export type Page = { messages?: SlackMessage[]; has_more?: boolean; response_metadata?: { next_cursor?: string } };

// Fingerprint the source content, independent of display-name lookups, pagination and key order.
function stableJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableJson);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, stableJson((value as Record<string, unknown>)[key])]));
  }
  return value;
}

// Slack may synthesize a different rich_text block_id on each read of the
// same message. Keep the elements, order and all interactive block identifiers.
function briefBlocks(blocks: unknown) {
  if (!Array.isArray(blocks)) return blocks;
  return blocks.map(block => {
    if (block?.type !== "rich_text") return block;
    const { block_id, ...content } = block;
    return content;
  });
}

export function briefMessage(message: SlackMessage) {
  return {
    ts: message.ts,
    threadTs: message.thread_ts ?? null,
    user: message.user ?? message.bot_id ?? null,
    text: message.text ?? "",
    subtype: message.subtype,
    blocks: briefBlocks(message.blocks),
    attachments: message.attachments?.map(({ title, text, fallback, fields, blocks, title_link, pretext, image_url, actions }) =>
      ({ title, text, fallback, fields, blocks: briefBlocks(blocks), title_link, pretext, image_url, actions })),
    files: (message.files ?? []).map(({ id, name, title, size, mimetype, permalink }) =>
      ({ id, name, title, size, mimetype, permalink })),
  };
}

export async function compareBriefThread(channelId: string, threadTs: string, knownHash: string, readPage: (after?: string) => Promise<Page>) {
  const hash = createHash("sha256");
  hash.update(JSON.stringify(["slack-brief-v1", channelId, threadTs]) + "\n");
  let count = 0;
  let cursor;
  const cursors = new Set();
  do {
    const page = await readPage(cursor);
    if (!Array.isArray(page.messages) || !page.messages.length) {
      throw new Error("Slack returned an incomplete thread page. Retry before recording coverage.");
    }
    for (const m of page.messages) {
      hash.update(JSON.stringify(stableJson(briefMessage(m))) + "\n");
      count++;
    }
    cursor = page.response_metadata?.next_cursor || undefined;
    if ((page.has_more && !cursor) || (cursor && cursors.has(cursor))) {
      throw new Error("Slack thread pagination was incomplete. Retry before recording coverage.");
    }
    if (cursor) cursors.add(cursor);
  } while (cursor);
  const fingerprint = hash.digest("hex");
  return { channelId, threadTs, count, fingerprint, unchanged: fingerprint === knownHash };
}

// Re-read the identical Slack page rather than caching private content. Split
// below the model-facing budget, even for one very large table or block.
export function detailedPage(page: object, pageOffset?: number, pageSha256?: string) {
  const text = JSON.stringify(page);
  const digest = createHash('sha256').update(text).digest('hex');
  const budget = 18_000;
  const resume = pageOffset !== undefined || pageSha256 !== undefined;
  if (resume) {
    if (pageOffset === undefined || !Number.isSafeInteger(pageOffset) || pageOffset < 1 || !/^[a-f0-9]{64}$/.test(pageSha256 ?? '')) {
      throw Error('Supply both pageOffset and pageSha256 from the previous part.');
    }
    if (pageSha256 !== digest) throw Error('Slack page changed during the read. Restart this page and recheck the fingerprint.');
    if (pageOffset >= text.length || /[\uDC00-\uDFFF]/.test(text[pageOffset])) throw Error('Invalid pageOffset.');
  } else if (Buffer.byteLength(text) <= budget) {
    return text;
  }
  const start = pageOffset ?? 0;
  let end = Math.min(start + budget, text.length);
  for (;;) {
    if (/[\uDC00-\uDFFF]/.test(text[end] ?? '')) end--;
    const part = JSON.stringify({ partialPage: true, pageSha256: digest, pageOffset: start,
      pageText: text.slice(start, end), nextOffset: end === text.length ? null : end,
      instruction: 'Join pageText in order. Repeat identical arguments plus pageSha256 and pageOffset=nextOffset until null. Only then parse the page and follow nextCursor.' });
    if (Buffer.byteLength(part) <= budget) return part;
    end = start + Math.floor((end - start) / 2);
  }
}
