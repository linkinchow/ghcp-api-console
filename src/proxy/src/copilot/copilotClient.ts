import { createHash, randomUUID } from 'node:crypto';
import { Agent } from 'undici';
import { config } from '../config.js';
import {
  DiagnosticBodyCapture,
  recordFetchFailure,
  recordHttpFailure,
  recordStreamFailure,
  type CapturedResponseBody,
  type ErrorDiagnosticContext,
  type PreparedUpstreamRequest,
} from '../diagnostics/errorDiagnostics.js';
import { Logger } from '../logger.js';
import {
  buildModelIdIndex,
  ModelIdCollisionError,
  resolveModelId,
  toCanonicalModelId,
  type ModelIdResolution,
} from './modelIds.js';
import type { CopilotAuthContext } from './copilotAuth.js';

export const COPILOT_API_PATHS = ['/chat/completions', '/v1/messages', '/responses'] as const;
export const COPILOT_FORWARD_PATHS = ['/chat/completions', '/v1/messages', '/v1/messages/count_tokens', '/responses'] as const;
export type CopilotApiPath = (typeof COPILOT_FORWARD_PATHS)[number];
type ModelsCacheKey = string;

interface ModelsSnapshot {
  models: ModelInfo[];
  modelIndex: Map<string, ModelIdResolution<ModelInfo>>;
  pathMap: Map<string, CopilotApiPath[]>;
  fetchedAt: number;
  expiresAt: number;
}

interface ModelsWaiter {
  resolve: (snapshot: ModelsSnapshot) => void;
  reject: (error: unknown) => void;
  cleanup: () => void;
}

interface ModelsRefresh {
  controller: AbortController;
  waiters: Set<ModelsWaiter>;
  timer?: ReturnType<typeof setTimeout>;
}

interface ModelsCacheEntry {
  identity: string;
  retired?: boolean;
  snapshot?: ModelsSnapshot;
  refresh?: ModelsRefresh;
}

export interface ModelInfo {
  id: string;
  [key: string]: unknown;
}

export interface ForwardCopilotRequestOptions {
  claudeCodeOptimized?: boolean;
  anthropicVersion?: string;
  anthropicBeta?: string;
  visionRequest?: boolean;
  initiator?: 'user' | 'agent';
  interactionId?: string;
  interactionType?: string;
}

export interface ListModelsOptions {
  useCache?: boolean;
  diagnostics?: ErrorDiagnosticContext;
  signal?: AbortSignal;
}

export interface PreparedCopilotRequest extends PreparedUpstreamRequest {
  readonly method: 'GET' | 'POST';
}

export class CopilotApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfter?: string,
  ) {
    super(message);
    this.name = 'CopilotApiError';
  }
}

export class CopilotModelPathError extends Error {
  readonly status = 400;

  constructor(message: string) {
    super(message);
    this.name = 'CopilotModelPathError';
  }
}

const MODELS_CACHE_TTL_MS = 60 * 60 * 1000;
const MODELS_CACHE_STALE_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const MODELS_CACHE_NEGATIVE_RECHECK_MS = 60 * 1000;
const MODELS_REFRESH_TIMEOUT_MS = 30_000;
const MODELS_RESPONSE_MAX_BYTES = 8 * 1024 * 1024;
const modelsCache = new Map<ModelsCacheKey, ModelsCacheEntry>();
const modelsCacheLogger = new Logger('models-cache');

export interface ModelsCatalog {
  models: ModelInfo[];
  /** When the returned snapshot was fetched from Copilot (epoch ms), not when it was served. */
  fetchedAt: number;
  cacheStatus: 'fresh' | 'cached' | 'stale';
}

