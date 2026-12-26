import { errorResult, jsonResult, textResult, type StdioTool } from "./stdio.js";
import { trimTrailingSlashes } from "./url.js";
import { compareBriefThread, briefMessage, detailedPage, type Page, type SharedFile, type SlackMessage } from "./slack-pages.js";

export { compareBriefThread, briefMessage, detailedPage };
type User = { id: string; name: string; real_name?: string; profile?: { display_name?: string; title?: string; email?: string };
  deleted?: boolean; is_bot?: boolean };
type ResponseData = Page & { file?: SharedFile; user?: User; permalink?: string };
interface Reader {
  excluded?: ReadonlySet<string>;
  request(method: string, params: Record<string, string | number | boolean | undefined>, channel?: string):
    Promise<{ data: ResponseData; token: string }>;
  listMemberChannels(): Promise<{ id: string; name: string }[]>;
  resolveChannelId(input: string): Promise<string>;
  resolveUserName(id?: string): Promise<string | null | undefined>;
}

interface ReadOptions {
  /** The workspace origin is required to verify a bare reply link against Slack. */
  workspaceOrigin?: string;
  verifyDelivery?: boolean;
  searchLimit?: number;
  searchDepth?: number;
  oldestFirst?: boolean;
  messageBody?: (message: SlackMessage) => string;
  documents?: {
    format(file: SharedFile): string | null;
    extract(bytes: Buffer, file: SharedFile): { text: string };
  };
}
const str = { type: "string" };
const limit = (maximum: number) => ({ type: "integer", minimum: 1, maximum });
const schema = (properties: object, required: string[] = []) => ({ type: "object", properties, required });
const cursorOf = (page: Page) => page.response_metadata?.next_cursor || null;
const pageFields = {
  pageOffset: {type:'integer', minimum:1, description:'With includeDetails, continue a large page at this nextOffset using identical arguments.'},
  pageSha256: {type:'string', description:'The digest returned with nextOffset. If changed, restart the page.'},
};
function isReplyOf(root: string, reply: string) {
  return /^\d{10}\.\d{6}$/.test(root) && /^\d{10}\.\d{6}$/.test(reply) && root < reply;
}

function parsePermalink(urlOrTs: string) {
  const match = /\/archives\/([CGD][A-Z0-9]+)\/p(\d{10})(\d{6})/.exec(String(urlOrTs || ""));
  if (!match) return null;
  const parsed = new URL(urlOrTs);
  const threadTs = parsed.searchParams.get("thread_ts") || `${match[2]}.${match[3]}`;
  return { channelId: match[1], ts: `${match[2]}.${match[3]}`, threadTs };
}


