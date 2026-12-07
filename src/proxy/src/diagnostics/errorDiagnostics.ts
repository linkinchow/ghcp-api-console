import { createHash, randomUUID } from 'node:crypto';
import type { Request } from 'express';
import {
  redactSensitiveValue,
  shouldRedact,
  type HttpHeaderPair,
  type ProxyErrorDiagnosticBodyDto,
  type ProxyErrorDiagnosticFailureKind,
  type ProxyErrorDiagnosticRecordDto,
  type ProxyErrorDiagnosticRequestDto,
  type ProxyErrorDiagnosticResponseDto,
  type ProxyRequestStatDto,
} from '@ghcp/shared';
import { config } from '../config.js';
import { Logger } from '../logger.js';
import { isCredentialHeader, maskCredentialValue } from './credentialMasking.js';
import { ErrorDiagnosticsQueueFullError, ErrorDiagnosticsStore } from './errorDiagnosticsStore.js';

const RESPONSE_CAPTURE_LIMIT = 20 * 1024 * 1024;
const BASE64_ELISION_THRESHOLD = 4096;
const DATA_URL_HEADER_LIMIT = 256;
const BASE64_DATA_URL_HEADER = /^data:([^,;]*)[^,]*;base64,/i;
const logger = new Logger('error-diagnostics');

export const errorDiagnosticsStore = new ErrorDiagnosticsStore({
  enabled: config.errorDiagnosticsEnabled,
  directory: config.errorDiagnosticsDir,
  redacted: config.errorDiagnosticsRedact,
  maxFileBytes: config.errorDiagnosticsMaxFileBytes,
  maxFiles: config.errorDiagnosticsMaxFiles,
  shared: config.errorDiagnosticsShared,
  instanceId: config.errorDiagnosticsInstanceId,
  maxPendingWrites: config.errorDiagnosticsMaxPendingWrites,
});

/** Diagnostic writes that outlived the request-path timeout and have not settled yet. */
let stalledWrites = 0;

export interface ErrorDiagnosticContext {
  identity: string;
  /** Set once the request's account (pool lease or direct row) is resolved (design §5.4). */
  enterpriseId?: string;
  path: ProxyRequestStatDto['path'];
  model?: string;
  inboundRequest: {
    method: string;
    url: string;
    rawHeaders: string[];
    body?: Buffer;
  };
}

export interface PreparedUpstreamRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
}

export class DiagnosticBodyCapture {
  private readonly chunks: Buffer[] = [];
  private capturedBytes = 0;
  private observedBytes = 0;

  add(value: Uint8Array): void {
    this.observedBytes += value.byteLength;
    const remaining = RESPONSE_CAPTURE_LIMIT - this.capturedBytes;
    if (remaining <= 0) return;
    const chunk = Buffer.from(value);
    const captured = chunk.subarray(0, remaining);
    this.chunks.push(Buffer.from(captured));
    this.capturedBytes += captured.byteLength;
  }

  result(complete: boolean): CapturedResponseBody {
    return {
      buffer: Buffer.concat(this.chunks, this.capturedBytes),
      byteLength: this.observedBytes,
      complete,
      truncated: this.observedBytes > this.capturedBytes,
    };
  }
}

export interface CapturedResponseBody {
  buffer: Buffer;
  byteLength: number;
  complete: boolean;
  truncated: boolean;
}

export function createErrorDiagnosticContext(
  req: Request,
  identity: string,
  path: ProxyRequestStatDto['path'],
  model?: string,
): ErrorDiagnosticContext {
  return {
    identity,
    path,
    model,
    inboundRequest: {
      method: req.method,
      url: req.originalUrl,
      rawHeaders: [...req.rawHeaders],
      body: req.rawBody,
    },
  };
}

export async function recordHttpFailure(
  context: ErrorDiagnosticContext,
  request: PreparedUpstreamRequest,
  response: Response,
  body?: CapturedResponseBody,
): Promise<string> {
  const diagnosticId = await persistRecord('http', context, request, response, body);
  const fields = failureLogFields(diagnosticId, context, request, response.status, body);
  if (response.status >= 500) {
    logger.error('upstream-http-error', 'Copilot upstream returned an error response', fields);
  } else {
    logger.warn('upstream-http-error', 'Copilot upstream returned an error response', fields);
  }
  return diagnosticId;
}