/** Like listModels, but also reports how old the catalog is (for the Console Models page). */
export async function listModelsWithMetadata(copilot: CopilotAuthContext, options: ListModelsOptions = {}): Promise<ModelsCatalog> {
  const useCache = options.useCache !== false;
  try {
    const { snapshot, cacheStatus } = await lookupModelsSnapshot(copilot, {
      forceRefresh: !useCache,
      allowStaleOnError: useCache,
      signal: options.signal,
      diagnostics: options.diagnostics,
    });
    return { models: snapshot.models, fetchedAt: snapshot.fetchedAt, cacheStatus };
  } catch (error) {
    // A rejected credential must not keep serving its still-fresh snapshot on the next lookup.
    if (error instanceof CopilotApiError && [401, 403].includes(error.status)) modelsCache.delete(modelsCacheKey(copilot));
    throw error;
  }
}

export async function listModels(copilot: CopilotAuthContext, options: ListModelsOptions = {}): Promise<ModelInfo[]> {
  const useCache = options.useCache !== false;
  const snapshot = await getModelsSnapshot(copilot, {
    forceRefresh: !useCache,
    allowStaleOnError: useCache,
    diagnostics: options.diagnostics,
    signal: options.signal,
  });
  return snapshot.models;
}

async function fetchModels(copilot: CopilotAuthContext, diagnostics?: ErrorDiagnosticContext, signal?: AbortSignal): Promise<ModelInfo[]> {
  const request: PreparedCopilotRequest = Object.freeze({
    url: copilotUrl(copilot, '/models'),
    method: 'GET',
    headers: Object.freeze(modelHeaders(copilot)),
  });
  const res = await executeWithDiagnostics(request, diagnostics, signal);
  let body: { buffer: Buffer; capture: CapturedResponseBody };
  try {
    body = await readWithDiagnostics(request, res, diagnostics, signal);
  } catch (error) {
    if ([401, 403, 429].includes(res.status)) {
      throw new CopilotApiError(`List models failed with HTTP ${res.status}.`, res.status, res.headers.get('retry-after') ?? undefined);
    }
    throw error;
  }
  if (!res.ok) {
    if (diagnostics) await recordHttpFailure(diagnostics, request, res, body.capture);
    throw new CopilotApiError(`List models failed with HTTP ${res.status}.`, res.status, res.headers.get('retry-after') ?? undefined);
  }
  const data = JSON.parse(body.buffer.toString('utf8')) as { data?: ModelInfo[] };
  if (!Array.isArray(data.data)) throw new CopilotApiError('List models returned an invalid response.', 502);
  return data.data;
}

/** Checks a token against the Copilot API of the account's enterprise. */
export async function validateCopilotOauthToken(copilot: CopilotAuthContext, signal?: AbortSignal): Promise<void> {
  await fetchModels(copilot, undefined, signal);
}

export function clearModelsCache(identity: string): void {
  // In-flight callers may finish, but their detached entries cannot repopulate the cache.
  for (const [key, entry] of modelsCache) {
    if (entry.identity === identity) modelsCache.delete(key);
  }
}

export async function forwardCopilotRequest(
  copilot: CopilotAuthContext,
  path: CopilotApiPath,
  body: Record<string, unknown>,
  options: ForwardCopilotRequestOptions = {},
): Promise<Response> {
  return executePreparedCopilotRequest(prepareCopilotRequest(copilot, path, body, options));
}

export function prepareCopilotRequest(
  copilot: CopilotAuthContext,
  path: CopilotApiPath,
  body: Record<string, unknown>,
  options: ForwardCopilotRequestOptions = {},
): PreparedCopilotRequest {
  return Object.freeze({
    url: copilotUrl(copilot, path),
    method: 'POST',
    headers: Object.freeze(copilotHeaders(copilot, body.stream === true, options)),
    body: JSON.stringify(body),
  });
}

// Node's fetch (undici) fails a request after 300 s without response headers, or 300 s between body chunks. That
// capped non-streaming inference at 300 s whatever POOL_INFERENCE_TIMEOUT_SECONDS allowed. The caller's AbortSignal
// carries the real budget (POOL_INFERENCE_TIMEOUT_SECONDS and POOL_REQUEST_TIMEOUT_SECONDS are both at most 600 s);
// these transport limits only sit above it. Keep undici on the major version bundled with the runtime Node.
export const UPSTREAM_TRANSPORT_TIMEOUT_MS = 660_000;

