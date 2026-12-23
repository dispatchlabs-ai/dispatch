import { getSupportedThinkingLevels } from '@earendil-works/pi-ai/models';
import { googleProvider } from '@earendil-works/pi-ai/providers/google';
import { stream as piStream } from '@earendil-works/pi-ai/api/pi-messages';
import { AssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream';
import { Agent, Dispatcher1Wrapper } from 'undici';
import { gatewayUsageHeader } from './gateway-usage.js';
import { withPrivateProviderErrors } from './private-provider-errors.js';
export { enableGatewayUsage, toolUsageContext, usageWork } from './gateway-usage.js';

// Native fetch's dispatcher interface changed in Undici 8. Use the fixed
// connection pool for gateway POSTs, including on Node's older fetch interface.
const gatewayPool = new Agent();
const gatewayDispatcher = parseInt(process.versions.undici ?? '0', 10) >= 8
  ? gatewayPool : new Dispatcher1Wrapper(gatewayPool);

export type ModelChoice = { provider: string; providerName: string; id: string; name: string; levels: string[]; images?: boolean; hidden?: boolean };
export type GatewayAliases = Record<string, string | { target: string; hidden?: boolean }>;
export type GatewayAuthorization = (options?: { forceRefresh?: boolean; signal?: AbortSignal }) => Promise<string>;
export type UnavailableGatewayAlias = { alias: string; target: string; reason: string };
export type GatewayCatalogReport = {
  connections: string[];
  providers: string[];
  availableAliases: string[];
  unavailableAliases: UnavailableGatewayAlias[];
};

const unavailableAliasesByModels = new WeakMap<object, Map<string, UnavailableGatewayAlias>>();

/** Look up why a gateway alias was skipped during refreshGatewayModels on this Models instance. */
export function unavailableGatewayAlias(models: object | undefined, alias: string): UnavailableGatewayAlias | undefined {
  return models ? unavailableAliasesByModels.get(models)?.get(alias) : undefined;
}

/** Return all gateway aliases that were unavailable during the latest refreshGatewayModels on this Models instance. */
export function unavailableGatewayAliases(models: object | undefined): UnavailableGatewayAlias[] {
  return models ? [...(unavailableAliasesByModels.get(models)?.values() ?? [])] : [];
}

const filtered = (options: any) => Object.fromEntries(Object.entries(options ?? {}).filter(([key, value]) =>
  value !== undefined && !['model','toolExecution','apiKey','headers','env','signal','fetch','onPayload','onResponse','onProviderStreamEvent','identity','telemetry','telemetryContext','transformHeaders'].includes(key)));

/** The inference routes that workers and fleet hosts may relay with coordinator credentials. */
export function gatewayProxyPath(method: string | undefined, path: string): string | undefined {
  if (method === 'GET' && path === '/v1/catalog') return path;
  if (method !== 'POST') return;
  if (path === '/v1/responses') return path;
  const connection = /^\/v1\/connections\/([a-zA-Z0-9_.:-]+)(\/messages)?$/.exec(path);
  if (connection && !['.', '..'].includes(connection[1])) {
    return '/v1/connections/' + encodeURIComponent(connection[1]) + (connection[2] ?? '');
  }
  if (/^\/v1\/connections\/[a-z0-9][a-z0-9_-]*\/v1beta\/models\/[a-zA-Z0-9][a-zA-Z0-9._-]*:streamGenerateContent\?alt=sse$/.test(path)) return path;
}

function createGatewayFetch(origin: string, key?: string | GatewayAuthorization, usage?: string): typeof fetch {
  const gatewayOrigin = new URL(origin).origin;
  return async (input, init) => {
    const signal = init?.signal !== undefined ? init.signal : input instanceof Request ? input.signal : undefined;
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin !== gatewayOrigin || !url.pathname.startsWith('/v1/')) throw new Error('Gateway transport cannot access another origin or API path.');
    const send = async (forceRefresh: boolean) => {
      request.signal.throwIfAborted();
      const token = typeof key === 'function' ? await key({ forceRefresh, signal: request.signal }) : key;
      request.signal.throwIfAborted();
      if (typeof key === 'function' && !token) throw new Error('Gateway authorization returned an empty token.');
      const headers = new Headers(request.headers);
      headers.delete('x-goog-api-key');
      headers.delete('x-dispatch-usage');
      if (usage) headers.set('x-dispatch-usage', usage);
      if (token) headers.set('authorization', `Bearer ${token}`);
      const transport = { headers, redirect: 'error' as const, signal, dispatcher: gatewayDispatcher };
      return fetch(request.clone(), transport);
    };
    const response = await send(false);
    // Gateway authentication failures precede admission; never replay accepted work.
    if (response.status !== 401 || typeof key !== 'function') return response;
    await response.body?.cancel();
    return send(true);
  };
}