export async function recordFetchFailure(
  context: ErrorDiagnosticContext,
  request: PreparedUpstreamRequest,
  err: unknown,
): Promise<string> {
  const diagnosticId = await persistRecord('fetch', context, request, undefined, undefined, err);
  logger.error('upstream-fetch-failed', 'Copilot upstream request failed before receiving a response', {
    diagnosticId,
    identity: context.identity,
    enterpriseId: context.enterpriseId,
    path: context.path,
    model: context.model,
    upstreamUrl: request.url,
    error: errorMessage(err),
  });
  return diagnosticId;
}

export async function recordStreamFailure(
  context: ErrorDiagnosticContext,
  request: PreparedUpstreamRequest,
  response: Response,
  body: CapturedResponseBody,
  err: unknown,
): Promise<string> {
  const diagnosticId = await persistRecord('stream', context, request, response, body, err);
  logger.error('upstream-stream-failed', 'Copilot upstream response stream failed', {
    ...failureLogFields(diagnosticId, context, request, response.status, body),
    error: errorMessage(err),
  });
  return diagnosticId;
}

async function persistRecord(
  failureKind: ProxyErrorDiagnosticFailureKind,
  context: ErrorDiagnosticContext,
  request: PreparedUpstreamRequest,
  response?: Response,
  responseBody?: CapturedResponseBody,
  err?: unknown,
): Promise<string> {
  const id = randomUUID();
  if (!errorDiagnosticsStore.options.enabled) return id;
  const record: ProxyErrorDiagnosticRecordDto = {
    id,
    timestamp: new Date().toISOString(),
    failureKind,
    identity: context.identity,
    ...(context.enterpriseId === undefined ? {} : { enterpriseId: context.enterpriseId }),
    path: context.path,
    model: context.model,
    redacted: config.errorDiagnosticsRedact,
    inboundRequest: requestDto(
      context.inboundRequest.method,
      context.inboundRequest.url,
      rawHeadersToPairs(context.inboundRequest.rawHeaders),
      context.inboundRequest.body,
    ),
    upstreamRequest: requestDto(
      request.method,
      request.url,
      Object.entries(request.headers).map(([name, value]) => ({ name, value })),
      request.body === undefined ? undefined : Buffer.from(request.body),
    ),
    upstreamResponse: response ? responseDto(response, responseBody) : undefined,
    error: err ? thrownErrorDto(err) : undefined,
  };
  await awaitDiagnosticWrite(id, errorDiagnosticsStore.append(record));
  return id;
}

type DiagnosticWriteOutcome = { kind: 'written' } | { kind: 'failed'; error: unknown } | { kind: 'timeout' };

/**
 * Waits for a diagnostic write for at most PROXY_ERROR_DIAGNOSTICS_WRITE_TIMEOUT_MS (0 = no limit),
 * so a diagnostics directory that stops answering (an unreachable NFS share mounted `hard` blocks
 * file calls indefinitely) cannot hold the failing request's response. The write keeps running in
 * the background and its late outcome is logged. While an earlier write is still stalled, later
 * failures do not wait at all: the store is evidently not answering, and their writes queue behind
 * the stalled one anyway. The store's maxPendingWrites bounds how many such writes accumulate.
 */
async function awaitDiagnosticWrite(diagnosticId: string, write: Promise<void>): Promise<void> {
  const settled = write.then(
    (): DiagnosticWriteOutcome => ({ kind: 'written' }),
    (error: unknown): DiagnosticWriteOutcome => ({ kind: 'failed', error }),
  );
  const timeoutMs = config.errorDiagnosticsWriteTimeoutMs;
  let outcome: DiagnosticWriteOutcome;
  let waitedMs = timeoutMs;
  if (timeoutMs <= 0) {
    outcome = await settled;
  } else {
    // A zero-delay timer still lets an already-settled write (such as a queue-full rejection) win.
    waitedMs = stalledWrites > 0 ? 0 : timeoutMs;
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<DiagnosticWriteOutcome>((resolve) => {
      timer = setTimeout(() => resolve({ kind: 'timeout' }), waitedMs);
    });
    try {
      outcome = await Promise.race([settled, timedOut]);
    } finally {
      clearTimeout(timer);
    }
  }
  if (outcome.kind === 'written') return;
  if (outcome.kind === 'failed') {
    logWriteFailure(diagnosticId, outcome.error);
    return;
  }
  stalledWrites += 1;
  logger.warn(
    'diagnostic-persistence-timeout',
    'Error diagnostic write did not finish in time; responding without it. The diagnostic may be written late or not at all.',
    {
      diagnosticId,
      waitedMs,
      writeTimeoutMs: timeoutMs,
      stalledWrites,
      ...writeQueueFields(),
    },
  );
  void settled.then((late) => {
    stalledWrites -= 1;
    if (late.kind === 'written') {
      logger.info('diagnostic-persisted-late', 'Error diagnostic was written after the request had been answered', {
        diagnosticId,
        stalledWrites,
      });
    } else if (late.kind === 'failed') {
      logWriteFailure(diagnosticId, late.error);
    }
  });
}