export function createUpstreamDispatcher(timeoutMs = UPSTREAM_TRANSPORT_TIMEOUT_MS): Agent {
  return new Agent({ headersTimeout: timeoutMs, bodyTimeout: timeoutMs });
}

const upstreamDispatcher = createUpstreamDispatcher();

export function executePreparedCopilotRequest(request: PreparedCopilotRequest, signal?: AbortSignal): Promise<Response> {
  return fetch(request.url, {
    method: request.method,
    headers: request.headers,
    body: request.body,
    signal,
    dispatcher: upstreamDispatcher,
  });
}

export interface ResolvedCopilotModel extends ModelIdResolution<ModelInfo> {
  supportedPaths: CopilotApiPath[];
}

export async function resolveCopilotModel(
  copilot: CopilotAuthContext,
  path: CopilotApiPath,
  requestedId: string,
  diagnostics?: ErrorDiagnosticContext,
  signal?: AbortSignal,
): Promise<ResolvedCopilotModel> {
  const capabilityPath = modelCapabilityPath(path);
  let snapshot = await getModelsSnapshot(copilot, { diagnostics, signal });
  let resolution = resolveModelId(snapshot.modelIndex, requestedId);
  let supportedPaths = resolution ? snapshot.pathMap.get(resolution.upstreamId) : undefined;
  if (resolution && supportedPaths?.includes(capabilityPath)) return { ...resolution, supportedPaths };

  if (Date.now() - snapshot.fetchedAt > MODELS_CACHE_NEGATIVE_RECHECK_MS) {
    snapshot = await getModelsSnapshot(copilot, { forceRefresh: true, allowStaleOnError: false, diagnostics, signal });
    resolution = resolveModelId(snapshot.modelIndex, requestedId);
    supportedPaths = resolution ? snapshot.pathMap.get(resolution.upstreamId) : undefined;
    if (resolution && supportedPaths?.includes(capabilityPath)) return { ...resolution, supportedPaths };
  }

  throw modelPathError(toCanonicalModelId(requestedId), path, supportedPaths);
}

export function modelSupportsPath(model: ModelInfo, path: CopilotApiPath): boolean {
  return inferSupportedPaths(model).includes(modelCapabilityPath(path));
}

export function preferredModelPath(
  model: ModelInfo,
  preferred: readonly CopilotApiPath[] = ['/chat/completions', '/v1/messages', '/responses'],
): CopilotApiPath | undefined {
  const supported = inferSupportedPaths(model);
  return preferred.find((path) => supported.includes(path));
}

interface ModelsLookupOptions {
  forceRefresh?: boolean;
  allowStaleOnError?: boolean;
  diagnostics?: ErrorDiagnosticContext;
  signal?: AbortSignal;
}

async function getModelsSnapshot(copilot: CopilotAuthContext, options: ModelsLookupOptions = {}): Promise<ModelsSnapshot> {
  return (await lookupModelsSnapshot(copilot, options)).snapshot;
}

async function lookupModelsSnapshot(
  copilot: CopilotAuthContext,
  options: ModelsLookupOptions = {},
): Promise<{ snapshot: ModelsSnapshot; cacheStatus: ModelsCatalog['cacheStatus'] }> {
  options.signal?.throwIfAborted();
  const cacheKey = modelsCacheKey(copilot);
  const entry = modelsCacheEntry(cacheKey, copilot.identity);
  const now = Date.now();
  const snapshot = entry.snapshot;
  if (!options.forceRefresh && snapshot && snapshot.expiresAt > now) return { snapshot, cacheStatus: 'cached' };

  try {
    const refreshed = await refreshModelsSnapshot(cacheKey, copilot, entry, options.diagnostics, options.signal);
    return { snapshot: refreshed, cacheStatus: 'fresh' };
  } catch (err) {
    options.signal?.throwIfAborted();
    if (err instanceof ModelIdCollisionError) throw err;
    if (err instanceof CopilotApiError && [401, 403, 429].includes(err.status)) throw err;
    if (options.allowStaleOnError !== false && snapshot && now - snapshot.fetchedAt <= MODELS_CACHE_STALE_MAX_AGE_MS) {
      modelsCacheLogger.warn('refresh-failed-stale', 'Using stale Copilot models cache after refresh failed', {
        cacheKey,
        ageSeconds: Math.round((now - snapshot.fetchedAt) / 1000),
        error: errorMessage(err),
      });
      return { snapshot, cacheStatus: 'stale' };
    }
    throw err;
  }
}