type GatewayBinding = { provider: string; connection: any; name: string; group?: string; hidden?: boolean };

function resolveGatewayCatalog(catalog: any, aliases: GatewayAliases) {
  if (catalog?.version !== 1 || !Array.isArray(catalog.connections)) throw new Error('Unsupported gateway catalog.');
  const targetOf = (value: GatewayAliases[string]) => typeof value === 'string' ? value : value.target;
  const groups = new Set(Object.values(aliases).map(targetOf).filter(target => target.startsWith('provider:')).map(target => target.slice(9)));
  const bindings: GatewayBinding[] =
    catalog.connections.filter((c: any) => !Object.hasOwn(aliases, c.id) && !groups.has(c.provider))
      .map((connection: any) => ({ provider: connection.id, connection, name: connection.name }));
  const availableAliases: string[] = [];
  const unavailableAliases: UnavailableGatewayAlias[] = [];
  for (const [provider, value] of Object.entries(aliases)) {
    const target = targetOf(value), hidden = typeof value !== 'string' && value.hidden === true;
    if (target.startsWith('provider:')) {
      const group = target.slice(9);
      const members = catalog.connections.filter((c: any) => c.provider === group);
      if (!members.length) {
        unavailableAliases.push({ alias: provider, target, reason: `Model alias ${provider} requires gateway provider ${group}.` });
        continue;
      }
      const models = [...new Map<string, any>(members.flatMap((c: any) => c.models
        .filter((model: any) => !model.type || model.type === 'chat')
        .map((model: any) => [model.id, group === 'google' ? { ...model, provider: c.id } : model]))).values()];
      bindings.push({ provider, group, hidden, connection: { models }, name: hidden ? `${provider} (earlier selection)` : `${group} pool` });
      availableAliases.push(provider);
      continue;
    }
    const connection = catalog.connections.find((c: any) => c.id === target);
    if (!connection) {
      unavailableAliases.push({ alias: provider, target, reason: `Model alias ${provider} requires gateway connection ${target}.` });
      continue;
    }
    bindings.push({ provider, connection, hidden, name: `${provider} via ${connection.name}` });
    availableAliases.push(provider);
  }
  const connections = catalog.connections.map((c: any) => String(c.id));
  const providers = [...new Set<string>(catalog.connections.map((c: any) => String(c.provider)))];
  return { bindings, connections, providers, availableAliases, unavailableAliases };
}

/** Fetch the caller's visible gateway catalog and report which configured aliases resolve. */
export async function inspectGatewayCatalog(
  origin: string,
  key?: string | GatewayAuthorization,
  aliases: GatewayAliases = {},
  options: { signal?: AbortSignal } = {},
): Promise<GatewayCatalogReport> {
  const authorizedFetch = createGatewayFetch(origin, key);
  const response = await authorizedFetch(`${origin}/v1/catalog`, { signal: options.signal });
  if (!response.ok) throw new Error(`Model access: HTTP ${response.status}`);
  const catalog = await response.json();
  const { connections, providers, availableAliases, unavailableAliases } = resolveGatewayCatalog(catalog, aliases);
  return { connections, providers, availableAliases, unavailableAliases };
}