function logWriteFailure(diagnosticId: string, error: unknown): void {
  if (error instanceof ErrorDiagnosticsQueueFullError) {
    logger.warn('diagnostic-dropped', 'Error diagnostic dropped because the diagnostics write queue is full', {
      diagnosticId,
      ...writeQueueFields(),
    });
    return;
  }
  logger.error('diagnostic-persistence-failed', 'Failed to persist Copilot upstream error diagnostic', {
    diagnosticId,
    error: errorMessage(error),
  });
}

function writeQueueFields(): Record<string, number> {
  const stats = errorDiagnosticsStore.writeStats();
  return {
    pendingWrites: stats.pending,
    droppedWrites: stats.dropped,
    maxPendingWrites: errorDiagnosticsStore.options.maxPendingWrites ?? 0,
  };
}

function requestDto(
  method: string,
  url: string,
  headers: HttpHeaderPair[],
  body?: Buffer,
): ProxyErrorDiagnosticRequestDto {
  const contentType = headerValue(headers, 'content-type');
  const contentEncoding = headerValue(headers, 'content-encoding');
  return {
    method,
    url,
    headers: diagnosticHeaders(headers),
    body: body === undefined ? undefined : bodyDto({
      buffer: body,
      byteLength: body.byteLength,
      complete: true,
      truncated: false,
    }, contentType, contentEncoding, { elideBase64: true }),
  };
}

function responseDto(response: Response, body?: CapturedResponseBody): ProxyErrorDiagnosticResponseDto {
  const headers = [...response.headers.entries()].map(([name, value]) => ({ name, value }));
  return {
    status: response.status,
    statusText: response.statusText,
    headers: diagnosticHeaders(headers),
    body: body ? bodyDto(body, response.headers.get('content-type') ?? undefined) : undefined,
  };
}

function bodyDto(
  body: CapturedResponseBody,
  contentType?: string,
  contentEncoding?: string,
  options: { elideBase64?: boolean } = {},
): ProxyErrorDiagnosticBodyDto {
  const elidable = options.elideBase64 === true && isBase64ElisionCandidate(body, contentType, contentEncoding);
  if (!config.errorDiagnosticsRedact) {
    const textual = isTextContentType(contentType) && !isEncodedContent(contentEncoding);
    const data = body.buffer.toString(textual ? 'utf8' : 'base64');
    const elided = elidable ? elideBase64Json(data) : undefined;
    // Elide inline base64 images first, then cap what is left (PROXY_ERROR_DIAGNOSTICS_MAX_BODY_KB).
    if (elided !== undefined) return cappedBodyDto(Buffer.from(elided, 'utf8'), 'utf8', body.byteLength, true, false);
    return cappedBodyDto(body.buffer, textual ? 'utf8' : 'base64', body.byteLength, body.complete, body.truncated);
  }
  if (!body.complete || body.truncated) {
    return unavailableBody(body, 'Body unavailable because incomplete or truncated content cannot be safely redacted.');
  }
  if (!isJsonContentType(contentType)) {
    return unavailableBody(body, 'Body unavailable because non-JSON content cannot be safely redacted.');
  }
  try {
    const redacted = redactSensitiveValue(JSON.parse(body.buffer.toString('utf8')));
    const data = JSON.stringify(elidable ? elideBase64Payloads(redacted) : redacted);
    return cappedBodyDto(Buffer.from(data, 'utf8'), 'utf8', body.byteLength, true, false);
  } catch {
    return unavailableBody(body, 'Body unavailable because JSON content could not be safely parsed for redaction.');
  }
}