/** Bind the standard read-only tools to an application-configured @dispatch/slack/read client. */
export function slackReadTools(reader: Reader, options: ReadOptions = {}): StdioTool[] {
  const { request, listMemberChannels, resolveChannelId, resolveUserName } = reader;
  const origin = options.workspaceOrigin && new URL(options.workspaceOrigin).origin;
  const format = async (m: SlackMessage) => {
    const author = m.user ? await resolveUserName(m.user) : m.username;
    return {
      ts: m.ts, threadTs: m.thread_ts ?? null, replyCount: m.reply_count ?? 0,
      user: m.user ?? m.bot_id ?? null, userName: author ?? null,
      userId: m.user ?? null, author: author || m.bot_id || "bot",
      text: options.messageBody?.(m) ?? m.text ?? "",
      files: m.files?.map(({ id, name, mimetype, size, permalink }) => ({ id, name, mimetype, size, permalink })) ?? [],
    };
  };
  // Never follow a supplied URL. Bind Slack's lookup to the original channel
  // and message. A live root that failed to read is not a missing root.
  async function lookupReplyRoot(channelId: string, ts: string) {
    if (!origin) throw Error('Slack thread unavailable.');
    let link;
    try {
      const { data } = await request("chat.getPermalink", { channel: channelId, message_ts: ts }, channelId);
      link = new URL(data.permalink ?? "");
    } catch (err) {
      if (/chat\.getPermalink failed: message_not_found\b/.test(String(err))) return undefined;
      throw err;
    }
    const parent = link.searchParams.get("thread_ts");
    if (link.origin !== origin || link.pathname !== `/archives/${channelId}/p${ts.replace(".", "")}` ||
        link.searchParams.getAll("thread_ts").length > 1 || link.searchParams.getAll("cid").some(id => id !== channelId) ||
        (parent !== null && parent !== ts && !isReplyOf(parent, ts))) throw Error("Slack reply permalink mismatch.");
    return parent === ts ? null : parent;
  }


  const tools: StdioTool[] = [
    {
      name: "list_channels", description: "List the Slack channels accessible to the configured identities.",
      inputSchema: schema({}),
      async handler() {
        const channels = await listMemberChannels();
        return jsonResult({ count: channels.length, channels });
      },
    },
    {
      name: "read_channel", description: "Read a page of channel history by ID or name. Continue with nextCursor.",
      inputSchema: schema({ channel: str, limit: limit(100), oldest: str, latest: str, cursor: str,
        includeDetails: { type: "boolean" }, ...pageFields }, ["channel"]),
      async handler(args) {
        const { channel, limit = options.oldestFirst ? 30 : 25, oldest, latest, cursor, includeDetails, pageOffset, pageSha256 } =
          args as HistoryRequest;
        const channelId = await resolveChannelId(channel);
        const { data } = await request("conversations.history", { channel: channelId, limit, oldest, latest, cursor });
        const source = data.messages ?? [];
        const messages = [];
        for (const m of options.oldestFirst ? source.slice().reverse() : source) {
          const message = await format(m);
          messages.push(includeDetails ? { ...message, ...briefMessage(m), editedTs: m.edited?.ts, latestReply: m.latest_reply } : message);
        }
        const page = { channelId, count: messages.length, hasMore: Boolean(data.has_more), nextCursor: cursorOf(data), messages };
        return includeDetails ? textResult(detailedPage(page, pageOffset, pageSha256)) : jsonResult(page);
      },
    },
    {
      name: "read_thread",
      description: "Read a thread by permalink or channel and threadTs. Omit knownHash for messages or supply it to compare a complete thread (empty on first check). Use the canonical threadTs for later reads and verify cited replies.",
      inputSchema: schema({ permalink: str, channel: str, threadTs: str, limit: limit(200), cursor: str,
        includeDetails: { type: "boolean" }, knownHash: str, ...pageFields }),
      async handler(args) {
        const { permalink, channel, threadTs, limit = 100, cursor, knownHash, includeDetails, pageOffset, pageSha256 } =
          args as HistoryRequest & { permalink?: string; threadTs?: string; knownHash?: string };
        let channelId: string;
        let ts: string;
        let requested: string;
        if (permalink) {
          const parsed = parsePermalink(permalink);
          if (!parsed) return errorResult(`Could not parse Slack permalink: ${permalink}`);
          channelId = parsed.channelId;
          ts = parsed.threadTs;
          requested = parsed.ts;
        } else {
          if (!channel || !threadTs) return errorResult("Provide permalink OR both channel and threadTs.");
          channelId = await resolveChannelId(channel);
          requested = ts = String(threadTs);
        }
        if (requested !== ts && !isReplyOf(ts, requested)) return errorResult("Slack reply root mismatch.");
        if (knownHash !== undefined && cursor) return errorResult("Compare the whole thread without a cursor.");
        const pageSize = knownHash === undefined ? Math.min(Math.max(Number(limit) || 100, 1), 200) : 200;
        const readPage = async (after?: string) => {
          const { data } = await request("conversations.replies", {
            channel: channelId, ts, limit: pageSize, cursor: after,
          }, channelId);
          return data;
        };
        // A bare link can name a reply. Slack either rejects it or returns only
        // that reply. Resolve the first page before fixing the fingerprint key.
        let data: Page;
        try {
          data = await readPage(cursor);
        } catch (err) {
          if (!/conversations\.replies failed: thread_not_found\b/.test(String(err))) throw err;
          if (requested !== ts) return errorResult("Slack thread unavailable. The cited reply was not verified.");
          const root = await lookupReplyRoot(channelId, ts);
          if (root) {
            ts = root;
            data = await readPage(cursor);
          } else {
            // Bare links and bootstrap lookups cannot establish that a timestamp
            // was a root. Only a prior indexed root may be removed after a miss.
            if (permalink || !/^[a-f0-9]{64}$/.test(knownHash ?? "") || root === null) {
              return errorResult("Slack message unavailable. Check the original root and reply timestamps; do not infer deletion or resolution.");
            }
            const { data: history } = await request("conversations.history", {
              channel: channelId, oldest: ts, latest: ts, inclusive: true, limit: 1,
            }, channelId);
            if (!Array.isArray(history.messages) || history.messages.length || history.has_more || history.response_metadata?.next_cursor) throw err;
            return jsonResult({ channelId, threadTs: ts, missingFromHistory: true });
          }
        }
        const first = data.messages?.[0];
        if (first?.ts === ts && first.thread_ts && first.thread_ts !== ts) {
          if (requested !== ts || !isReplyOf(first.thread_ts, ts)) return errorResult("Slack reply root mismatch.");
          ts = first.thread_ts;
          data = await readPage(cursor);
        }
        if (!cursor && (data.messages?.[0]?.ts !== ts || (data.messages[0].thread_ts && data.messages[0].thread_ts !== ts))) {
          return errorResult("Slack returned an incomplete or mismatched root. Retry before recording coverage.");
        }
        if (knownHash !== undefined) {
          let cited = false;
          const result = await compareBriefThread(channelId, ts, knownHash, async (after?: string) => {
            const part = after ? await readPage(after) : data;
            if (part.messages?.some(m => m.ts === requested && (requested === ts || m.thread_ts === ts) && !m.hidden &&
                !["message_deleted", "tombstone"].includes(m.subtype ?? ""))) cited = true;
            return part;
          });
          if (!cited) return errorResult("Cited Slack message not verified. Keep coverage incomplete.");
          return jsonResult(result);
        }
        const messages = [];
        for (const m of data.messages ?? []) {
          const message: Awaited<ReturnType<typeof format>> & { threadPermalink?: string } = await format(m);
          if (includeDetails && origin && m.thread_ts === ts && isReplyOf(ts, m.ts) && !m.hidden &&
              !["message_deleted", "tombstone"].includes(m.subtype ?? "")) {
            message.threadPermalink = `${origin}/archives/${channelId}/p${m.ts.replace(".", "")}?thread_ts=${ts}&cid=${channelId}`;
          }
          messages.push(includeDetails ? { ...message, ...briefMessage(m) } : message);
        }
        const page = { channelId, threadTs: ts, count: messages.length,
          ...(requested !== ts ? { requestedReplyTs: requested } : {}),
          hasMore: Boolean(data.has_more), nextCursor: data.response_metadata?.next_cursor || null, messages };
        return includeDetails ? textResult(detailedPage(page, pageOffset, pageSha256)) : jsonResult(page);
      },
    },

    {
      name: "find_messages",
      description: "Search recent messages across member channels. Use a cursor with one channel to continue its search.",
      inputSchema: schema({ query: str, channels: { type: "array", items: str }, cursor: str, oldest: str, latest: str,
        perChannelLimit: limit(500), maxMatches: limit(500) }, ["query"]),
      async handler(args) {
        const { query, channels, oldest, latest, cursor, perChannelLimit = options.searchDepth ?? 60, maxMatches } = args as SearchRequest;
        const needle = query.trim().toLowerCase();
        if (!needle) return errorResult("Provide a non-empty search query.");
        const targets = channels?.length
          ? await Promise.all(channels.map(async channel => ({ id: await resolveChannelId(channel), name: channel })))
          : await listMemberChannels();
        if (cursor && targets.length !== 1) return errorResult("Specify one channel to continue its search.");
        const matches = [], nextCursors: Record<string, string> = {}, unavailableChannels: string[] = [];
        const cap = maxMatches ?? options.searchLimit ?? Infinity;
        for (const ch of targets) {
          if (matches.length >= cap) break;
          let remaining = perChannelLimit, after = cursor;
          const seen = new Set<string>();
          try {
            while (remaining > 0 && matches.length < cap) {
              if (after && seen.has(after)) throw Error("Repeated history cursor.");
              if (after) seen.add(after);
              const { data } = await request("conversations.history", {
                channel: ch.id, limit: Math.min(remaining, 200), oldest, latest, cursor: after,
              });
              const messages = data.messages ?? [];
              for (const m of messages) {
                if (matches.length >= cap) break;
                if (m.text?.toLowerCase().includes(needle)) {
                  matches.push({ channelId: ch.id, channelName: ch.name, ...await format(m) });
                }
              }
              remaining -= messages.length;
              after = cursorOf(data) ?? undefined;
              if (!after || !data.has_more || !messages.length) break;
            }
            if (after) nextCursors[ch.id] = after;
          } catch {
            unavailableChannels.push(ch.id);
          }
        }
        return jsonResult({ query, count: matches.length, matchCount: matches.length, scannedChannels: targets.length,
          matches, nextCursors, unavailableChannels });
      },
    },
    {
      name: "get_user", description: "Read a Slack profile by user ID.",
      inputSchema: schema({ userId: str }, ["userId"]),
      async handler({ userId }) {
        const { data: { user } } = await request("users.info", { user: String(userId) });
        if (!user) return errorResult("User unavailable.");
        return jsonResult({ id: user.id, name: user.name, realName: user.real_name,
          displayName: user.profile?.display_name, title: user.profile?.title, email: user.profile?.email ?? null,
          isBot: Boolean(user.is_bot), deleted: Boolean(user.deleted) });
      },
    },
    {
      name: "read_file",
      description: "Inspect Slack file metadata, transcription, small text files and images." +
        (options.documents ? " Read supported documents up to 10 MB." : ""),
      inputSchema: schema({ fileId: str }, ["fileId"]),
      async handler({ fileId }) {
        const { data: { file }, token } = await request("files.info", { file: String(fileId) });
        if (!file) return errorResult("File unavailable.");
        return readFile(file, token, options.documents);
      },
    },
  ];
  if (options.verifyDelivery) tools.push({
    name: "verify_delivery",
    description: "Check an exact Slack thread reply against the intended author and verbatim Slack text or file ID. Supply both to require both. A match confirms presence only, not file contents or audience access. A miss is inconclusive. Read the thread before retrying.",
    inputSchema: {
      type: "object",
      required: ["channel", "threadTs", "replyTs", "sender"],
      properties: {
        channel: { type: "string", description: "Original channel ID" },
        threadTs: { type: "string", description: "Original root timestamp" },
        replyTs: { type: "string", description: "Timestamp of the reply to check" },
        sender: { type: "string", description: "Expected Slack user ID" },
        text: { type: "string", description: "Expected exact Slack message text" },
        fileId: { type: "string", description: "Expected Slack file ID" },
      },
    },
    async handler({ channel, threadTs, replyTs, sender, text, fileId }) {
      const stamp = (value: unknown): value is string => typeof value === "string" && /^\d+\.\d+$/.test(value);
      if (typeof channel !== "string" || !/^[CG][A-Z0-9]+$/.test(channel) || reader.excluded?.has(channel))
        return errorResult("An accessible channel ID is required.");
      if (!stamp(threadTs) || !stamp(replyTs) || threadTs === replyTs ||
          typeof sender !== "string" || !/^[UW][A-Z0-9]+$/.test(sender))
        return errorResult("Use a thread root, a distinct reply timestamp and an expected Slack user ID.");
      if ((text === undefined && fileId === undefined) ||
          (text !== undefined && (typeof text !== "string" || !text.trim())) ||
          (fileId !== undefined && (typeof fileId !== "string" || !/^F[A-Z0-9]+$/.test(fileId))))
        return errorResult("Provide exact message text or a file ID.");
      const { data } = await request("conversations.replies", {
        channel, ts: threadTs, oldest: replyTs, latest: replyTs, inclusive: true,
      }, channel);
      const matched = data.messages?.some(m =>
        m.ts === replyTs && m.thread_ts === threadTs && m.user === sender &&
        !m.hidden && !["message_deleted", "tombstone"].includes(m.subtype ?? "") &&
        (text === undefined || m.text === text) &&
        (fileId === undefined || m.files?.some(f => f.id === fileId && !f.is_tombstoned && f.mode !== "tombstone"))
      );
      return jsonResult({ channel, threadTs, replyTs, matched: Boolean(matched) });
    },
  });
  return tools;
}

