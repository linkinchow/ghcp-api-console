import { createHash } from 'node:crypto';
import { INTERNAL_AUTH_HEADER } from '@ghcp/shared';

/**
 * Headers whose values are credentials. They are masked in every stored diagnostic, including
 * PROXY_ERROR_DIAGNOSTICS_REDACT=false, because the raw values (Proxy API key, pool OAuth tokens,
 * session cookies) are never needed to troubleshoot a failed request.
 */
const CREDENTIAL_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'api-key',
  'apikey',
  INTERNAL_AUTH_HEADER.toLowerCase(),
]);

const AUTH_SCHEME_PATTERN = /^(bearer|token|basic|digest)\s+/i;
const HEADER_LINE_PATTERN = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+): (.*)$/;
const CURL_HEADER_LINE_PATTERN = /^(\s*-H ')([!#$%&*+.^_`|~0-9A-Za-z-]+): (.*)('(?: \\)?)$/;

export function isCredentialHeader(name: string): boolean {
  return CREDENTIAL_HEADERS.has(name.trim().toLowerCase());
}

/**
 * Replaces a credential with a short SHA-256 fingerprint, keeping an auth scheme such as "Bearer"
 * so readers can still tell which kind of credential was sent and correlate identical values.
 */
export function maskCredentialValue(value: string): string {
  if (isAlreadyMasked(value)) return value;
  const scheme = AUTH_SCHEME_PATTERN.exec(value)?.[0] ?? '';
  const secret = value.slice(scheme.length).trim();
  if (!secret) return value;
  const fingerprint = createHash('sha256').update(secret).digest('hex').slice(0, 8);
  return `${scheme}<masked sha256:${fingerprint}>`;
}

/**
 * Masks credential header values in an already rendered diagnostic block: the [HEADERS] sections
 * and the -H lines of [CURL] sections. Bodies are left untouched. Used for records written before
 * masking existed; idempotent for records that are already masked.
 */
export function maskCredentialsInDiagnosticContent(content: string): string {
  const lines = content.split('\n');
  let section: 'none' | 'headers' | 'curl' = 'none';
  let changed = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (line === '[HEADERS]') {
      section = 'headers';
      continue;
    }
    if (line === '[CURL]') {
      section = 'curl';
      continue;
    }
    if (line === '' || line.startsWith('[') || line.startsWith('## ')) {
      section = 'none';
      continue;
    }
    if (section === 'headers') {
      const match = HEADER_LINE_PATTERN.exec(line);
      if (match && isCredentialHeader(match[1]!)) {
        const masked = `${match[1]}: ${maskCredentialValue(match[2]!)}`;
        if (masked !== line) {
          lines[index] = masked;
          changed = true;
        }
      }
      continue;
    }
    if (section === 'curl') {
      if (line.includes('--data-binary')) {
        section = 'none';
        continue;
      }
      const match = CURL_HEADER_LINE_PATTERN.exec(line);
      if (match && isCredentialHeader(match[2]!)) {
        const value = match[3]!.replaceAll(`'"'"'`, `'`);
        const masked = `${match[1]}${match[2]}: ${maskCredentialValue(value)}${match[4]}`;
        if (masked !== line) {
          lines[index] = masked;
          changed = true;
        }
      }
    }
  }
  return changed ? lines.join('\n') : content;
}

function isAlreadyMasked(value: string): boolean {
  return value === '<redacted>' || /<masked sha256:[0-9a-f]{8}>$/.test(value);
}
