type Params = Record<string, string | number | boolean | undefined>;
type Channel = {
  id: string; name: string; topic: string; purpose: string; isPrivate: boolean; numMembers: number | null;
};

type ReadOptions = {
  tokens: readonly string[];
  excluded?: ReadonlySet<string>;
  fallback?: (error: unknown) => boolean;
  fetchImpl?: typeof fetch;
};

/** Read channels shared with one or more bots in a single workspace. */
export function slackReader({ tokens, excluded, fallback, fetchImpl = fetch }: ReadOptions) {
  const bots = [...new Set(tokens.filter(Boolean))];
  if (!bots.length) throw new Error("A Slack bot token is required.");
  const preferred = new Map<string, string>();
  const names = new Map<string, string>();
  let cache: { until: number; channels: Channel[] } | undefined;

  async function read(token: string, method: string, params: Params = {}) {
    if (!/^(users\.(info|conversations)|conversations\.(history|replies|info)|chat\.getPermalink|files\.info)$/.test(method))
      throw new Error("Unsupported Slack read method.");
    if (excluded?.has(String(params.channel))) throw new Error("Channel excluded.");
    const url = new URL("https://slack.com/api/" + method);
    for (const [key, value] of Object.entries(params))
      if (value != null && value !== "") url.searchParams.set(key, String(value));
    const response = await fetchImpl(url, {
      headers: { Authorization: "Bearer " + token }, signal: AbortSignal.timeout(30_000),
    });
    if (response.status === 429)
      throw new Error(`Slack ${method} rate limited; retry after ${response.headers.get("retry-after") ?? "the Slack backoff interval"} seconds.`);
    if (!response.ok) throw new Error(`Slack ${method} HTTP ${response.status}`);
    const data = await response.json();
    if (!data.ok) throw new Error(`Slack ${method} failed: ${data.error || "unknown_error"}${data.needed ? " (needed: " + data.needed + ")" : ""}`);
    return data;
  }

  async function request(method: string, params: Params = {}, channel = String(params.channel ?? "")) {
    const prior = preferred.get(channel);
    let last: unknown;
    for (const token of prior ? new Set([prior, ...bots]) : bots) {
      try {
        const data = await read(token, method, params);
        if (channel) preferred.set(channel, token);
        return { data, token };
      } catch (error) {
        if (!fallback?.(error)) throw error;
        last = error;
      }
    }
    throw last;
  }

  async function listMemberChannels() {
    if (cache && cache.until > Date.now()) return cache.channels;
    const byId = new Map<string, Channel>();
    let success = false, failure: unknown;
    for (const token of bots) {
      const seen = new Set<string>();
      let cursor = "";
      try {
        do {
          if (seen.has(cursor)) throw new Error("Repeated Slack cursor.");
          seen.add(cursor);
          const page = await read(token, "users.conversations", {
            types: "public_channel,private_channel", exclude_archived: true, limit: 200, cursor,
          });
          for (const ch of page.channels ?? []) {
            if (excluded?.has(ch.id) || byId.has(ch.id)) continue;
            if (!preferred.has(ch.id)) preferred.set(ch.id, token);
            byId.set(ch.id, { id: ch.id, name: ch.name, isPrivate: Boolean(ch.is_private),
              numMembers: ch.num_members ?? null, topic: ch.topic?.value ?? "", purpose: ch.purpose?.value ?? "" });
          }
          cursor = page.response_metadata?.next_cursor || "";
        } while (cursor);
        success = true;
      } catch (error) {
        if (!fallback?.(error)) throw error;
        failure = error;
      }
    }
    if (!success) throw failure;
    const channels = [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));
    cache = { until: Date.now() + 120_000, channels };
    return channels;
  }

  async function resolveChannelId(input: string) {
    const raw = input.trim();
    if (/^[CGD][A-Z0-9]{8,}$/.test(raw)) return raw;
    const name = raw.replace(/^#/, "").toLowerCase();
    const channel = (await listMemberChannels()).find(item => item.name.toLowerCase() === name);
    if (!channel) throw new Error(`Channel "${raw}" not found among bot memberships.`);
    return channel.id;
  }

  async function resolveUserName(id?: string) {
    if (!id) return null;
    if (!names.has(id)) {
      try {
        const { user } = await read(bots[0], "users.info", { user: id });
        names.set(id, user?.profile?.display_name || user?.real_name || user?.name || id);
      } catch { return id; }
    }
    return names.get(id);
  }
  return { excluded, read, request, listMemberChannels, resolveChannelId, resolveUserName };
}
