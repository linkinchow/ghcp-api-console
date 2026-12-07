import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DEFAULT_ENTERPRISE_ID, defaultApiBaseUrls, type EnterpriseId } from '@ghcp/shared';

// Claude Code auto mode in caller-lease mode: the safeguards classifier call is an extra Copilot request made
// with the leased member's credential against the member's enterprise endpoint, inside the same lease.
Object.assign(process.env, {
  DOTENV_CONFIG_PATH: join(tmpdir(), `missing-safeguards-pool-${randomUUID()}`),
  STORAGE_DRIVER: 'sqlite', DB_PATH: ':memory:', ACCOUNT_ROUTING_MODE: 'caller-lease',
  POOL_ACCOUNT_EMAIL_DOMAIN: 'pool.default.test', POOL_WARMUP_MODEL: 'claude-test-5-2', READY_IDLE_TARGET: '5',
  POOL_MAX_ACCOUNTS: '10', API_KEY: 'safeguards-pool-key', INTERNAL_API_TOKEN: 'safeguards-pool-internal',
  PROXY_ERROR_DIAGNOSTICS_ENABLED: 'false', PROXY_SAFEGUARDS_MODE: 'classifier',
});
const fixture = await import('../testing/enterpriseFixture.js');
const installed = fixture.installEnterpriseFixture();
const { config } = await import('../config.js');
const { buildApp } = await import('../server.js');
const { getUserPool, stopUserPool } = await import('../userPool/runtime.js');
const { UserPoolStore } = await import('../userPool/store.js');
const { closeStorage } = await import('../db/connection.js');
const { importCopilotOauthToken } = await import('../db/accountsRepo.js');
const { listRequestStats } = await import('../db/requestStatsRepo.js');

const GHE = fixture.GHE_ENTERPRISE_ID;
const GHE_COPILOT = fixture.GHE_ENDPOINTS.copilotApiBaseUrl;
const GITHUB_COPILOT = defaultApiBaseUrls({ baseUrl: '', isGheCom: false }).copilotApi;
const MODEL = 'claude-test-5.2';
const CLASSIFIER_MODEL = 'claude-haiku-4.5';
const SAFEGUARDS = [{ type: 'dangerous_tool_use', classifier_context: { permission_mode: 'auto', live_cwd: '/workspace' } }];

interface UpstreamCall {
  origin: string;
  path: string;
  token: string | null;
  headers: Headers;
  body?: Record<string, unknown>;
}

const upstream: UpstreamCall[] = [];
let respond: (call: UpstreamCall, signal?: AbortSignal | null) => Response | Promise<Response> = defaultRespond;
let onMainCall: () => void = () => undefined;
const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(String(input));
  if (url.hostname === '127.0.0.1') return originalFetch(input, init);
  const headers = new Headers(init?.headers);
  const call: UpstreamCall = {
    origin: url.origin,
    path: url.pathname,
    token: headers.get('authorization'),
    headers,
    body: typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined,
  };
  upstream.push(call);
  if (url.pathname === '/models') {
    return Response.json({ data: [
      { id: MODEL, supported_endpoints: ['/v1/messages'] },
      { id: CLASSIFIER_MODEL, supported_endpoints: ['/v1/messages'] },
    ] });
  }
  assert.equal(url.pathname, '/v1/messages');
  if (call.body?.model !== CLASSIFIER_MODEL) onMainCall();
  return respond(call, init?.signal);
};

const server = buildApp().listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const pool = await getUserPool();
assert.ok(pool instanceof UserPoolStore);
const store = pool;
const policy = store.enterprisePolicies().find((row) => row.id === GHE)!;
store.updateEnterprisePolicy(GHE, policy.policyVersion, { state: 'active' });
let callerSeed = 0;

test.afterEach(() => {
  upstream.length = 0;
  respond = defaultRespond;
  onMainCall = () => undefined;
});

test.after(async () => {
  globalThis.fetch = originalFetch;
  server.closeAllConnections();
  server.close();
  await stopUserPool();
  await closeStorage();
  installed.restore();
});

function defaultRespond(call: UpstreamCall): Response {
  if (call.body?.model === CLASSIFIER_MODEL) return classifierVerdicts({ toolu_ls: { outcome: 'not_flagged' } });
  if (call.body?.stream === true) {
    return new Response([
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg","model":"claude-test-5.2","usage":{"input_tokens":5}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_ls","name":"Bash","input":{}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"command\\":\\"ls\\"}"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":3}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join(''), { headers: { 'Content-Type': 'text/event-stream' } });
  }
  return Response.json({
    id: 'msg', type: 'message', role: 'assistant', model: MODEL, stop_reason: 'tool_use',
    content: [{ type: 'tool_use', id: 'toolu_ls', name: 'Bash', input: { command: 'ls' } }],
    usage: { input_tokens: 5, output_tokens: 3 },
  });
}