function modelsCacheEntry(cacheKey: ModelsCacheKey, identity: string): ModelsCacheEntry {
  const existing = modelsCache.get(cacheKey);
  if (existing && !existing.retired) return existing;
  // Keep only the latest credential snapshot per identity. Old live refreshes remain
  // joinable until they settle, but cannot restore their retired snapshots afterward.
  for (const [key, entry] of modelsCache) {
    if (entry.identity !== identity || key === cacheKey) continue;
    entry.retired = true;
    entry.snapshot = undefined;
    if (!entry.refresh) modelsCache.delete(key);
  }
  if (existing) {
    existing.retired = false;
    return existing;
  }
  const created: ModelsCacheEntry = { identity };
  modelsCache.set(cacheKey, created);
  return created;
}

function refreshModelsSnapshot(
  cacheKey: ModelsCacheKey,
  copilot: CopilotAuthContext,
  entry: ModelsCacheEntry,
  diagnostics?: ErrorDiagnosticContext,
  signal?: AbortSignal,
): Promise<ModelsSnapshot> {
  signal?.throwIfAborted();
  const existing = entry.refresh;
  const refresh: ModelsRefresh = existing ?? { controller: new AbortController(), waiters: new Set<ModelsWaiter>() };
  entry.refresh = refresh;
  const promise = new Promise<ModelsSnapshot>((resolve, reject) => {
    const waiter: ModelsWaiter = { resolve, reject, cleanup: () => signal?.removeEventListener('abort', abort) };
    const abort = () => {
      refresh.waiters.delete(waiter);
      waiter.cleanup();
      reject(signal!.reason);
      if (refresh.waiters.size === 0) {
        // Detach immediately: a new caller must not join the cancelled refresh.
        if (entry.refresh === refresh) entry.refresh = undefined;
        clearTimeout(refresh.timer);
        if (entry.retired && modelsCache.get(cacheKey) === entry) modelsCache.delete(cacheKey);
        refresh.controller.abort(signal!.reason);
      }
    };
    refresh.waiters.add(waiter);
    signal?.addEventListener('abort', abort, { once: true });
  });
  if (!existing) {
    refresh.timer = setTimeout(() => {
      const error = new CopilotApiError('List models refresh timed out.', 504);
      // Expire the waiters first, then abort work that no longer has any consumers.
      settleModelsRefresh(cacheKey, entry, refresh, { error });
      refresh.controller.abort(error);
    }, MODELS_REFRESH_TIMEOUT_MS);
    refresh.timer.unref();
    void fetchModels(copilot, diagnostics, refresh.controller.signal)
      .then((models) => {
        // Also guard against a transport that completes after it was cancelled.
        refresh.controller.signal.throwIfAborted();
        const now = Date.now();
        const snapshot: ModelsSnapshot = {
          models,
          modelIndex: buildModelIdIndex(models),
          pathMap: buildPathMap(models),
          fetchedAt: now,
          expiresAt: now + MODELS_CACHE_TTL_MS,
        };
        if (!entry.retired) entry.snapshot = snapshot;
        modelsCacheLogger.info('refresh-done', 'Refreshed Copilot models cache', {
          cacheKey,
          modelCount: models.length,
          ttlSeconds: Math.round(MODELS_CACHE_TTL_MS / 1000),
        });
        settleModelsRefresh(cacheKey, entry, refresh, { snapshot });
      })
      .catch((error: unknown) => settleModelsRefresh(cacheKey, entry, refresh, { error }));
  }
  return promise;
}

