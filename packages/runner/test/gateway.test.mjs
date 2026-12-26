import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { createModels } from '@earendil-works/pi-ai/models';
import { googleProvider } from '@earendil-works/pi-ai/providers/google';
import * as fc from 'fast-check';
import { refreshGatewayModels, gatewayProxyPath } from '../dist/gateway.js';

const google = googleProvider();
const catalog = google.getModels().filter(m => ['gemini-helium', 'gemini-4-neon'].includes(m.id));

function history(count) {
  const messages = [
    { role: 'system', content: '', sections: { policy: 'Keep', timer: 'Start', old: 'Obsolete' },
      toolsAdded: [{ name: 'inspect', description: 'Inspect', parameters: { type: 'object', properties: {} },
        constrainedSampling: { type: 'json_schema', strict: 'require' } }], timestamp: 1 },
    { role: 'user', content: 'Check', timestamp: 2 },
    { role: 'assistant', provider: 'team', model: 'gemini-helium', api: 'google-generative-ai',
      content: [{ type: 'toolCall', id: 'call1', name: 'inspect', arguments: {}, thoughtSignature: 'YWJj' }],
      usage: { totalTokens: 22 }, stopReason: 'toolUse', timestamp: 3 },
    { role: 'toolResult', toolCallId: 'call1', toolName: 'inspect', isError: false,
      content: [{ type: 'text', text: 'Result' }], timestamp: 4 },
  ];
  for (let i = 1; i <= count; i++) messages.push({
    role: 'system', content: '', sections: { timer: 'Time ' + i, old: null }, timestamp: 4 + i,
  });
  return { messages };
}

test('Gemini requests through the gateway match Pi and keep tool results last', async t => {
  const calls = [];
  let reject = false;
  const server = createServer(async (req, res) => {
    if (req.url === '/v1/catalog') {
      // Gateway models omit Pi's model-specific compatibility flags.
      res.end(JSON.stringify({ version: 1, connections: [{ id: 'g-one', provider: 'google',
        models: catalog.map(({ compat, ...m }) => ({ ...m, provider: 'g-one' })) }] }));
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
    if (reject) {
      res.writeHead(503, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: { code: 503, message: 'private detail', status: 'UNAVAILABLE' } }));
    }
    if (req.url.endsWith('/messages') || req.url === '/v1/responses') return res.writeHead(400).end();
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify({
      candidates: [{ content: { role: 'model', parts: [{ text: 'OK' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 15, candidatesTokenCount: 7, totalTokenCount: 22 },
    }) + '\n\n');
  });
  server.listen(0, '127.0.0.1');
  t.after(() => { server.closeAllConnections(); server.close(); });
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  for (const [provider, aliases, method, id, count] of [
    ['team', { team: 'g-one' }, 'streamSimple', 'gemini-helium', 54],
    ['g-one', {}, 'stream', 'gemini-4-neon', 1],
    ['pool', { pool: 'provider:google' }, 'streamSimple', 'gemini-4-neon', 3],
  ]) {
    const models = createModels();
    await refreshGatewayModels(origin, models, 'gateway-token', aliases);
    const native = catalog.find(m => m.id === id);
    const options = method === 'streamSimple' ? { reasoning: 'high' } : { thinking: { enabled: true, level: 'HIGH' } };
    const context = history(count);
    const baseline = google[method]({ ...native, provider, baseUrl: origin + '/native/v1beta' }, context,
      { ...options, apiKey: 'fixture', maxRetries: 0 });
    const direct = await baseline.result();
    assert.equal(direct.stopReason, 'stop', direct.errorMessage);
    const output = await models.getProvider(provider)[method](models.getModel(provider, id), context, options).result();
    assert.equal(calls.length, 2);
    const [expected, actual] = calls.splice(0);
    assert.equal(actual.url, '/v1/connections/g-one/v1beta/models/' + id + ':streamGenerateContent?alt=sse');
    assert.equal(gatewayProxyPath('POST', actual.url), actual.url);
    assert.equal(actual.headers.authorization, 'Bearer gateway-token');
    assert.equal(actual.headers['x-goog-api-key'], undefined);
    assert.equal(actual.body, expected.body);
    const body = JSON.parse(actual.body);
    assert.equal(body.systemInstruction.parts[0].text, 'Keep\n\nTime ' + count);
    assert.equal(body.contents.at(-1).parts.at(-1).functionResponse.response.output, 'Result');
    assert.equal(body.generationConfig.thinkingConfig.thinkingLevel, 'HIGH', id + ' ' + JSON.stringify(body.generationConfig));
    assert.equal(body.toolConfig.functionCallingConfig.mode, 'VALIDATED');
    assert.equal(body.contents.at(-1).parts.at(-1).functionResponse.id, 'call1');
    assert.equal(output.provider, provider);
    assert.equal(output.content[0].text, 'OK');
    assert.equal(output.usage.output, 7);
  }

  reject = true;
  const models = createModels();
  await refreshGatewayModels(origin, models, 'gateway-token');
  const failed = await models.getProvider('g-one').streamSimple(
    models.getModel('g-one', 'gemini-helium'), history(1), { maxRetries: 2 }).result();
  assert.equal(failed.stopReason, 'error');
  assert.doesNotMatch(failed.errorMessage, /private detail/);
  assert.equal(calls.length, 1, 'a failed generation must not be submitted twice');
});

test('worker and fleet inference routes accept only the intended methods, paths and query', () => {
  const geminiPath = ({ connection = 'team', model = 'gemini-3.8-flash', method = 'streamGenerateContent' } = {}) =>
    `/v1/connections/${connection}/v1beta/models/${model}:${method}?alt=sse`;
  const native = geminiPath();
  fc.assert(fc.property(fc.stringMatching(/^[a-z0-9][a-z0-9_-]{0,31}$/),
    fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/), fc.string(), (connection, model, suffix) => {
      const path = geminiPath({ connection, model });
      assert.equal(gatewayProxyPath('POST', path), path);
      assert.equal(gatewayProxyPath('POST', path + '&' + suffix), undefined);
    }), { seed: 1031 });
  for (const path of [native, '/v1/connections/team', '/v1/connections/team/messages', '/v1/responses']) {
    assert.equal(gatewayProxyPath('POST', path), path);
    assert.equal(gatewayProxyPath('GET', path), undefined);
  }
  assert.equal(gatewayProxyPath('GET', '/v1/catalog'), '/v1/catalog');
  for (const path of ['/v1/catalog', '/v1/connections/../messages', native + '&key=other',
    geminiPath({ connection: '..' }), geminiPath({ connection: '%2f' }), geminiPath({ method: 'generateContent' }),
    geminiPath({ model: 'other/model' })]) {
    assert.equal(gatewayProxyPath('POST', path), undefined, path);
  }
});