/**
 * Stores at most PROXY_ERROR_DIAGNOSTICS_MAX_BODY_KB of a body: the first and last halves are kept
 * around an explicit marker so the request shape (model, tools, system prompt) and the latest
 * messages stay readable while multi-megabyte bodies no longer exhaust the rotation budget.
 * byteLength keeps the observed size; capturedByteLength is the number of body bytes stored.
 */
export function cappedBodyDto(
  buffer: Buffer,
  encoding: 'utf8' | 'base64',
  observedBytes: number,
  complete: boolean,
  alreadyTruncated: boolean,
  maxBytes = config.errorDiagnosticsMaxBodyBytes,
): ProxyErrorDiagnosticBodyDto {
  if (maxBytes <= 0 || buffer.byteLength <= maxBytes) {
    return {
      encoding,
      data: buffer.toString(encoding),
      byteLength: observedBytes,
      capturedByteLength: buffer.byteLength,
      truncated: alreadyTruncated,
      complete,
    };
  }
  const headLimit = Math.ceil(maxBytes / 2);
  const tailLimit = maxBytes - headLimit;
  const headEnd = encoding === 'utf8' ? utf8BoundaryAtOrBefore(buffer, headLimit) : headLimit;
  const tailStart = encoding === 'utf8'
    ? utf8BoundaryAtOrAfter(buffer, buffer.byteLength - tailLimit)
    : buffer.byteLength - tailLimit;
  const head = buffer.subarray(0, headEnd);
  const tail = buffer.subarray(tailStart);
  const storedBytes = head.byteLength + tail.byteLength;
  const marker = [
    '',
    '',
    `<<<<< GHCP DIAGNOSTIC BODY TRUNCATED: kept first ${head.byteLength} and last ${tail.byteLength} bytes, `
      + `omitted ${buffer.byteLength - storedBytes} bytes in between (observed ${observedBytes} bytes; `
      + `PROXY_ERROR_DIAGNOSTICS_MAX_BODY_KB=${Math.round(maxBytes / 1024)}) >>>>>`,
    '',
    '',
  ].join('\n');
  return {
    encoding,
    data: `${head.toString(encoding)}${marker}${tail.toString(encoding)}`,
    byteLength: observedBytes,
    capturedByteLength: storedBytes,
    truncated: true,
    complete,
  };
}

function utf8BoundaryAtOrBefore(buffer: Buffer, index: number): number {
  let boundary = index;
  while (boundary > 0 && isUtf8Continuation(buffer[boundary])) boundary -= 1;
  return boundary;
}

function utf8BoundaryAtOrAfter(buffer: Buffer, index: number): number {
  let boundary = index;
  while (boundary < buffer.byteLength && isUtf8Continuation(buffer[boundary])) boundary += 1;
  return boundary;
}

function isUtf8Continuation(byte: number | undefined): boolean {
  return byte !== undefined && (byte & 0xc0) === 0x80;
}

function unavailableBody(body: CapturedResponseBody, unavailableReason: string): ProxyErrorDiagnosticBodyDto {
  return {
    encoding: 'unavailable',
    byteLength: body.byteLength,
    capturedByteLength: 0,
    truncated: body.truncated,
    complete: body.complete,
    unavailableReason,
  };
}

// Inline images can make request bodies tens of MiB; keep only a fingerprint of each large base64 payload.
function isBase64ElisionCandidate(body: CapturedResponseBody, contentType?: string, contentEncoding?: string): boolean {
  return body.complete
    && !body.truncated
    && !isEncodedContent(contentEncoding)
    && isJsonContentType(contentType)
    && body.buffer.includes('base64');
}

function elideBase64Json(text: string): string | undefined {
  try {
    const elision = { count: 0 };
    const value = elideBase64Payloads(JSON.parse(text), elision);
    return elision.count > 0 ? JSON.stringify(value) : undefined;
  } catch {
    return undefined;
  }
}

// Mutates a freshly parsed tree in place; returns the replacement so a top-level string can be elided too.
function elideBase64Payloads(value: unknown, elision = { count: 0 }): unknown {
  if (typeof value === 'string') {
    const marker = elidedDataUrl(value);
    if (marker === undefined) return value;
    elision.count++;
    return marker;
  }
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index++) value[index] = elideBase64Payloads(value[index], elision);
    return value;
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) record[key] = elideBase64Payloads(record[key], elision);
  const marker = elidedBase64Source(record);
  if (marker === undefined) return record;
  record.data = marker;
  elision.count++;
  return record;
}