export interface SlackPostOptions {
  token: string;
  defaultChannel: string;
  allowedChannels?: readonly string[];
  toolName?: string;
  description?: string;
  apiBase?: string;
  fetchImpl?: typeof fetch;
}

/** Channel-allowlisted Slack posting tool for scheduled digests and notifications. */
export function slackPostTools({
  token,
  defaultChannel,
  allowedChannels,
  toolName = "post_security_digest",
  description,
  apiBase = "https://slack.com/api",
  fetchImpl = fetch,
}: SlackPostOptions): StdioTool[] {
  const botToken = String(token ?? "").trim();
  if (!botToken) throw new Error("slackPostTools requires a Slack bot token.");
  const fallbackChannel = String(defaultChannel ?? "").trim();
  if (!fallbackChannel) throw new Error("slackPostTools requires a defaultChannel ID.");
  const allowed = new Set(
    (allowedChannels?.length ? allowedChannels : [fallbackChannel])
      .map(ch => String(ch ?? "").trim())
      .filter(Boolean),
  );
  allowed.add(fallbackChannel);
  const base = trimTrailingSlashes(apiBase);

  return [
    {
      name: toolName,
      description:
        description ??
        `Post a concise mrkdwn digest or follow-up thread reply to an allowlisted Slack channel (default: ${fallbackChannel}).`,
      inputSchema: schema(
        {
          channel: {
            type: "string",
            description: `Target Slack channel ID (defaults to ${fallbackChannel}; must be in the configured allowlist).`,
          },
          text: { type: "string", description: "Concise mrkdwn-formatted message body." },
          threadTs: { type: "string", description: "Optional thread_ts to reply inside an existing thread." },
        },
        ["text"],
      ),
      async handler(args) {
        const target = String(args.channel || fallbackChannel).trim();
        if (!allowed.has(target)) {
          return errorResult(`Channel "${target}" is not in the configured Slack post allowlist (${[...allowed].join(", ")}).`);
        }
        const message = String(args.text ?? "").trim();
        if (!message) return errorResult("Message text must be non-empty.");
        const threadTs = args.threadTs ? String(args.threadTs).trim() : "";

        const res = await fetchImpl(`${base}/chat.postMessage`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${botToken}`,
            "Content-Type": "application/json; charset=utf-8",
          },
          body: JSON.stringify({
            channel: target,
            text: message.slice(0, 39_000),
            unfurl_links: false,
            unfurl_media: false,
            ...(threadTs ? { thread_ts: threadTs } : {}),
          }),
          signal: AbortSignal.timeout(30_000),
        });
        if (!res.ok) return errorResult(`Slack chat.postMessage HTTP ${res.status}`);
        const data: any = await res.json();
        if (!data?.ok) return errorResult(`Slack chat.postMessage failed: ${data?.error || "unknown_error"}`);
        return jsonResult({
          ok: true,
          channel: data.channel,
          ts: data.ts,
          threadTs: data.message?.thread_ts ?? (threadTs || null),
        });
      },
    },
  ];
}

type HistoryRequest = {
  channel: string; limit?: number; oldest?: string; latest?: string; cursor?: string;
  includeDetails?: boolean; pageOffset?: number; pageSha256?: string;
};
type SearchRequest = {
  query: string; channels?: string[]; cursor?: string; oldest?: string; latest?: string;
  perChannelLimit?: number; maxMatches?: number;
};

async function readFile(file: SharedFile, token: string, documents?: ReadOptions["documents"]) {
  const { id, name, title, mimetype, filetype, size, permalink, transcription, url_private_download: url } = file;
  const meta = { id, name, title, mimetype, filetype, size, permalink, durationMs: file.duration_ms ?? null,
    ...(transcription && { transcription: { status: transcription.status ?? null,
      text: transcription.text?.trim() || transcription.preview?.content?.trim() || null } }) };
  const mime = (mimetype || "").toLowerCase();
  const ext = (filetype || "").toLowerCase();
  const format = documents?.format(file);
  const image = /^image\/(png|jpe?g|webp|gif)$/.test(mime) || /^(png|jpe?g|webp|gif)$/.test(ext);
  const text = mime.startsWith("text/") || /^(json|csv|markdown|md|sql|ya?ml|xml|log|txt|py|ts|js|sh|python|typescript|javascript|shell)$/.test(ext);
  const max = image ? 5 * 1024 * 1024 : format ? 10 * 1024 * 1024 : text ? 512_000 : 0;
  if (!url || !max || !Number.isSafeInteger(size) || size < 0 || ((image || format) && !size) || size > max) {
    return jsonResult({ ...meta, metadata: meta, contentReturned: false, note: "Unsupported binary or oversized file. Use fetch_slack_file for local inspection." });
  }
  if (new URL(url).origin !== "https://files.slack.com") return errorResult("Unexpected Slack file host.");
  const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, redirect: "error",
    signal: AbortSignal.timeout(30_000) });
  if (!response.ok || !response.body) return errorResult(`Slack file download failed (HTTP ${response.status})`);
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.byteLength;
    if (length > max) return errorResult("Slack file exceeds the download limit.");
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  if (image) {
    const mimeType = (mime.startsWith("image/") ? mime : `image/${ext}`).replace("image/jpg", "image/jpeg");
    return { content: [
      { type: "text" as const, text: `# Slack Image: ${name} (${mimeType}, ${bytes.length} bytes)` },
      { type: "image" as const, data: bytes.toString("base64"), mimeType },
    ] };
  }
  if (documents && format) {
    const header = `${name} (${format.toUpperCase()}, ${bytes.length} bytes)`;
    try {
      const { text } = documents.extract(bytes, file);
      if (text) return textResult(`# Slack Document: ${header}\n\n${text}`);
      return jsonResult({ metadata: meta, contentReturned: false, format, note: "No extractable text was found." });
    } catch (error) {
      return jsonResult({ metadata: meta, contentReturned: false, format,
        note: `Document text extraction failed: ${error instanceof Error ? error.message : String(error)}` });
    }
  }
  return textResult(`# Slack File: ${name} (${mimetype}, ${size} bytes)\n\n${bytes.toString("utf8")}`);
}