function settleModelsRefresh(cacheKey: ModelsCacheKey, entry: ModelsCacheEntry, refresh: ModelsRefresh, result: { snapshot: ModelsSnapshot } | { error: unknown }): void {
  if (entry.refresh === refresh) entry.refresh = undefined;
  if (entry.retired && !entry.refresh && modelsCache.get(cacheKey) === entry) modelsCache.delete(cacheKey);
  clearTimeout(refresh.timer);
  for (const waiter of refresh.waiters) {
    waiter.cleanup();
    if ('snapshot' in result) waiter.resolve(result.snapshot);
    else waiter.reject(result.error);
  }
  refresh.waiters.clear();
}

function buildPathMap(models: ModelInfo[]): Map<string, CopilotApiPath[]> {
  const pathMap = new Map<string, CopilotApiPath[]>();
  for (const model of models) pathMap.set(model.id, inferSupportedPaths(model));
  return pathMap;
}

function modelPathError(model: string, path: CopilotApiPath, supportedPaths: CopilotApiPath[] | undefined): CopilotModelPathError {
  if (!supportedPaths) return new CopilotModelPathError(`Unknown Copilot model "${model}". Check GET /v1/models for available models.`);
  if (supportedPaths.length === 0) {
    return new CopilotModelPathError(
      `Cannot determine a supported Copilot LLM API path for model "${model}". Check GET /v1/models for model metadata.`,
    );
  }
  return new CopilotModelPathError(`Model "${model}" is not available on ${path}. Supported path(s): ${supportedPaths.join(', ')}.`);
}

function modelsCacheKey(copilot: CopilotAuthContext): ModelsCacheKey {
  // Never retain or log a raw credential, or share a snapshot across credentials/endpoints.
  // The enterprise prefix keeps numeric GitHub user IDs of different GitHub instances apart (design §6).
  const parts = [copilot.enterpriseId ?? '', copilot.identity, copilot.api.replace(/\/+$/, ''), copilot.accessToken];
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function executeWithDiagnostics(
  request: PreparedCopilotRequest,
  diagnostics: ErrorDiagnosticContext | undefined,
  signal?: AbortSignal,
): Promise<Response> {
  try {
    return await executePreparedCopilotRequest(request, signal);
  } catch (err) {
    if (diagnostics) await recordFetchFailure(diagnostics, request, err);
    throw err;
  }
}

async function readWithDiagnostics(
  request: PreparedCopilotRequest,
  response: Response,
  diagnostics: ErrorDiagnosticContext | undefined,
  signal?: AbortSignal,
): Promise<{ buffer: Buffer; capture: CapturedResponseBody }> {
  const reader = response.body?.getReader();
  if (!reader) {
    signal?.throwIfAborted();
    return {
      buffer: Buffer.alloc(0),
      capture: { buffer: Buffer.alloc(0), byteLength: 0, complete: true, truncated: false },
    };
  }
  const cancel = () => { void reader.cancel(signal?.reason).catch(() => {}); };
  signal?.addEventListener('abort', cancel, { once: true });
  const capture = new DiagnosticBodyCapture();
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  try {
    signal?.throwIfAborted();
    for (;;) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > MODELS_RESPONSE_MAX_BYTES) throw new CopilotApiError('List models response exceeds 8 MiB.', 502);
      chunks.push(Buffer.from(value));
      capture.add(value);
    }
  } catch (err) {
    void reader.cancel(err).catch(() => {});
    const partial = capture.result(false);
    if (diagnostics) await recordStreamFailure(diagnostics, request, response, partial, err);
    throw err;
  } finally {
    signal?.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
  return {
    buffer: Buffer.concat(chunks, totalBytes),
    capture: capture.result(true),
  };
}