function classifierVerdicts(verdicts: Record<string, unknown>): Response {
  return Response.json({
    type: 'message', role: 'assistant', model: CLASSIFIER_MODEL, stop_reason: 'end_turn',
    content: [{ type: 'text', text: JSON.stringify({ verdicts }) }],
    usage: { input_tokens: 40, output_tokens: 7 },
  });
}

async function readyMember(enterpriseId: EnterpriseId): Promise<string> {
  const member = store.reserve([enterpriseId]);
  assert.ok(member);
  const { identity } = member;
  const token = `${enterpriseId}-${identity}-token`;
  await importCopilotOauthToken({ enterpriseId, identity, ssoUser: identity, ghLogin: identity, copilotOauthToken: token });
  store.update(identity, { state: 'ready', stage: 'ready', verified_at: store.now() });
  return identity;
}

function newCaller(): string {
  callerSeed++;
  return `sha256:${callerSeed.toString(16).padStart(64, '0')}`;
}

async function message(caller: string, extra: Record<string, unknown> = {}): Promise<Response> {
  return originalFetch(`${base}/v1/messages`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer safeguards-pool-key',
      'X-User-Identity': caller,
      'Content-Type': 'application/json',
      'X-Claude-Code-Session-Id': 'cc-session-1',
    },
    body: JSON.stringify({
      model: 'claude-test-5-2', max_tokens: 64, safeguards: SAFEGUARDS,
      messages: [{ role: 'user', content: 'List the files' }], ...extra,
    }),
  });
}

