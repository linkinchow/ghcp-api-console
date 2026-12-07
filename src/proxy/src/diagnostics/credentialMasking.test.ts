import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { isCredentialHeader, maskCredentialValue, maskCredentialsInDiagnosticContent } from './credentialMasking.js';

test('masks credential values with a scheme-preserving fingerprint', () => {
  const fingerprint = createHash('sha256').update('gho_example').digest('hex').slice(0, 8);
  assert.equal(maskCredentialValue('Bearer gho_example'), `Bearer <masked sha256:${fingerprint}>`);
  assert.equal(maskCredentialValue('gho_example'), `<masked sha256:${fingerprint}>`);
  assert.equal(maskCredentialValue(maskCredentialValue('Bearer gho_example')), `Bearer <masked sha256:${fingerprint}>`);
  assert.equal(maskCredentialValue('<redacted>'), '<redacted>');
  for (const name of ['Authorization', 'proxy-authorization', 'Cookie', 'set-cookie', 'X-Api-Key', 'api-key', 'X-Internal-Token']) {
    assert.equal(isCredentialHeader(name), true, name);
  }
  for (const name of ['content-type', 'x-ratelimit-remaining-tokens', 'x-github-request-id']) {
    assert.equal(isCredentialHeader(name), false, name);
  }
});

test('masks header and curl lines of rendered records but leaves bodies untouched', () => {
  const content = [
    '## Inbound request',
    '',
    '[CURL]',
    "curl 'http://localhost:3000/responses' \\",
    "  -X 'POST' \\",
    "  -H 'Authorization: Bearer plain-api-key' \\",
    "  -H 'Cookie: a=it'\"'\"'s' \\",
    "  -H 'Content-Type: application/json' \\",
    "  --data-binary @- <<'GHCP_DIAGNOSTIC_BODY_x'",
    "  -H 'Authorization: Bearer body-text-stays'",
    'GHCP_DIAGNOSTIC_BODY_x',
    '',
    '[HEADERS]',
    'Authorization: Bearer plain-api-key',
    'X-Api-Key: plain-x-api-key',
    'Content-Type: application/json',
    '',
    '[BODY encoding=utf8, observedBytes=1, storedBytes=1, complete=true, truncated=false]',
    'Authorization: body-text-stays',
  ].join('\n');

  const masked = maskCredentialsInDiagnosticContent(content);
  assert.ok(!masked.includes('plain-api-key'));
  assert.ok(!masked.includes('plain-x-api-key'));
  assert.ok(!masked.includes("a=it'"));
  assert.match(masked, /^ {2}-H 'Authorization: Bearer <masked sha256:[0-9a-f]{8}>' \\$/m);
  assert.match(masked, /^ {2}-H 'Cookie: <masked sha256:[0-9a-f]{8}>' \\$/m);
  assert.match(masked, /^X-Api-Key: <masked sha256:[0-9a-f]{8}>$/m);
  assert.match(masked, /^Content-Type: application\/json$/m);
  assert.match(masked, /^ {2}-H 'Authorization: Bearer body-text-stays'$/m);
  assert.match(masked, /^Authorization: body-text-stays$/m);
  assert.equal(maskCredentialsInDiagnosticContent(masked), masked);
});