export async function refreshGatewayModels(
  origin: string,
  models: any,
  key?: string | GatewayAuthorization,
  aliases: GatewayAliases = {},
  options: { signal?: AbortSignal; strictAliases?: boolean } = {},
): Promise<ModelChoice[]> {
  const authorizedFetch = createGatewayFetch(origin, key);
  const response = await authorizedFetch(`${origin}/v1/catalog`, { signal: options.signal });
  if (!response.ok) throw new Error(`Model access: HTTP ${response.status}`);
  const catalog = await response.json();
  const { bindings, unavailableAliases } = resolveGatewayCatalog(catalog, aliases);
  if (options.strictAliases && unavailableAliases.length) {
    throw new Error(unavailableAliases[0]!.reason);
  }
  if (models && typeof models === 'object') {
    if (unavailableAliases.length) {
      unavailableAliasesByModels.set(models, new Map(unavailableAliases.map(item => [item.alias, item])));
    } else {
      unavailableAliasesByModels.delete(models);
    }
  }
  const loopback = new URL(origin).hostname === "127.0.0.1";
  const result: ModelChoice[] = [];
  for (const { provider, connection, name, group, hidden } of bindings) {
    const google = (connection.provider ?? group) === 'google' ? googleProvider() : undefined;
    const choices = connection.models.filter((m: any) => !m.type || m.type === 'chat').map((m: any) => {
      if (!google) return { ...m, provider };
      // The gateway determines visibility and pricing. Pi owns model capabilities and wire format.
      const native = google.getModels().find(candidate => candidate.id === m.id);
      const id = group ? m.provider : connection.id;
      return { ...(native ?? m), provider, cost: m.cost ?? native?.cost, baseUrl: `${origin}/v1/connections/${encodeURIComponent(id)}/v1beta` };
    });
    result.push(...choices.map((m: any) => ({ provider, providerName: name,
      id: m.id, name: m.name ?? m.id, levels: getSupportedThinkingLevels(m), images: m.input?.includes('image') === true, ...(hidden ? { hidden } : {}) })));
    const stream = (operation: 'stream' | 'streamSimple') => (model: any, transcript: any, options: any) => {
      // Reasoning effort is not a response deadline. Let the caller and gateway
      // own cancellation so a quiet provider stream is not replayed after a guessed timeout.
      const signal = options?.signal;
      const usage = loopback ? gatewayUsageHeader(signal) : undefined;
      const transport = usage ? createGatewayFetch(origin, key, usage) : authorizedFetch;
      if (google) {
        // Pi requires a key. The transport removes this placeholder and authenticates with the gateway.
        return google[operation](model, transcript, {
          ...options, apiKey: 'gateway', fetch: transport, maxRetries: 0,
        });
      }
      const output = new AssistantMessageEventStream();
      let ended = false;
      const fail = (errorMessage: string) => {
        if (ended) return;
        ended = true;
        output.push({ type: 'error', reason: 'error', error: {
          role: 'assistant', content: [], api: model.api, provider, model: model.id,
          timestamp: Date.now(), usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: 'error', errorMessage,
        } });
      };
      void (async () => {
        let terminal: any;
        const responses = group ? await import('@earendil-works/pi-ai/api/openai-responses') : undefined;
        const upstream = responses ? (operation === 'streamSimple' ? responses.streamSimple : responses.stream)(
          { ...model, api: 'openai-responses', baseUrl: `${origin}/v1`,
            // Preserve Pi's Codex strict-schema default across the gateway's Responses transport.
            ...(model.api === 'openai-codex-responses' ? { compat: { supportsStrictMode: true, ...model.compat } } : {}),
          }, transcript, {
            ...options, signal, apiKey: typeof key === 'string' ? key : 'native-keychain',
            fetch: transport,
            onPayload: (payload: any) => ({ ...payload, model: `${group}/${model.id}` }),
          }) : piStream({ ...model, api: 'pi-messages', baseUrl: `${origin}/v1/connections/${connection.id}` }, transcript, {
          apiKey: typeof key === 'string' ? key : 'native-keychain', signal, fetch: transport,
          onPayload: () => ({ model: model.id, context: transcript, operation, options: filtered(options) }),
          onProviderStreamEvent: (event: any) => { if (event.message) terminal = event.message; },
        });
        for await (const event of upstream) {
          const message = event.type === 'done' ? event.message : event.type === 'error' ? event.error : event.partial;
          if ((event.type === 'done' || event.type === 'error') && terminal) Object.assign(message, terminal);
          message.api = model.api; message.provider = provider;
          if (event.type === 'done' || event.type === 'error') ended = true;
          output.push(event);
        }
      })().catch(error => fail(String(error)));
      return output;
    };
    models.setProvider(withPrivateProviderErrors({ id: provider, name,
      auth: { apiKey: { name: 'Gateway', resolve: async () => ({ auth: { apiKey: 'native-keychain' }, source: 'Gateway credential' }) } },
      getModels: () => choices,
      stream: stream('stream'), streamSimple: stream('streamSimple'),
    }));
  }
  return result;
}

export { awsCredentials, awsGatewayAuthorization, awsRegion, signAws, type AwsCredential } from "./aws-sigv4.js";
