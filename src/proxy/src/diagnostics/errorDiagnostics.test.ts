import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import express, { type Request, type Response as ExpressResponse } from 'express';
import { DEFAULT_ENTERPRISE_ID, INTERNAL_AUTH_HEADER } from '@ghcp/shared';
import { config } from '../config.js';
import { listModels, prepareCopilotRequest } from '../copilot/copilotClient.js';
import { listRequestStats } from '../db/requestStatsRepo.js';
import { pipeAndRecord, recordTokenCountFallbackFailure } from '../routes/compatible.js';
import { buildApp, captureRawRequestBody } from '../server.js';
import {
  DiagnosticBodyCapture,
  cappedBodyDto,
  createErrorDiagnosticContext,
  errorDiagnosticsStore,
  recordHttpFailure,
} from './errorDiagnostics.js';

test('writes readable headers, pretty JSON bodies, and curl commands without base64 for text', async () => {
  await withDiagnosticsStore(false, async () => {
    const rawBody = Buffer.from('{"model":"gpt-5","input":"original","token":"inbound-value"}');
    const request = fakeRequest(rawBody, [
      'Host', 'localhost:3000',
      'Content-Type', 'application/json',
      'X-Duplicate', 'first',
      'x-duplicate', 'second',
      'Authorization', 'Bearer inbound-value',
    ]);
    const context = createErrorDiagnosticContext(request, 'alice', '/responses', 'gpt-5');
    const prepared = prepareCopilotRequest(
      { identity: 'alice', accessToken: 'upstream-value', api: 'https://api.githubcopilot.com' },
      '/responses',
      { model: 'gpt-5', input: 'transformed', stream: false },
      { initiator: 'agent', interactionType: 'diagnostic-test' },
    );
    const responseBody = Buffer.from('{"error":{"message":"rate limited"}}');
    const capture = new DiagnosticBodyCapture();
    capture.add(responseBody);

    const diagnosticId = await recordHttpFailure(
      context,
      prepared,
      new Response(responseBody, { status: 429, headers: { 'Content-Type': 'application/json' } }),
      capture.result(true),
    );
    const stored = await errorDiagnosticsStore.get(diagnosticId);

    assert.ok(stored);
    assert.match(stored.content, /## Inbound request/);
    assert.match(stored.content, /Content-Type: application\/json/);
    assert.match(stored.content, /X-Duplicate: first/);
    assert.match(stored.content, /x-duplicate: second/);
    assert.match(stored.content, /"input": "original"/);
    assert.match(stored.content, /## Actual upstream request/);
    assert.match(stored.content, /^Authorization: Bearer <masked sha256:[0-9a-f]{8}>$/m);
    assert.match(stored.content, /  -H 'Authorization: Bearer <masked sha256:[0-9a-f]{8}>'/);
    assert.ok(!stored.content.includes('upstream-value'));
    assert.ok(!stored.content.includes('Bearer inbound-value'));
    assert.match(stored.content, /"token": "inbound-value"/, 'bodies stay raw when REDACT=false');
    assert.match(stored.content, /X-Request-Id: [0-9a-f-]{36}/);
    assert.match(stored.content, /"input": "transformed"/);
    assert.match(stored.content, /"message": "rate limited"/);
    assert.match(stored.content, /curl 'http:\/\/localhost:3000\/responses\?source=test'/);
    assert.match(stored.content, /curl 'https:\/\/api\.githubcopilot\.com\/responses'/);
    assert.doesNotMatch(stored.content, new RegExp(rawBody.toString('base64')));
    assert.equal(stored.redacted, false);
  });
});

test('captures compressed inbound request bytes before Express inflates JSON', async () => {
  const originalBody = Buffer.from('{"model":"gpt-5","input":"compressed"}');
  const compressedBody = gzipSync(originalBody);
  const app = express();
  app.use(captureRawRequestBody);
  app.use(express.json({ limit: '20mb' }));
  app.post('/capture', (req, res) => {
    res.json({
      parsed: req.body,
      rawBody: req.rawBody?.toString('base64'),
    });
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolveReady) => server.once('listening', resolveReady));
  try {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/capture`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Encoding': 'gzip',
      },
      body: compressedBody,
    });
    assert.equal(response.status, 200);
    const result = await response.json() as { parsed: unknown; rawBody: string };
    assert.deepEqual(result.parsed, JSON.parse(originalBody.toString()));
    assert.deepEqual(Buffer.from(result.rawBody, 'base64'), compressedBody);
  } finally {
    await closeServer(server);
  }
});

test('bounds diagnostic response capture and reports truncation metadata', () => {
  const capture = new DiagnosticBodyCapture();
  capture.add(Buffer.alloc(20 * 1024 * 1024 + 17, 1));
  const result = capture.result(true);
  assert.equal(result.byteLength, 20 * 1024 * 1024 + 17);
  assert.equal(result.buffer.byteLength, 20 * 1024 * 1024);
  assert.equal(result.truncated, true);
  assert.equal(result.complete, true);
});

test('masks every credential header and its curl rendering even when redaction is off', async () => {
  await withDiagnosticsStore(false, async () => {
    const request = fakeRequest(Buffer.from('{"model":"gpt-5"}'), [
      'Host', 'localhost:3000',
      'Content-Type', 'application/json',
      'Authorization', 'Bearer proxy-api-key-value',
      'Proxy-Authorization', 'Basic proxy-basic-value',
      'Cookie', 'session=cookie-value',
      'X-Api-Key', 'x-api-key-value',
      'api-key', 'azure-api-key-value',
      'X-Ratelimit-Remaining-Tokens', '42',
    ]);
    const context = createErrorDiagnosticContext(request, 'alice', '/responses', 'gpt-5');
    const prepared = prepareCopilotRequest(
      { identity: 'alice', accessToken: 'gho_upstream-oauth-value', api: 'https://api.githubcopilot.com' },
      '/responses',
      { model: 'gpt-5' },
    );
    const diagnosticId = await recordHttpFailure(
      context,
      prepared,
      new Response('{"error":"boom"}', {
        status: 500,
        headers: { 'Content-Type': 'application/json', 'Set-Cookie': 'upstream=set-cookie-value' },
      }),
      undefined,
    );
    const stored = await errorDiagnosticsStore.get(diagnosticId);

    assert.ok(stored);
    for (const secret of [
      'proxy-api-key-value', 'proxy-basic-value', 'cookie-value', 'x-api-key-value',
      'azure-api-key-value', 'gho_upstream-oauth-value', 'set-cookie-value',
    ]) {
      assert.ok(!stored.content.includes(secret), `${secret} must not be stored`);
    }
    assert.match(stored.content, /^Proxy-Authorization: Basic <masked sha256:[0-9a-f]{8}>$/m);
    assert.match(stored.content, /^X-Api-Key: <masked sha256:[0-9a-f]{8}>$/m);
    assert.match(stored.content, /^set-cookie: <masked sha256:[0-9a-f]{8}>$/m);
    assert.match(stored.content, /^X-Ratelimit-Remaining-Tokens: 42$/m, 'non-credential headers stay readable');
    assert.match(stored.content, /  -H 'Cookie: <masked sha256:[0-9a-f]{8}>'/);
  });
});

test('caps stored body bytes with a head and tail around a truncation marker', async () => {
  const originalLimit = config.errorDiagnosticsMaxBodyBytes;
  config.errorDiagnosticsMaxBodyBytes = 1024;
  try {
    await withDiagnosticsStore(false, async () => {
      const largeBody = Buffer.from(JSON.stringify({ model: 'gpt-5', input: `HEAD-MARK${'x'.repeat(8000)}TAIL-MARK` }));
      const request = fakeRequest(largeBody);
      const context = createErrorDiagnosticContext(request, 'alice', '/responses', 'gpt-5');
      const prepared = prepareCopilotRequest(
        { identity: 'alice', accessToken: 'upstream-value', api: 'https://api.githubcopilot.com' },
        '/responses',
        JSON.parse(largeBody.toString()) as Record<string, unknown>,
      );
      const responseBody = Buffer.from(`{"error":"${'y'.repeat(3000)}"}`);
      const capture = new DiagnosticBodyCapture();
      capture.add(responseBody);
      const diagnosticId = await recordHttpFailure(
        context,
        prepared,
        new Response(responseBody, { status: 400, headers: { 'Content-Type': 'application/json' } }),
        capture.result(true),
      );
      const stored = await errorDiagnosticsStore.get(diagnosticId);

      assert.ok(stored);
      assert.equal(stored.inboundRequestBodyBytes, largeBody.byteLength);
      assert.equal(stored.upstreamResponseBodyBytes, responseBody.byteLength);
      assert.match(stored.content, new RegExp(`observedBytes=${largeBody.byteLength}, storedBytes=1024, complete=true, truncated=true`));
      assert.match(stored.content, new RegExp(`observedBytes=${responseBody.byteLength}, storedBytes=1024, complete=true, truncated=true`));
      assert.match(stored.content, /<<<<< GHCP DIAGNOSTIC BODY TRUNCATED: kept first 512 and last 512 bytes, omitted \d+ bytes in between/);
      assert.match(stored.content, /HEAD-MARK/);
      assert.match(stored.content, /TAIL-MARK/);
      assert.match(stored.content, /# Body omitted: the stored copy is truncated \(1024 of \d+ bytes kept\)/);
      assert.ok(Buffer.byteLength(stored.content) < 8 * 1024, 'record stays small');
    });
  } finally {
    config.errorDiagnosticsMaxBodyBytes = originalLimit;
  }
});

test('body cap keeps UTF-8 characters whole and supports base64 and disabled caps', () => {
  const text = Buffer.from(`${'中'.repeat(100)}`);
  const capped = cappedBodyDto(text, 'utf8', text.byteLength, true, false, 100);
  assert.equal(capped.truncated, true);
  assert.ok(capped.capturedByteLength <= 100);
  assert.ok(!capped.data?.includes('�'), 'no broken multi-byte characters');
  assert.equal(capped.byteLength, 300);

  const binary = Buffer.alloc(4096, 7);
  const cappedBinary = cappedBodyDto(binary, 'base64', binary.byteLength, true, false, 1024);
  assert.equal(cappedBinary.encoding, 'base64');
  assert.equal(cappedBinary.capturedByteLength, 1024);
  assert.match(cappedBinary.data ?? '', /GHCP DIAGNOSTIC BODY TRUNCATED/);

  const uncapped = cappedBodyDto(binary, 'base64', binary.byteLength, true, false, 0);
  assert.equal(uncapped.truncated, false);
  assert.equal(uncapped.capturedByteLength, binary.byteLength);
});

test('redacts sensitive JSON and headers in the readable log', async () => {
  await withDiagnosticsStore(true, async () => {
    const request = fakeRequest(
      Buffer.from('{"password":"secret-value","nested":{"accessToken":"nested-value","safe":"visible"}}'),
      ['Content-Type', 'application/json', 'Authorization', 'Bearer inbound-value'],
    );
    const context = createErrorDiagnosticContext(request, 'alice', '/responses', 'gpt-5');
    const prepared = prepareCopilotRequest(
      { identity: 'alice', accessToken: 'upstream-value', api: 'https://api.githubcopilot.com' },
      '/responses',
      { model: 'gpt-5', apiToken: 'body-value', nested: { cookie: 'cookie-value', safe: 'visible' } },
    );
    const responseBody = Buffer.from('plain text containing private content');
    const capture = new DiagnosticBodyCapture();
    capture.add(responseBody);
    const diagnosticId = await recordHttpFailure(
      context,
      prepared,
      new Response(responseBody, { status: 500, headers: { 'Content-Type': 'text/plain' } }),
      capture.result(true),
    );
    const stored = await errorDiagnosticsStore.get(diagnosticId);

    assert.ok(stored);
    assert.match(stored.content, /Authorization: <redacted>/);
    assert.match(stored.content, /"password": "<redacted>"/);
    assert.match(stored.content, /"accessToken": "<redacted>"/);
    assert.match(stored.content, /"apiToken": "<redacted>"/);
    assert.match(stored.content, /"cookie": "<redacted>"/);
    assert.doesNotMatch(stored.content, /secret-value|nested-value|body-value|cookie-value/);
    assert.match(stored.content, /Body unavailable because non-JSON content cannot be safely redacted/);
    assert.equal(stored.redacted, true);
  });
});

for (const redacted of [false, true]) {
  test(`elides large base64 images from inbound and upstream request bodies (redacted=${redacted})`, async () => {
    await withDiagnosticsStore(redacted, async () => {
      const imageBytes = Buffer.from(Array.from({ length: 6 * 1024 }, (_, index) => index % 251));
      const imageBase64 = imageBytes.toString('base64');
      const imageDigest = createHash('sha256').update(imageBytes).digest('hex').slice(0, 16);
      const smallDataUrl = `data:image/gif;base64,${Buffer.from('tiny image').toString('base64')}`;
      const rawBody = Buffer.from(JSON.stringify({
        model: 'claude-sonnet',
        api_token: 'inbound-secret',
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: 'describe this image' },
            { type: 'image_url', image_url: { url: `data:image/png;base64,${imageBase64}` } },
            { type: 'image_url', image_url: { url: smallDataUrl } },
          ],
        }],
      }));
      const context = createErrorDiagnosticContext(fakeRequest(rawBody), 'alice', '/chat/completions', 'claude-sonnet');
      const prepared = prepareCopilotRequest(
        { identity: 'alice', accessToken: 'upstream-value', api: 'https://api.githubcopilot.com' },
        '/v1/messages',
        {
          model: 'claude-sonnet',
          max_tokens: 64,
          messages: [{
            role: 'user',
            content: [
              { type: 'text', text: 'describe this image' },
              { type: 'image', source: { type: 'base64', media_type: 'image/png', data: imageBase64 } },
            ],
          }],
        },
      );

      const diagnosticId = await recordHttpFailure(context, prepared, new Response(null, { status: 400 }));
      const stored = await errorDiagnosticsStore.get(diagnosticId);

      assert.ok(stored);
      assert.equal(stored.content.includes(imageBase64), false);
      const fingerprint = `image/png, ${imageBytes.byteLength} bytes, sha256=${imageDigest}`;
      assert.ok(stored.content.includes(`"url": "[elided base64 data URL: ${fingerprint}]"`));
      assert.ok(stored.content.includes(`"data": "[elided base64: ${fingerprint}]"`));
      assert.ok(stored.content.includes(`"url": "${smallDataUrl}"`));
      assert.match(stored.content, /"text": "describe this image"/);
      assert.match(stored.content, /"media_type": "image\/png"/);
      assert.equal(stored.content.includes('inbound-secret'), !redacted);
      assert.ok(stored.content.includes(`observedBytes=${rawBody.byteLength}`));
      assert.equal(stored.inboundRequestBodyBytes, rawBody.byteLength);
      assert.equal(stored.upstreamRequestBodyBytes, Buffer.byteLength(prepared.body ?? ''));
    });
  });
}

test('admin API lists, reads, downloads, clears, and reports disabled diagnostics', async () => {
  await withDiagnosticsStore(false, async () => {
    const originalToken = config.internalApiToken;
    config.internalApiToken = `diagnostics-test-${randomUUID()}`;
    const context = createErrorDiagnosticContext(fakeRequest(Buffer.from('{}')), 'admin-test', '/responses', 'gpt-5');
    const prepared = prepareCopilotRequest(
      { identity: 'admin-test', accessToken: 'upstream-value', api: 'https://api.githubcopilot.com' },
      '/responses',
      { model: 'gpt-5' },
    );
    const diagnosticId = await recordHttpFailure(context, prepared, new Response(null, { status: 503 }));
    const server = buildApp().listen(0, '127.0.0.1');
    await new Promise<void>((resolveReady) => server.once('listening', resolveReady));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const headers = { [INTERNAL_AUTH_HEADER]: config.internalApiToken };

    try {
      const listResponse = await fetch(`${baseUrl}/api/error-diagnostics`, { headers });
      assert.equal(listResponse.status, 200);
      const list = await listResponse.json() as { enabled: boolean; total: number };
      assert.equal(list.enabled, true);
      assert.equal(list.total, 1);

      const detailResponse = await fetch(`${baseUrl}/api/error-diagnostics/${diagnosticId}`, { headers });
      assert.equal(detailResponse.status, 200);
      const detail = await detailResponse.json() as { id: string; content: string };
      assert.equal(detail.id, diagnosticId);
      assert.match(detail.content, /## Inbound request/);

      const downloadResponse = await fetch(`${baseUrl}/api/error-diagnostics/${diagnosticId}/download`, { headers });
      assert.equal(downloadResponse.status, 200);
      assert.match(downloadResponse.headers.get('content-type') ?? '', /^text\/plain/);
      assert.match(downloadResponse.headers.get('content-disposition') ?? '', new RegExp(`${diagnosticId}\\.log`));
      assert.match(await downloadResponse.text(), /## Actual upstream request/);

      assert.equal((await fetch(`${baseUrl}/api/error-diagnostics/not-an-id`, { headers })).status, 404);
      assert.equal((await fetch(`${baseUrl}/api/error-diagnostics`, {
        method: 'DELETE',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirm: true }),
      })).status, 200);
      assert.equal((await errorDiagnosticsStore.list()).total, 0);

      errorDiagnosticsStore.options.enabled = false;
      const disabledList = await fetch(`${baseUrl}/api/error-diagnostics`, { headers });
      assert.equal((await disabledList.json() as { enabled: boolean }).enabled, false);
      assert.equal((await fetch(`${baseUrl}/api/error-diagnostics/${diagnosticId}`, { headers })).status, 503);
    } finally {
      await closeServer(server);
      config.internalApiToken = originalToken;
    }
  });
});

test('records model-list HTTP, fetch, and response-stream failures', async () => {
  await withDiagnosticsStore(false, async () => {
    const originalFetch = globalThis.fetch;
    const request = fakeRequest(Buffer.alloc(0), ['Accept', 'application/json']);
    try {
      globalThis.fetch = async () => new Response('upstream unavailable', {
        status: 500,
        headers: { 'Content-Type': 'text/plain' },
      });
      await assert.rejects(listModels(
        { identity: `http-${randomUUID()}`, accessToken: 'value', api: 'https://api.githubcopilot.com' },
        { useCache: false, diagnostics: createErrorDiagnosticContext(request, 'http-user', '/v1/models') },
      ), /HTTP 500/);

      globalThis.fetch = async () => {
        throw new Error('network unavailable');
      };
      await assert.rejects(listModels(
        { identity: `fetch-${randomUUID()}`, accessToken: 'value', api: 'https://api.githubcopilot.com' },
        { useCache: false, diagnostics: createErrorDiagnosticContext(request, 'fetch-user', '/v1/models') },
      ), /network unavailable/);

      globalThis.fetch = async () => new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(Buffer.from('{"data":'));
          controller.error(new Error('stream interrupted'));
        },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      await assert.rejects(listModels(
        { identity: `stream-${randomUUID()}`, accessToken: 'value', api: 'https://api.githubcopilot.com' },
        { useCache: false, diagnostics: createErrorDiagnosticContext(request, 'stream-user', '/v1/models') },
      ), /stream interrupted/);

      const listed = await errorDiagnosticsStore.list(1, 10);
      assert.deepEqual(new Set(listed.items.map((item) => item.failureKind)), new Set(['http', 'fetch', 'stream']));
      const streamSummary = listed.items.find((item) => item.failureKind === 'stream');
      assert.ok(streamSummary);
      const streamRecord = await errorDiagnosticsStore.get(streamSummary.id);
      assert.match(streamRecord?.content ?? '', /complete=false/);
      assert.match(streamRecord?.content ?? '', /Message: stream interrupted/);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test('records an upstream response-stream read failure as a failed request stat', async () => {
  await withDiagnosticsStore(false, async () => {
    const identity = `stream-stat-${randomUUID()}`;
    const context = createErrorDiagnosticContext(fakeRequest(Buffer.from('{"model":"gpt-5"}')), identity, '/responses', 'gpt-5');
    const prepared = prepareCopilotRequest(
      { identity, accessToken: 'upstream-value', api: 'https://api.githubcopilot.com' },
      '/responses',
      { model: 'gpt-5', stream: true },
    );
    let delivered = false;
    const upstream = new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!delivered) {
          delivered = true;
          controller.enqueue(Buffer.from('data: {"type":"partial"}\n\n'));
          return;
        }
        controller.error(new Error('stream read failed'));
      },
    }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });

    await assert.rejects(
      pipeAndRecord(upstream, prepared, fakeResponse(), { identity, path: '/responses', model: 'gpt-5' }, context),
      /stream read failed/,
    );
    const stats = await listRequestStats(DEFAULT_ENTERPRISE_ID, identity, 10);
    assert.equal(stats.length, 1);
    assert.equal(stats[0]?.success, false);
    assert.match(stats[0]?.failureReason ?? '', /Upstream stream failed/);
    assert.equal((await errorDiagnosticsStore.list()).items[0]?.failureKind, 'stream');
  });
});

test('persists JSON, SSE, plain-text, and bodyless upstream HTTP failures', async () => {
  await withDiagnosticsStore(false, async () => {
    const identity = `http-shapes-${randomUUID()}`;
    const context = createErrorDiagnosticContext(fakeRequest(Buffer.from('{"model":"gpt-5"}')), identity, '/responses', 'gpt-5');
    const prepared = prepareCopilotRequest(
      { identity, accessToken: 'upstream-value', api: 'https://api.githubcopilot.com' },
      '/responses',
      { model: 'gpt-5' },
    );
    const responses = [
      new Response('{"error":"bad request"}', { status: 400, headers: { 'Content-Type': 'application/json' } }),
      new Response('event: error\ndata: {"error":"limited"}\n\n', { status: 429, headers: { 'Content-Type': 'text/event-stream' } }),
      new Response('gateway unavailable', { status: 502, headers: { 'Content-Type': 'text/plain' } }),
      new Response(null, { status: 503 }),
    ];
    for (const response of responses) {
      await pipeAndRecord(response, prepared, fakeResponse(), { identity, path: '/responses', model: 'gpt-5' }, context);
    }
    const listed = await errorDiagnosticsStore.list(1, 10);
    assert.equal(listed.total, 4);
    assert.deepEqual(new Set(listed.items.map((item) => item.status)), new Set([400, 429, 502, 503]));
    const stats = (await listRequestStats(DEFAULT_ENTERPRISE_ID, identity, 10)).filter((stat) => !stat.success);
    assert.equal(stats.length, config.requestStatsPerAccountLimit);
    assert.deepEqual(stats.map((stat) => stat.failureReason?.split(' [ref: ')[0]), ['HTTP 503', 'HTTP 502']);
    assert.ok(stats.every(stat => /\[ref: [a-f0-9-]{36}\]$/.test(stat.failureReason ?? '')));
  });
});

test('persists token-count fallback upstream errors before returning a local estimate', async () => {
  await withDiagnosticsStore(false, async () => {
    const context = createErrorDiagnosticContext(
      fakeRequest(Buffer.from('{"model":"claude-sonnet"}')),
      `token-count-${randomUUID()}`,
      '/v1/messages/count_tokens',
      'claude-sonnet',
    );
    const prepared = prepareCopilotRequest(
      { identity: context.identity, accessToken: 'upstream-value', api: 'https://api.githubcopilot.com' },
      '/v1/messages/count_tokens',
      { model: 'claude-sonnet' },
    );
    await recordTokenCountFallbackFailure(
      new Response('{"error":"not implemented"}', {
        status: 501,
        headers: { 'Content-Type': 'application/json' },
      }),
      prepared,
      context,
    );

    const listed = await errorDiagnosticsStore.list();
    assert.equal(listed.total, 1);
    assert.equal(listed.items[0]?.status, 501);
    const stored = await errorDiagnosticsStore.get(listed.items[0]!.id);
    assert.match(stored?.content ?? '', /"error": "not implemented"/);
  });
});

test('a diagnostic write that never finishes does not hold the failure response past the write timeout', async (t) => {
  await withDiagnosticsStore(false, async () => {
    const warnings = captureWarnings(t);
    const timeoutMs = 200;
    const originalTimeout = config.errorDiagnosticsWriteTimeoutMs;
    const originalAppend = errorDiagnosticsStore.append;
    // Simulates an unreachable hard-mounted NFS share: the file call never returns.
    const hung = deferred();
    let appendCalls = 0;
    errorDiagnosticsStore.append = () => {
      appendCalls += 1;
      return hung.promise;
    };
    config.errorDiagnosticsWriteTimeoutMs = timeoutMs;
    try {
      const identity = `hung-write-${randomUUID()}`;
      const context = createErrorDiagnosticContext(fakeRequest(Buffer.from('{"model":"gpt-5"}')), identity, '/responses', 'gpt-5');
      const prepared = prepareCopilotRequest(
        { identity, accessToken: 'upstream-value', api: 'https://api.githubcopilot.com' },
        '/responses',
        { model: 'gpt-5' },
      );
      const client = recordingResponse();
      const started = Date.now();
      await pipeAndRecord(
        new Response('{"error":"bad gateway"}', { status: 502, headers: { 'Content-Type': 'application/json' } }),
        prepared,
        client.res,
        { identity, path: '/responses', model: 'gpt-5' },
        context,
      );
      const firstElapsed = Date.now() - started;
      assert.equal(client.statusCode, 502, 'the client still gets the upstream status');
      assert.ok(client.sentAt !== undefined, 'the failure response was sent');
      assert.ok(firstElapsed >= timeoutMs - 20, `waited for the write timeout (${firstElapsed} ms)`);
      assert.ok(firstElapsed < timeoutMs + 2000, `did not wait for the hung write (${firstElapsed} ms)`);
      const [stat] = await listRequestStats(DEFAULT_ENTERPRISE_ID, identity, 10);
      const diagnosticId = /\[ref: ([a-f0-9-]{36})\]$/.exec(stat?.failureReason ?? '')?.[1];
      assert.ok(diagnosticId, 'the diagnosticId is still returned to the caller');
      const timeoutWarning = warnings.find((line) => line.includes('diagnostic-persistence-timeout'));
      assert.ok(timeoutWarning, 'a warn log says the diagnostic may be missing');
      assert.ok(timeoutWarning.includes(diagnosticId));

      // While that write is still stalled, a later failure does not wait for the timeout again.
      const secondStarted = Date.now();
      const secondId = await recordHttpFailure(
        context,
        prepared,
        new Response('{"error":"still failing"}', { status: 503, headers: { 'Content-Type': 'application/json' } }),
      );
      const secondElapsed = Date.now() - secondStarted;
      assert.match(secondId, /^[a-f0-9-]{36}$/);
      assert.notEqual(secondId, diagnosticId);
      assert.ok(secondElapsed < timeoutMs / 2, `later failure answered without waiting (${secondElapsed} ms)`);
      assert.equal(appendCalls, 2);
      assert.equal(warnings.filter((line) => line.includes('diagnostic-persistence-timeout')).length, 2);
    } finally {
      errorDiagnosticsStore.append = originalAppend;
      config.errorDiagnosticsWriteTimeoutMs = originalTimeout;
      hung.resolve();
      await settleBackgroundWrites();
    }
  });
});

test('bounds the diagnostics write queue while writes are stalled and drops the excess', async (t) => {
  await withDiagnosticsStore(false, async () => {
    const warnings = captureWarnings(t);
    const originalTimeout = config.errorDiagnosticsWriteTimeoutMs;
    const originalMaxPending = errorDiagnosticsStore.options.maxPendingWrites;
    const droppedBefore = errorDiagnosticsStore.writeStats().dropped;
    // Hold the store's real write queue, as a write blocked on an unreachable share would.
    const queue = errorDiagnosticsStore as unknown as { writeQueue: Promise<void> };
    const gate = deferred();
    queue.writeQueue = gate.promise;
    config.errorDiagnosticsWriteTimeoutMs = 100;
    errorDiagnosticsStore.options.maxPendingWrites = 2;
    try {
      const context = createErrorDiagnosticContext(
        fakeRequest(Buffer.from('{"model":"gpt-5"}')),
        `bounded-queue-${randomUUID()}`,
        '/responses',
        'gpt-5',
      );
      const prepared = prepareCopilotRequest(
        { identity: context.identity, accessToken: 'upstream-value', api: 'https://api.githubcopilot.com' },
        '/responses',
        { model: 'gpt-5' },
      );
      const ids: string[] = [];
      const elapsed: number[] = [];
      for (let index = 0; index < 6; index += 1) {
        const started = Date.now();
        ids.push(await recordHttpFailure(
          context,
          prepared,
          new Response(`{"error":"failure ${index}"}`, { status: 502, headers: { 'Content-Type': 'application/json' } }),
        ));
        elapsed.push(Date.now() - started);
      }
      assert.equal(new Set(ids).size, 6, 'every failure still gets its own diagnosticId');
      assert.ok(elapsed.slice(1).every((ms) => ms < 50), `only the first failure waits: ${elapsed.join(', ')} ms`);
      assert.deepEqual(errorDiagnosticsStore.writeStats(), { pending: 2, dropped: droppedBefore + 4 });
      const dropped = warnings.filter((line) => line.includes('diagnostic-dropped'));
      assert.equal(dropped.length, 4);
      assert.ok(ids.slice(2).every((id) => dropped.some((line) => line.includes(id))));

      // Once the share answers again the queued writes land late; the dropped ones never do.
      gate.resolve();
      await settleBackgroundWrites();
      assert.equal(errorDiagnosticsStore.writeStats().pending, 0);
      const listed = await errorDiagnosticsStore.list(1, 10);
      assert.deepEqual(new Set(listed.items.map((item) => item.id)), new Set(ids.slice(0, 2)));
    } finally {
      gate.resolve();
      errorDiagnosticsStore.options.maxPendingWrites = originalMaxPending;
      config.errorDiagnosticsWriteTimeoutMs = originalTimeout;
      await settleBackgroundWrites();
    }
  });
});

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolvePromise!: () => void;
  const promise = new Promise<void>((resolveDeferred) => { resolvePromise = resolveDeferred; });
  return { promise, resolve: resolvePromise };
}

function captureWarnings(t: { mock: { method: (target: object, name: string, impl: (...args: unknown[]) => void) => unknown } }): string[] {
  const lines: string[] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => { lines.push(args.map(String).join(' ')); });
  return lines;
}

/** Lets released background writes finish and their late-outcome handlers run. */
async function settleBackgroundWrites(): Promise<void> {
  for (let attempt = 0; attempt < 200 && errorDiagnosticsStore.writeStats().pending > 0; attempt += 1) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 5));
  }
  await new Promise((resolveWait) => setImmediate(resolveWait));
}

function recordingResponse(): { res: ExpressResponse; readonly statusCode: number | undefined; readonly sentAt: number | undefined } {
  let statusCode: number | undefined;
  let sentAt: number | undefined;
  const markSent = (): void => { sentAt ??= Date.now(); };
  const response = {
    status: (code: number) => { statusCode = code; return response; },
    setHeader: () => response,
    write: () => { markSent(); return true; },
    send: () => { markSent(); return response; },
    end: () => { markSent(); return response; },
    json: () => { markSent(); return response; },
    type: () => response,
    get statusCode() { return statusCode; },
    set statusCode(code: number | undefined) { statusCode = code; },
    get headersSent() { return sentAt !== undefined; },
    get writableEnded() { return false; },
  };
  return {
    res: response as unknown as ExpressResponse,
    get statusCode() { return statusCode; },
    get sentAt() { return sentAt; },
  };
}

async function withDiagnosticsStore(redacted: boolean, run: () => Promise<void>): Promise<void> {
  const original = {
    enabled: errorDiagnosticsStore.options.enabled,
    directory: errorDiagnosticsStore.options.directory,
    redacted: errorDiagnosticsStore.options.redacted,
    maxFileBytes: errorDiagnosticsStore.options.maxFileBytes,
    maxFiles: errorDiagnosticsStore.options.maxFiles,
    configRedacted: config.errorDiagnosticsRedact,
  };
  const directory = join(resolve(process.cwd(), 'data', 'error-diagnostics-tests'), randomUUID());
  Object.assign(errorDiagnosticsStore.options, {
    enabled: true,
    directory,
    redacted,
    maxFileBytes: 1024 * 1024,
    maxFiles: 3,
  });
  config.errorDiagnosticsRedact = redacted;
  try {
    await run();
  } finally {
    await rm(directory, { recursive: true, force: true });
    Object.assign(errorDiagnosticsStore.options, {
      enabled: original.enabled,
      directory: original.directory,
      redacted: original.redacted,
      maxFileBytes: original.maxFileBytes,
      maxFiles: original.maxFiles,
    });
    config.errorDiagnosticsRedact = original.configRedacted;
  }
}

function fakeRequest(rawBody: Buffer, rawHeaders = ['Content-Type', 'application/json']): Request {
  return {
    method: 'POST',
    originalUrl: '/responses?source=test',
    rawHeaders,
    rawBody,
  } as unknown as Request;
}

function fakeResponse(): ExpressResponse {
  let headersSent = false;
  const response = {
    status: () => response,
    setHeader: () => response,
    write: () => {
      headersSent = true;
      return true;
    },
    send: () => {
      headersSent = true;
      return response;
    },
    end: () => {
      headersSent = true;
      return response;
    },
    json: () => {
      headersSent = true;
      return response;
    },
    type: () => response,
    get headersSent() {
      return headersSent;
    },
    get writableEnded() {
      return false;
    },
  };
  return response as unknown as ExpressResponse;
}

function closeServer(server: ReturnType<express.Express['listen']>): Promise<void> {
  return new Promise((resolveClosed, reject) => {
    server.close((err) => err ? reject(err) : resolveClosed());
  });
}