async function leaseOf(caller: string) {
  for (let i = 0; i < 100; i++) {
    const lease = [...store.leases(GHE), ...store.leases(DEFAULT_ENTERPRISE_ID)].find((row) => row.caller_id === caller);
    if (lease && lease.active_requests === 0) return lease;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail('lease did not settle');
}

function inferenceCalls(): { main: UpstreamCall[]; classifier: UpstreamCall[] } {
  const inference = upstream.filter((call) => call.path === '/v1/messages');
  return {
    main: inference.filter((call) => call.body?.model !== CLASSIFIER_MODEL),
    classifier: inference.filter((call) => call.body?.model === CLASSIFIER_MODEL),
  };
}

function sseDeltaResults(text: string): unknown {
  const delta = text.split('\n\n').find((event) => event.includes('"type":"message_delta"'));
  assert.ok(delta, text);
  return JSON.parse(delta.split('\n').find((line) => line.startsWith('data: '))!.slice(6)).delta.safeguard_results;
}

test('non-streaming: each classifier call uses the leased member credential and enterprise endpoint', async () => {
  const members = new Map<string, { enterpriseId: EnterpriseId; origin: string }>([
    [await readyMember(GHE), { enterpriseId: GHE, origin: GHE_COPILOT }],
    [await readyMember(DEFAULT_ENTERPRISE_ID), { enterpriseId: DEFAULT_ENTERPRISE_ID, origin: GITHUB_COPILOT }],
  ]);
  const served = new Set<EnterpriseId>();
  for (let i = 0; i < 2; i++) {
    upstream.length = 0;
    const caller = newCaller();
    const response = await message(caller);
    assert.equal(response.status, 200);
    const body = await response.json() as { model: string; safeguard_results: unknown };
    assert.equal(body.model, 'claude-test-5-2');
    assert.deepEqual(body.safeguard_results, [{
      type: 'dangerous_tool_use',
      status: { type: 'available', tool_uses: { toolu_ls: { type: 'evaluated', outcome: 'not_flagged' } } },
    }]);

    const lease = await leaseOf(caller);
    const member = members.get(lease.member_identity);
    assert.ok(member, 'the caller is served by one of the two members');
    served.add(member.enterpriseId);
    const { main, classifier } = inferenceCalls();
    assert.equal(main.length, 1);
    assert.equal(classifier.length, 1);
    // Every call of this request, the classifier included, stays on the lease's enterprise and member credential.
    assert.ok(upstream.every((call) => call.origin === member.origin), upstream.map((call) => call.origin).join(','));
    assert.ok(upstream.every((call) => call.token === `Bearer ${member.enterpriseId}-${lease.member_identity}-token`));
    assert.equal('safeguards' in main[0]!.body!, false);
    assert.equal(classifier[0]!.headers.get('x-interaction-id'), main[0]!.headers.get('x-interaction-id'));
    assert.equal(classifier[0]!.headers.get('x-interaction-type'), 'conversation-background');
    assert.equal(classifier[0]!.headers.get('x-initiator'), 'agent');

    assert.equal(lease.phase, 'active');
    const stats = (await listRequestStats(member.enterpriseId, lease.member_identity, 10))
      .filter((stat) => stat.leaseId === lease.lease_id);
    assert.deepEqual(stats.map((stat) => stat.model).sort(), ['claude-haiku-4-5', 'claude-test-5-2']);
    assert.ok(stats.every((stat) => stat.success && stat.callerId === caller && stat.path === '/v1/messages'));
    const classifierStat = stats.find((stat) => stat.model === 'claude-haiku-4-5')!;
    assert.equal(classifierStat.inputTokens, 40);
    assert.equal(classifierStat.outputTokens, 7);
    const otherEnterprise = member.enterpriseId === GHE ? DEFAULT_ENTERPRISE_ID : GHE;
    assert.deepEqual(await listRequestStats(otherEnterprise, lease.member_identity, 10), []);
  }
  assert.deepEqual([...served].sort(), [DEFAULT_ENTERPRISE_ID, GHE].sort());
});

test('streaming: message_stop stays after the injected results and still promotes the lease', async () => {
  const member = await readyMember(GHE);
  const caller = newCaller();
  const response = await message(caller, { stream: true });
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.deepEqual(sseDeltaResults(text), [{
    type: 'dangerous_tool_use',
    status: { type: 'available', tool_uses: { toolu_ls: { type: 'evaluated', outcome: 'not_flagged' } } },
  }]);
  assert.ok(text.indexOf('"message_stop"') > text.indexOf('"safeguard_results"'));
  assert.match(text, /"model":"claude-test-5-2"/);
  assert.ok(upstream.every((call) => call.origin === GHE_COPILOT && call.token === `Bearer ${GHE}-${member}-token`));
  assert.equal(inferenceCalls().classifier.length, 1);
  assert.equal((await leaseOf(caller)).phase, 'active');
});

test('a lease lost before classification fails closed without calling Copilot', async () => {
  await readyMember(GHE);
  const caller = newCaller();
  const heartbeat = store.heartbeat;
  let fenced = false;
  onMainCall = () => { fenced = true; };
  store.heartbeat = (held) => !fenced && heartbeat.call(store, held);
  try {
    const response = await message(caller);
    assert.equal(response.status, 200);
    const body = await response.json() as { safeguard_results: unknown };
    assert.deepEqual(body.safeguard_results, [{
      type: 'dangerous_tool_use',
      status: { type: 'available', tool_uses: { toolu_ls: { type: 'unavailable', reason: 'error' } } },
    }]);
  } finally {
    store.heartbeat = heartbeat;
  }
  assert.equal(inferenceCalls().classifier.length, 0);
  assert.equal(upstream.filter((call) => call.path === '/models').length, 1, 'only the main request resolved its model');
});

test('a classifier 429 cools the leased member like the main request does and fails closed', async () => {
  const member = await readyMember(GHE);
  const caller = newCaller();
  const cool = store.cool;
  const cooled: Array<{ identity: string; seconds: number; lease?: string }> = [];
  store.cool = (identity, seconds, held) => {
    cooled.push({ identity, seconds, lease: held?.lease_id });
    return cool.call(store, identity, seconds, held);
  };
  respond = (call) => call.body?.model === CLASSIFIER_MODEL
    ? Response.json({ error: { message: 'rate limited' } }, { status: 429, headers: { 'Retry-After': '42' } })
    : defaultRespond(call);
  try {
    const response = await message(caller);
    assert.equal(response.status, 200);
    const body = await response.json() as { safeguard_results: unknown };
    assert.deepEqual(body.safeguard_results, [{
      type: 'dangerous_tool_use',
      status: { type: 'available', tool_uses: { toolu_ls: { type: 'unavailable', reason: 'error' } } },
    }]);
  } finally {
    store.cool = cool;
  }
  const lease = await leaseOf(caller);
  assert.deepEqual(cooled, [{ identity: member, seconds: 42, lease: lease.lease_id }]);
  const stats = (await listRequestStats(GHE, member, 10)).filter((stat) => stat.leaseId === lease.lease_id);
  const classifierStat = stats.find((stat) => stat.model === 'claude-haiku-4-5');
  assert.ok(classifierStat);
  assert.equal(classifierStat.success, false);
  assert.match(classifierStat.failureReason ?? '', /429/);
});

test('the classifier timeout aborts the call and the lease is still released', async () => {
  await readyMember(GHE);
  const caller = newCaller();
  const original = config.safeguardsTimeoutSeconds;
  config.safeguardsTimeoutSeconds = 1;
  let aborted = false;
  respond = (call, signal) => call.body?.model === CLASSIFIER_MODEL
    ? new Promise<Response>((_resolve, reject) => {
      signal?.addEventListener('abort', () => { aborted = true; reject(signal.reason); }, { once: true });
    })
    : defaultRespond(call);
  try {
    const response = await message(caller, { stream: true });
    assert.equal(response.status, 200);
    assert.deepEqual(sseDeltaResults(await response.text()), [{
      type: 'dangerous_tool_use',
      status: { type: 'available', tool_uses: { toolu_ls: { type: 'unavailable', reason: 'timeout' } } },
    }]);
  } finally {
    config.safeguardsTimeoutSeconds = original;
  }
  assert.equal(aborted, true);
  const lease = await leaseOf(caller);
  assert.equal(lease.active_requests, 0);
});