function copilotHeaders(
  copilot: CopilotAuthContext,
  acceptsStream = false,
  options: ForwardCopilotRequestOptions = {},
): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${copilot.accessToken}`,
    'Content-Type': 'application/json',
    Accept: acceptsStream ? 'text/event-stream' : 'application/json',
    'Openai-Intent': 'conversation-edits',
    'X-Request-Id': randomUUID(),
    'User-Agent': config.opencodeUserAgent,
    'X-GitHub-Api-Version': config.githubApiVersion,
    'x-initiator': options.initiator ?? 'user',
  };
  if (options.anthropicVersion) headers['anthropic-version'] = options.anthropicVersion;
  if (options.anthropicBeta) headers['anthropic-beta'] = options.anthropicBeta;
  if (options.visionRequest) headers['Copilot-Vision-Request'] = 'true';
  if (options.interactionId) headers['X-Interaction-Id'] = options.interactionId;
  if (options.interactionType) headers['X-Interaction-Type'] = options.interactionType;
  return headers;
}

function modelHeaders(copilot: CopilotAuthContext): Record<string, string> {
  return {
    Authorization: `Bearer ${copilot.accessToken}`,
    Accept: 'application/json',
    'User-Agent': config.opencodeUserAgent,
    'X-GitHub-Api-Version': config.githubApiVersion,
  };
}

function copilotUrl(copilot: CopilotAuthContext, path: string): string {
  return `${copilot.api.replace(/\/+$/, '')}${path}`;
}

function inferSupportedPaths(model: ModelInfo): CopilotApiPath[] {
  const metadataPaths = collectMetadataPathHints(model);
  if (metadataPaths.length > 0) return metadataPaths;
  const id = model.id.toLowerCase();
  if (/\b(claude|anthropic)\b/.test(id)) return ['/v1/messages'];
  if (/(^|[-_.])gpt[-_.]?5($|[-_.])|(^|[-_.])codex($|[-_.])|(^|[-_.])o\d($|[-_.])/.test(id)) return ['/responses'];
  if (/\b(gpt|openai|gemini|llama|mistral)\b/.test(id)) return ['/chat/completions'];
  if (capabilityType(model) === 'chat') return ['/chat/completions'];
  return [];
}

function modelCapabilityPath(path: CopilotApiPath): CopilotApiPath {
  return path === '/v1/messages/count_tokens' ? '/v1/messages' : path;
}

function capabilityType(model: ModelInfo): string | undefined {
  const capabilities = model.capabilities;
  if (!capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities)) return undefined;
  const type = (capabilities as Record<string, unknown>).type;
  return typeof type === 'string' ? type.toLowerCase() : undefined;
}

function collectMetadataPathHints(value: unknown, key = ''): CopilotApiPath[] {
  const found = new Set<CopilotApiPath>();
  collectMetadataPathHintsInto(value, key, found);
  return [...found];
}

function collectMetadataPathHintsInto(value: unknown, key: string, found: Set<CopilotApiPath>): void {
  if (typeof value === 'string') {
    const path = pathHintFromString(value, key);
    if (path) found.add(path);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectMetadataPathHintsInto(item, key, found);
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [childKey, childValue] of Object.entries(value)) collectMetadataPathHintsInto(childValue, childKey, found);
}

function pathHintFromString(value: string, key: string): CopilotApiPath | undefined {
  const normalized = value.trim().toLowerCase();
  const normalizedKey = key.toLowerCase();
  if (normalized.includes('/chat/completions') || normalized.includes('chat_completions')) return '/chat/completions';
  if (normalized.includes('/v1/messages') || normalized.includes('anthropic_messages')) return '/v1/messages';
  if (normalized.includes('/responses') || normalized.includes('responses_api')) return '/responses';
  if (!/(endpoint|api|path|route|capabilit)/.test(normalizedKey)) return undefined;
  if (/^chat[-_. ]?completions$/.test(normalized)) return '/chat/completions';
  if (/^(v1[-_/])?messages$/.test(normalized) || normalized === 'anthropic') return '/v1/messages';
  if (normalized === 'responses' || normalized === 'response') return '/responses';
  return undefined;
}
