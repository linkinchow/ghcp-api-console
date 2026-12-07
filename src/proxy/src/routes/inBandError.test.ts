import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inBandErrorOf, inBandErrorOfJson, inBandErrorOfSseEvent } from './inBandError.js';

test('finish_reason "error" in a Chat Completions chunk or body is an in-band error', () => {
  assert.equal(
    inBandErrorOfSseEvent(undefined, '{"choices":[{"index":0,"delta":{},"finish_reason":"error"}]}'),
    'finish_reason "error" (no message from upstream)',
  );
  assert.equal(
    inBandErrorOfJson('{"choices":[{"finish_reason":"error","message":{"content":""}}],"error":{"message":"model overloaded"}}'),
    'finish_reason "error": model overloaded',
  );
  for (const reason of ['stop', 'length', 'tool_calls', 'content_filter', null]) {
    assert.equal(inBandErrorOfSseEvent(undefined, JSON.stringify({ choices: [{ finish_reason: reason }] })), undefined, String(reason));
  }
});

test('Anthropic and Responses error events are in-band errors', () => {
  assert.equal(inBandErrorOfSseEvent('error', '{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}'), 'upstream error event: Overloaded');
  assert.equal(inBandErrorOfSseEvent('error', 'not json'), 'upstream error event');
  assert.equal(inBandErrorOf({ type: 'response.failed', response: { error: { message: 'server_error' } } }), 'response.failed: server_error');
  assert.equal(inBandErrorOf({ type: 'error', message: 'rate limited' }), 'upstream error event: rate limited');
});

test('ordinary events, [DONE] and malformed data are not in-band errors', () => {
  assert.equal(inBandErrorOfSseEvent(undefined, '[DONE]'), undefined);
  assert.equal(inBandErrorOfSseEvent('message_stop', '{"type":"message_stop"}'), undefined);
  assert.equal(inBandErrorOfSseEvent(undefined, '{"choices":[{"delta":{"content":"hi"}}]}'), undefined);
  assert.equal(inBandErrorOfSseEvent(undefined, 'not json'), undefined);
  assert.equal(inBandErrorOfJson('{"id":"ok","choices":[{"finish_reason":"stop"}]}'), undefined);
  assert.equal(inBandErrorOfJson('not json'), undefined);
});

test('long upstream messages are shortened', () => {
  const detail = inBandErrorOf({ type: 'error', error: { message: 'x'.repeat(1000) } });
  assert.ok(detail && detail.length < 400 && detail.endsWith('…'));
});