function elidedDataUrl(value: string): string | undefined {
  if (value.length <= BASE64_ELISION_THRESHOLD) return undefined;
  const header = BASE64_DATA_URL_HEADER.exec(value.slice(0, DATA_URL_HEADER_LIMIT));
  if (!header) return undefined;
  const mediaType = header[1].trim() || 'unknown';
  return `[elided base64 data URL: ${mediaType}, ${describeBase64(value.slice(header[0].length))}]`;
}

function elidedBase64Source(source: Record<string, unknown>): string | undefined {
  // Own-property check: redaction may have turned a "__proto__" key into the prototype.
  if (source.type !== 'base64' || !Object.hasOwn(source, 'data')) return undefined;
  const { data, media_type: mediaType } = source;
  if (typeof data !== 'string' || data.length <= BASE64_ELISION_THRESHOLD) return undefined;
  return `[elided base64: ${typeof mediaType === 'string' && mediaType ? mediaType : 'unknown'}, ${describeBase64(data)}]`;
}

function describeBase64(payload: string): string {
  const bytes = Buffer.from(payload, 'base64');
  return `${bytes.byteLength} bytes, sha256=${createHash('sha256').update(bytes).digest('hex').slice(0, 16)}`;
}

function diagnosticHeaders(headers: HttpHeaderPair[]): HttpHeaderPair[] {
  return headers.map((header) => {
    if (config.errorDiagnosticsRedact && isSensitiveHeader(header.name)) {
      return { name: header.name, value: '<redacted>' };
    }
    if (isCredentialHeader(header.name)) return { name: header.name, value: maskCredentialValue(header.value) };
    return { ...header };
  });
}

function rawHeadersToPairs(rawHeaders: string[]): HttpHeaderPair[] {
  const pairs: HttpHeaderPair[] = [];
  for (let index = 0; index < rawHeaders.length; index += 2) {
    pairs.push({ name: rawHeaders[index] ?? '', value: rawHeaders[index + 1] ?? '' });
  }
  return pairs;
}

function isSensitiveHeader(name: string): boolean {
  const normalized = name.toLowerCase();
  return shouldRedact(normalized) || normalized === 'x-api-key' || normalized === 'api-key' || normalized === 'apikey';
}

function isJsonContentType(contentType: string | undefined): boolean {
  return contentType?.toLowerCase().includes('json') ?? false;
}

function isTextContentType(contentType: string | undefined): boolean {
  if (!contentType) return false;
  const normalized = contentType.toLowerCase();
  return normalized.startsWith('text/')
    || normalized.includes('json')
    || normalized.includes('xml')
    || normalized.includes('javascript')
    || normalized.includes('x-www-form-urlencoded');
}

function isEncodedContent(contentEncoding: string | undefined): boolean {
  const normalized = contentEncoding?.trim().toLowerCase();
  return Boolean(normalized && normalized !== 'identity');
}

function headerValue(headers: HttpHeaderPair[], name: string): string | undefined {
  return headers.find((header) => header.name.toLowerCase() === name)?.value;
}

function thrownErrorDto(err: unknown): NonNullable<ProxyErrorDiagnosticRecordDto['error']> {
  if (!(err instanceof Error)) return { name: 'Error', message: String(err) };
  return {
    name: err.name,
    message: err.message,
    stack: err.stack,
    cause: err.cause === undefined ? undefined : errorMessage(err.cause),
  };
}

function failureLogFields(
  diagnosticId: string,
  context: ErrorDiagnosticContext,
  request: PreparedUpstreamRequest,
  status: number,
  body?: CapturedResponseBody,
): Record<string, unknown> {
  return {
    diagnosticId,
    identity: context.identity,
    enterpriseId: context.enterpriseId,
    path: context.path,
    model: context.model,
    status,
    upstreamUrl: request.url,
    upstreamRequestBodyBytes: request.body === undefined ? 0 : Buffer.byteLength(request.body),
    upstreamResponseBodyBytes: body?.byteLength ?? 0,
    upstreamResponseBodyTruncated: body?.truncated ?? false,
  };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
