import { TextDecoder } from 'node:util';
import { once } from 'node:events';
import express, { Router, type NextFunction, type Request, type Response } from 'express';
import { apiError, type EnterpriseId } from '@ghcp/shared';
import { recordRequestStat as persistRequestStat } from '../db/requestStatsRepo.js';
import type { RecordRequestStatInput } from '../db/storageTypes.js';
import { Logger } from '../logger.js';
import {
  DiagnosticBodyCapture,
  createErrorDiagnosticContext,
  recordFetchFailure,
  recordHttpFailure,
  recordStreamFailure,
  type CapturedResponseBody,
  type ErrorDiagnosticContext,
} from '../diagnostics/errorDiagnostics.js';
import { copilotAuthManager, CopilotAuthNotReadyError } from '../copilot/copilotAuthManager.js';
import {
  executePreparedCopilotRequest,
  listModels,
  modelSupportsPath,
  prepareCopilotRequest,
  resolveCopilotModel,
  CopilotApiError,
  CopilotModelPathError,
  type CopilotApiPath,
  type ForwardCopilotRequestOptions,
  type ModelInfo,
  type PreparedCopilotRequest,
} from '../copilot/copilotClient.js';
import {
  evictImageAttachments,
  postChatAttachment,
  prepareImageAttachments,
  sanitizeAttachmentName,
  withinRequestBodyLimit,
} from '../copilot/imageAttachments.js';
import {
  estimateInputTokens,
  isTokenCountFallbackStatus,
  prepareClaudeCodeMessagesRequest,
  replaceToolSearchBeta,
  shouldTranslateWebSearchError,
  webSearchUnsupportedMessage,
} from './claudeCodeCompat.js';
import { resolveClaudeCodeOptimized } from './claudeCodeMode.js';
import { containsImageContent } from './imageContent.js';
import { resolveRequestIntent } from './requestIntent.js';
import { toCanonicalModelId, toCanonicalRequestedModelId, withCanonicalModelIds } from '../copilot/modelIds.js';
import { evaluateDangerousToolUses, type ClassifierCallRecord } from '../copilot/safeguardsClassifier.js';
import { resolveInteractionId } from './interactionId.js';
import {
  extractAndStripSafeguards,
  extractToolUsesFromMessageResponse,
  stripDangerousToolUseBetas,
  unavailableSafeguardResults,
  type PendingToolUse,
  type SafeguardResultEntry,
  type SafeguardsRequestContext,
} from './safeguards.js';
import { SafeguardsSseRelay } from './safeguardsStream.js';
import { inBandErrorOfJson, inBandErrorOfSseEvent } from './inBandError.js';
import {
  poolRequest,
  rememberAccountEnterprise,
  statIdentity,
  withPoolOperation,
  type PoolRequest,
} from '../userPool/runtime.js';
import { UserPoolError } from '../userPool/config.js';
import { isMysqlStorageUnavailable } from '../userPool/mysqlDeadline.js';
import { isSuccessfulJson, StreamCompletion } from '../userPool/responseCompletion.js';
import { getAccount } from '../db/accountsRepo.js';
import { config } from '../config.js';
import type { CopilotAuthContext } from '../copilot/copilotAuth.js';
import { directModeEnterprise, requireProxyEnterprise } from '../enterprises.js';
import { summarizeHttpFailure } from '../diagnostics/httpFailureSummary.js';

export const compatibleRouter = Router();
const requestStatsLogger = new Logger('request-stats');
const attachmentLogger = new Logger('attachment-upload');
const ATTACHMENT_UPLOAD_LIMIT_BYTES = 20 * 1024 * 1024;
const MIME_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i;
// Copilot answers these when a request carries an attachment URL it cannot use (expired, unknown, invalid).
const ATTACHMENT_REJECTION_STATUSES = new Set([400, 404, 422]);

interface UsageStats {
  inputTokens?: number;
  outputTokens?: number;
  cacheTokens?: number;
  cacheInputTokens?: number;
  cacheWriteTokens?: number;
}

compatibleRouter.get('/v1/models', async (req, res) => withPoolOperation(res, () => handleModels(req, res)));

async function handleModels(req: Request, res: Response): Promise<void> {
  const identity = requireIdentity(req, res);
  if (!identity) return;
  const claudeCodeOptimized = requireClaudeCodeOptimized(req, res);
  if (claudeCodeOptimized === undefined) return;
  let accessToken: string | undefined;
  try {
    const context = poolRequest(res);
    const copilot = await requestAuth(res, identity);
    accessToken = copilot.accessToken;
    const useCache = req.get('x-cache')?.trim().toLowerCase() !== 'false';
    const diagnostics = createErrorDiagnosticContext(req, identity, '/v1/models');
    diagnostics.enterpriseId = copilot.enterpriseId;
    const models = await listModels(copilot, { useCache, diagnostics, signal: context?.controller.signal });
    context?.controller.signal.throwIfAborted();
    const visibleModels = withCanonicalModelIds(
      claudeCodeOptimized ? models.filter((m) => modelSupportsPath(m, '/v1/messages')) : models,
    );
    await recordRequestStat({ ...statIdentity(res, identity), path: '/v1/models', success: true });
    if (claudeCodeOptimized) {
      const data = visibleModels.map(toClaudeCodeModel);
      res.json({
        data,
        has_more: false,
        first_id: data[0]?.id ?? null,
        last_id: data[data.length - 1]?.id ?? null,
      });
      return;
    }
    res.json({ object: 'list', data: visibleModels.map((m) => ({ object: 'model', owned_by: 'github-copilot', ...m })) });
  } catch (err) {
    try {
      await handlePoolFailure(poolRequest(res), accessToken, err);
      if (!poolRequest(res)) await invalidateUnauthorizedAuth(identity, accessToken, err);
    } catch (storageError) {
      // Recovery is itself a storage operation; keep its outage inside the JSON
      // error path without hiding unrelated recovery/application failures.
      if (!isMysqlStorageUnavailable(storageError)) throw storageError;
      err = storageError;
    }
    await recordRequestStat({ ...statIdentity(res, identity), path: '/v1/models', success: false, failureReason: errorMessage(err) });
    if (!res.headersSent && !res.destroyed) sendCompatibleError(req, res, err);
  }
}

compatibleRouter.post('/chat/completions', async (req, res) => {
  await withPoolOperation(res, () => handleForward(req, res, '/chat/completions'));
});

compatibleRouter.post('/responses', async (req, res) => {
  await withPoolOperation(res, () => handleForward(req, res, '/responses'));
});

compatibleRouter.post('/v1/messages/count_tokens', async (req, res) => {
  const claudeCodeOptimized = requireClaudeCodeOptimized(req, res);
  if (claudeCodeOptimized === undefined) return;
  if (!claudeCodeOptimized) {
    sendUnsupportedCompatiblePath(req, res, claudeCodeOptimized);
    return;
  }
  await withPoolOperation(res, () => handleCountTokens(req, res, claudeCodeOptimized));
});

compatibleRouter.post('/v1/messages', async (req, res) => {
  await withPoolOperation(res, () => handleForward(req, res, '/v1/messages'));
});

compatibleRouter.post(
  '/copilot/chat/attachments',
  skipWhenImageUploadDisabled,
  express.raw({ type: 'application/octet-stream', limit: ATTACHMENT_UPLOAD_LIMIT_BYTES }),
  handleAttachmentUpload,
);

compatibleRouter.use('/v1/files', handleFilesApiUnsupported);

function skipWhenImageUploadDisabled(_req: Request, _res: Response, next: NextFunction): void {
  // Falls through to the app's 404 handler, as if the route did not exist.
  if (config.imageUploadMode === 'off') {
    next('route');
    return;
  }
  next();
}

async function handleAttachmentUpload(req: Request, res: Response): Promise<void> {
  const identity = requireIdentity(req, res);
  if (!identity) return;
  if (!Buffer.isBuffer(req.body)) {
    sendOpenAiLikeError(req, res, 415, 'Content-Type must be application/octet-stream.', 'invalid_request_error');
    return;
  }
  const data = req.body;
  if (data.byteLength === 0) {
    sendOpenAiLikeError(req, res, 400, 'Request body must contain the attachment bytes.', 'invalid_request_error');
    return;
  }
  const contentType = req.query.content_type;
  if (typeof contentType !== 'string' || !MIME_TYPE.test(contentType)) {
    sendOpenAiLikeError(req, res, 400, 'Query parameter "content_type" must be a MIME type such as image/png.', 'invalid_request_error');
    return;
  }
  const name = sanitizeAttachmentName(typeof req.query.name === 'string' ? req.query.name : '');
  const logFields = { identity, bytes: data.byteLength, contentType };
  try {
    const copilot = await copilotAuthManager.getAuth(identity);
    // The OAuth token is deliberately not invalidated on 401: the upload host may differ from the Copilot API.
    const upstream = await postChatAttachment(copilot, { data, name, contentType });
    const payload = Buffer.from(await upstream.arrayBuffer());
    attachmentLogger.info('attachment-upload-proxied', 'Proxied a Copilot chat attachment upload', {
      ...logFields,
      status: upstream.status,
    });
    res.status(upstream.status);
    res.setHeader('content-type', upstream.headers.get('content-type') ?? 'application/json');
    res.send(payload);
  } catch (err) {
    attachmentLogger.warn('attachment-upload-failed', 'Failed to proxy a Copilot chat attachment upload', {
      ...logFields,
      error: errorMessage(err),
    });
    if (!res.headersSent) sendCompatibleError(req, res, err);
  }
}

function handleFilesApiUnsupported(req: Request, res: Response, next: NextFunction): void {
  const claudeCodeOptimized = requireClaudeCodeOptimized(req, res);
  if (claudeCodeOptimized === undefined) return;
  if (!claudeCodeOptimized) {
    next();
    return;
  }
  sendAnthropicError(
    res,
    404,
    'not_supported',
    'The Anthropic Files API is not supported by the GitHub Copilot backend. Disable Claude Code features that require /v1/files or use a separate Anthropic-compatible file service.',
  );
}

async function handleForward(req: Request, res: Response, path: CopilotApiPath): Promise<void> {
  const identity = requireIdentity(req, res);
  if (!identity) return;
  const claudeCodeOptimized = requireClaudeCodeOptimized(req, res);
  if (claudeCodeOptimized === undefined) return;
  const body = readJsonObject(req.body);
  if (!body) {
    sendOpenAiLikeError(req, res, 400, 'Request body must be a JSON object.', 'invalid_request_error');
    return;
  }
  const requestedModel = typeof body.model === 'string' ? body.model : undefined;
  const canonicalRequestedModel = requestedModel ? toCanonicalRequestedModelId(requestedModel) : undefined;
  try {
    if (!requestedModel) throw new CopilotModelPathError('Request body must include a string "model".');
    const prepared = prepareForward(req, identity, path, body, claudeCodeOptimized);
    if (prepared.preflightError) {
      await recordRequestStat({ ...statIdentity(res, identity), path, model: canonicalRequestedModel, success: false, failureReason: prepared.preflightError.message });
      sendAnthropicError(res, prepared.preflightError.status, prepared.preflightError.type, prepared.preflightError.message);
      return;
    }
    const preparedModel = typeof prepared.body.model === 'string' ? prepared.body.model : requestedModel;
    const diagnostics = createErrorDiagnosticContext(req, identity, path, canonicalRequestedModel);
    const upstream = await forwardAuthenticated(
      res, identity, path, prepared.body, preparedModel, diagnostics, prepared.forwardOptions,
    );
    if (upstream.tokenValid) {
      await sendUpstreamContentRejection(req, res, upstream.response, upstream.request,
        { ...statIdentity(res, identity), path, model: upstream.canonicalModel }, diagnostics);
      return;
    }
    await pipeAndRecord(upstream.response, upstream.request, res, { ...statIdentity(res, identity), path, model: upstream.canonicalModel }, diagnostics, {
      ...prepared.pipeOptions,
      canonicalModel: upstream.canonicalModel,
      // The classifier reuses the credential that served this request: the leased member in pool mode.
      safeguards: prepared.safeguards ? safeguardsEvaluator(req, res, identity, upstream.copilot, prepared.safeguards) : undefined,
    });
  } catch (err) {
    if (!(err instanceof HandledUpstreamStreamError)) {
      await recordRequestStat({ ...statIdentity(res, identity), path, model: canonicalRequestedModel, success: false, failureReason: errorMessage(err) });
    }
    const responseError = err instanceof HandledUpstreamStreamError ? err.cause : err;
    if (!res.headersSent && !res.destroyed) sendCompatibleError(req, res, responseError);
    else if (!res.writableEnded) res.end();
  }
}

async function handleCountTokens(req: Request, res: Response, claudeCodeOptimized: boolean): Promise<void> {
  const identity = requireIdentity(req, res);
  if (!identity) return;
  const path: CopilotApiPath = '/v1/messages/count_tokens';
  const body = readJsonObject(req.body);
  if (!body) {
    sendOpenAiLikeError(req, res, 400, 'Request body must be a JSON object.', 'invalid_request_error');
    return;
  }
  const requestedModel = typeof body.model === 'string' ? body.model : undefined;
  const canonicalRequestedModel = requestedModel ? toCanonicalRequestedModelId(requestedModel) : undefined;
  try {
    if (!requestedModel) throw new CopilotModelPathError('Request body must include a string "model".');
    const prepared = prepareForward(req, identity, path, body, claudeCodeOptimized);
    if (prepared.preflightError) {
      await recordRequestStat({ ...statIdentity(res, identity), path, model: canonicalRequestedModel, success: false, failureReason: prepared.preflightError.message });
      sendAnthropicError(res, prepared.preflightError.status, prepared.preflightError.type, prepared.preflightError.message);
      return;
    }
    const preparedModel = typeof prepared.body.model === 'string' ? prepared.body.model : requestedModel;
    const diagnostics = createErrorDiagnosticContext(req, identity, path, canonicalRequestedModel);
    const upstream = await forwardAuthenticated(
      res, identity, path, prepared.body, preparedModel, diagnostics, prepared.forwardOptions,
    );
    if (upstream.tokenValid) {
      await sendUpstreamContentRejection(req, res, upstream.response, upstream.request,
        { ...statIdentity(res, identity), path, model: upstream.canonicalModel }, diagnostics);
      return;
    }
    if (isTokenCountFallbackStatus(upstream.response.status)) {
      await recordTokenCountFallbackFailure(upstream.response, upstream.request, diagnostics);
      const inputTokens = estimateInputTokens(upstream.body);
      await recordRequestStat({ ...statIdentity(res, identity), path, model: upstream.canonicalModel, success: true, inputTokens });
      res.json({ input_tokens: inputTokens });
      return;
    }
    await pipeAndRecord(upstream.response, upstream.request, res, { ...statIdentity(res, identity), path, model: upstream.canonicalModel }, diagnostics, {
      ...prepared.pipeOptions,
      canonicalModel: upstream.canonicalModel,
    });
  } catch (err) {
    if (!(err instanceof HandledUpstreamStreamError)) {
      await recordRequestStat({ ...statIdentity(res, identity), path, model: canonicalRequestedModel, success: false, failureReason: errorMessage(err) });
    }
    const responseError = err instanceof HandledUpstreamStreamError ? err.cause : err;
    if (!res.headersSent && !res.destroyed) sendCompatibleError(req, res, responseError);
    else if (!res.writableEnded) res.end();
  }
}

export async function recordTokenCountFallbackFailure(
  upstream: globalThis.Response,
  upstreamRequest: PreparedCopilotRequest,
  diagnostics: ErrorDiagnosticContext,
): Promise<void> {
  if (!upstream.body) {
    await recordHttpFailure(diagnostics, upstreamRequest, upstream);
    return;
  }
  try {
    const body = await readBufferedBody(upstream.body);
    await recordHttpFailure(diagnostics, upstreamRequest, upstream, body.capture);
  } catch (err) {
    if (!(err instanceof ResponseStreamReadError)) throw err;
    await recordStreamFailure(diagnostics, upstreamRequest, upstream, err.capture, err.cause);
  }
}

/**
 * `identity` is the account that serves the request (the leased member in pool mode), so the deterministic
 * X-Interaction-Id never correlates conversations across Copilot accounts or enterprises.
 */
function prepareForward(
  req: Request,
  identity: string,
  path: CopilotApiPath,
  body: Record<string, unknown>,
  claudeCodeOptimized: boolean,
): {
  body: Record<string, unknown>;
  forwardOptions?: ForwardCopilotRequestOptions;
  pipeOptions?: PipeOptions;
  safeguards?: SafeguardsRequestContext;
  preflightError?: { status: number; type: string; message: string };
} {
  const getHeader = (name: string): string | undefined => req.get(name);
  if (!claudeCodeOptimized || !path.startsWith('/v1/messages')) {
    const intent = resolveRequestIntent(path, body, getHeader);
    const interactionId = resolveInteractionId(identity, path, body, getHeader);
    const requestModel = typeof body.model === 'string' ? body.model : '';
    const extracted = extractAndStripSafeguards(path, body, config.safeguardsMode, { requestModel, interactionId });
    return {
      body: extracted.body,
      forwardOptions: {
        initiator: intent.initiator,
        interactionType: intent.interactionType,
        interactionId,
        ...(path === '/v1/messages' ? {
          anthropicVersion: req.get('anthropic-version'),
          // `safeguards` and the dangerous-tool-use-* betas are stripped (or passed through) as a pair.
          anthropicBeta: replaceToolSearchBeta(config.safeguardsMode === 'off' ? req.get('anthropic-beta') : stripDangerousToolUseBetas(req.get('anthropic-beta'))),
        } : {}),
        visionRequest: containsImageContent(path, extracted.body),
      },
      safeguards: extracted.safeguards,
    };
  }
  const prepared = prepareClaudeCodeMessagesRequest(req, body, { tokenCounting: path === '/v1/messages/count_tokens' });
  const interactionId = resolveInteractionId(identity, path, prepared.body, getHeader);
  const requestModel = typeof prepared.body.model === 'string' ? prepared.body.model : '';
  const extracted = extractAndStripSafeguards(path, prepared.body, config.safeguardsMode, {
    requestModel,
    interactionId,
    transcriptMessages: body.messages,
  });
  return {
    body: extracted.body,
    forwardOptions: { ...prepared.forwardOptions, interactionId },
    pipeOptions: { claudeCodeOptimized: true, requestBody: extracted.body },
    safeguards: extracted.safeguards,
    preflightError: prepared.preflightError,
  };
}

async function forwardAuthenticated(
  res: Response,
  identity: string,
  path: CopilotApiPath,
  body: Record<string, unknown>,
  requestedModel: string,
  diagnostics: ErrorDiagnosticContext,
  options?: ForwardCopilotRequestOptions,
): Promise<{
  copilot: CopilotAuthContext;
  response: globalThis.Response;
  request: PreparedCopilotRequest;
  body: Record<string, unknown>;
  canonicalModel: string;
  /** Upstream answered 401 but GET /models confirmed the credential: Copilot rejected the request content. */
  tokenValid: boolean;
}> {
  const context = poolRequest(res);
  const copilot = await requestAuth(res, identity);
  diagnostics.enterpriseId = copilot.enterpriseId;
  let resolved;
  try {
    resolved = await resolveCopilotModel(copilot, path, requestedModel, diagnostics, context?.controller.signal);
    context?.controller.signal.throwIfAborted();
    if (context && !await context.store.heartbeat(context.held)) throw new UserPoolError(503, 'member_unavailable');
  } catch (err) {
    await handlePoolFailure(context, copilot.accessToken, err);
    if (!context) await invalidateUnauthorizedAuth(identity, copilot.accessToken, err);
    throw err;
  }
  diagnostics.model = resolved.canonicalId;
  // Inline images are uploaded with the leased (or direct) account's own token and replaced by attachment URLs.
  const inlineBody = { ...body, model: resolved.upstreamId };
  const attachments = await prepareImageAttachments(copilot, path, inlineBody);
  let upstreamBody = attachments.body;
  if (context && attachments.attachmentKeys.length > 0) {
    // Uploads can take a while; the lease must still be held before the inference starts.
    context.controller.signal.throwIfAborted();
    if (!await context.store.heartbeat(context.held)) throw new UserPoolError(503, 'member_unavailable');
  }
  const execute = async (forwardBody: Record<string, unknown>) => {
    const prepared = prepareCopilotRequest(copilot, path, forwardBody, options);
    try {
      return { request: prepared, response: await executePreparedCopilotRequest(prepared, context?.controller.signal) };
    } catch (err) {
      await recordFetchFailure(diagnostics, prepared, err);
      throw err;
    }
  };
  let { request, response } = await execute(upstreamBody);
  if (attachments.attachmentKeys.length > 0 && ATTACHMENT_REJECTION_STATUSES.has(response.status)) {
    // Evicting lets later requests re-upload instead of reusing a URL Copilot may not resolve.
    evictImageAttachments(identity, attachments.attachmentKeys);
    // Copilot may fail to resolve attachment URLs (or reject them) although the same images inline are fine:
    // retry once with the client's inline images, unless that body is over the gateway limit anyway.
    if (withinRequestBodyLimit(path, inlineBody)) {
      const rejection = await response.text().catch((err: unknown) => `(unreadable: ${String(err)})`);
      attachmentLogger.warn('inline-retry', 'Copilot rejected a request with attachment URLs; retrying once with inline images', {
        identity,
        path,
        status: response.status,
        attachments: attachments.attachmentKeys.length,
        response: rejection.slice(0, 200),
      });
      upstreamBody = inlineBody;
      ({ request, response } = await execute(upstreamBody));
    }
  }
  let tokenValid = false;
  if (response.status === 401) {
    // Re-checked with the same token against the same enterprise: only a confirmed 401 clears the direct
    // account's token or schedules the pool member's reauthorization; a valid or unverifiable token is kept.
    const verdict = await copilotAuthManager.handleUpstreamUnauthorized(
      copilot,
      context ? () => context.store.recoverUnauthorized(context.held, copilot.accessToken) : undefined,
    );
    tokenValid = verdict === 'token_valid';
  } else if (response.status === 429 && context) {
    await context.store.cool(identity, retryAfterSeconds(response.headers.get('retry-after'), context.options.retryAfterSeconds), context.held);
  }
  return { copilot, response, request, body: upstreamBody, canonicalModel: resolved.canonicalId, tokenValid };
}

/**
 * Upstream answered 401 although GET /models accepted the same token, so Copilot rejected the request content
 * (e.g. Responses history items produced by another account). The client gets a request error; the upstream
 * 401 is still recorded in diagnostics and request statistics. A pool member is neither invalidated nor cooled.
 */
async function sendUpstreamContentRejection(
  req: Request,
  res: Response,
  upstream: globalThis.Response,
  upstreamRequest: PreparedCopilotRequest,
  stat: { identity: string; path: CopilotApiPath; model?: string },
  diagnostics: ErrorDiagnosticContext,
): Promise<void> {
  const context = poolRequest(res);
  let text = '';
  let failureReason: string;
  if (!upstream.body) {
    failureReason = await recordHttpFailureSummary(diagnostics, upstreamRequest, upstream);
  } else {
    try {
      const body = await readBufferedBody(upstream.body);
      failureReason = await recordHttpFailureSummary(diagnostics, upstreamRequest, upstream, body.capture);
      text = body.buffer.toString('utf8');
    } catch (err) {
      if (!(err instanceof ResponseStreamReadError)) throw err;
      const diagnosticId = await recordStreamFailure(diagnostics, upstreamRequest, upstream, err.capture, err.cause);
      failureReason = `Upstream stream failed (${diagnosticId}): ${errorMessage(err.cause)}`;
    }
  }
  context?.controller.signal.throwIfAborted();
  if (context) context.upstreamComplete = true;
  const detail = upstreamErrorMessage(text);
  const message = 'Copilot rejected the request content with HTTP 401 although the account credential is valid'
    + (detail ? `: ${detail}${/[.!?。]$/.test(detail) ? '' : '.'}` : '.')
    + ' The request may carry conversation history (e.g. Responses items) produced by another account; start a new session or remove those items.';
  sendOpenAiLikeError(req, res, 400, message, 'invalid_request_error');
  await recordRequestStat({ ...stat, success: false, failureReason });
}

function upstreamErrorMessage(text: string): string {
  let message = text.trim();
  try {
    const error = recordField(recordField(JSON.parse(message))?.error);
    const nested = stringField(error?.message)?.trim();
    if (nested) message = nested;
  } catch {
    // Not JSON; keep the raw text.
  }
  return message.length > 500 ? `${message.slice(0, 500)}…` : message;
}

/**
 * The Copilot credential and endpoint of the request's account (design §5.4): a caller lease uses its member's
 * enterprise, direct mode the account row's enterprise. The enterprise is remembered for request statistics.
 */
async function requestAuth(res: Response, identity: string): Promise<CopilotAuthContext> {
  const context = poolRequest(res);
  const copilot = context ? await leaseAuth(identity, context) : await copilotAuthManager.getAuth(identity);
  if (copilot.enterpriseId) rememberAccountEnterprise(res, copilot.enterpriseId);
  return copilot;
}

async function leaseAuth(identity: string, context: PoolRequest): Promise<CopilotAuthContext> {
  context.controller.signal.throwIfAborted();
  if (!await context.store.heartbeat(context.held)) throw new UserPoolError(503, 'member_unavailable');
  const account = await getAccount(identity);
  context.controller.signal.throwIfAborted();
  if (!account?.copilotOauthToken || account.copilotOauthStatus !== 'valid'
    || account.enterpriseId !== context.held.enterprise_id || !await context.store.heartbeat(context.held)) {
    throw new UserPoolError(503, 'member_unavailable');
  }
  const enterprise = requireProxyEnterprise(context.held.enterprise_id);
  return {
    identity,
    accessToken: account.copilotOauthToken,
    api: enterprise.endpoints.copilotApiBaseUrl,
    enterpriseId: enterprise.id,
    attachmentUploadUrl: enterprise.endpoints.attachmentUploadUrl,
  };
}

async function handlePoolFailure(context: PoolRequest | undefined, token: string | undefined, error: unknown): Promise<void> {
  if (!context || !(error instanceof CopilotApiError)) return;
  if (error.status === 401 && token) {
    await context.store.recoverUnauthorized(context.held, token);
  } else if (error.status === 429) {
    await context.store.cool(context.held.member_identity, retryAfterSeconds(error.retryAfter ?? null, context.options.retryAfterSeconds), context.held);
  }
}

function retryAfterSeconds(value: string | null, fallback: number): number {
  if (!value) return fallback;
  const seconds = /^\d+(?:\.\d+)?$/.test(value.trim())
    ? Number(value) : (Date.parse(value) - Date.now()) / 1000;
  return Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) : fallback;
}

export async function pipeAndRecord(
  upstream: globalThis.Response,
  upstreamRequest: PreparedCopilotRequest,
  res: Response,
  stat: { identity: string; path: CopilotApiPath; model?: string },
  diagnostics: ErrorDiagnosticContext,
  options: PipeOptions = {},
): Promise<void> {
  const context = poolRequest(res);
  context?.controller.signal.throwIfAborted();
  res.status(upstream.status);
  const contentType = upstream.headers.get('content-type') ?? 'application/json';
  res.setHeader('content-type', contentType);
  const retryAfter = upstream.headers.get('retry-after');
  if (retryAfter) res.setHeader('Retry-After', retryAfter);
  if (!upstream.body) {
    const failureReason = upstream.ok ? (context ? 'empty_upstream_body' : undefined)
      : await recordHttpFailureSummary(diagnostics, upstreamRequest, upstream);
    res.end();
    await recordRequestStat({ ...stat, success: upstream.ok && !context, failureReason });
    return;
  }
  const shouldBuffer = contentType.includes('application/json')
    || (!upstream.ok && (contentType.includes('text/event-stream') || options.claudeCodeOptimized));
  if (shouldBuffer) {
    let body: BufferedResponseBody;
    try {
      body = await readBufferedBody(upstream.body);
    } catch (err) {
      if (!(err instanceof ResponseStreamReadError)) throw err;
      await handleStreamReadFailure(upstream, upstreamRequest, res, stat, diagnostics, err);
      throw new HandledUpstreamStreamError(err.cause);
    }
    const failureReason = upstream.ok ? undefined
      : await recordHttpFailureSummary(diagnostics, upstreamRequest, upstream, body.capture);
    const text = body.buffer.toString('utf8');
    const inBandError = upstream.ok ? inBandErrorOfJson(text) : undefined;
    const inBandReason = inBandError
      ? await recordInBandFailure(diagnostics, upstreamRequest, upstream, body.capture, inBandError)
      : undefined;
    if (options.claudeCodeOptimized && shouldTranslateWebSearchError(upstream.status, text, options.requestBody)) {
      sendAnthropicError(res, 400, 'not_supported', webSearchUnsupportedMessage(options.requestBody));
      await recordRequestStat({ ...stat, success: false, failureReason });
      return;
    }
    context?.controller.signal.throwIfAborted();
    const success = upstream.ok && !inBandError && (!context || isSuccessfulJson(text));
    let outbound = canonicalizeJsonResponse(body.buffer, options.canonicalModel);
    if (success && options.safeguards) {
      // Runs while the lease is held: the pool deadline and heartbeat still cover the classifier call.
      outbound = await applyNonStreamingSafeguards(outbound, options.safeguards);
      context?.controller.signal.throwIfAborted();
    }
    if (context) {
      res.locals.poolSuccess = success;
      context.upstreamComplete = true;
    }
    if (!res.destroyed && !res.writableEnded) res.send(outbound);
    const usage = parseUsage(text);
    await recordRequestStat({
      ...stat,
      success,
      failureReason: success ? undefined : inBandReason ?? (upstream.ok ? 'invalid_upstream_body' : failureReason),
      ...usageStatFields(usage),
    });
    return;
  }
  const reader = upstream.body.getReader();
  const completion = context ? new StreamCompletion(stat.path) : undefined;
  const usage: UsageStats = {};
  const capture = new DiagnosticBodyCapture();
  const decoder = new TextDecoder();
  let sseBuffer = '';
  const filterCopilotDone = options.claudeCodeOptimized && contentType.includes('text/event-stream');
  const safeguardsRelay = upstream.ok && contentType.includes('text/event-stream') && options.safeguards
    ? new SafeguardsSseRelay({
      res,
      filterCopilotDone: Boolean(filterCopilotDone),
      onEvent: (eventText) => collectSseEventUsage(eventText, usage),
      rewrite: (eventText) => canonicalizeSseEvent(eventText, options.canonicalModel),
      evaluate: options.safeguards.evaluate,
    })
    : undefined;
  for (;;) {
    let result: { done: boolean; value?: Uint8Array };
    try {
      result = await reader.read();
    } catch (err) {
      safeguardsRelay?.abortFlush();
      const streamError = new ResponseStreamReadError(err, capture.result(false));
      await handleStreamReadFailure(upstream, upstreamRequest, res, stat, diagnostics, streamError);
      throw new HandledUpstreamStreamError(err);
    }
    if (result.done || !result.value) break;
    context?.controller.signal.throwIfAborted();
    completion?.add(result.value);
    capture.add(result.value);
    if (safeguardsRelay) {
      safeguardsRelay.push(decoder.decode(result.value, { stream: true }));
    } else if (filterCopilotDone) {
      sseBuffer = forwardSseEvents(sseBuffer + decoder.decode(result.value, { stream: true }), res, usage, options.canonicalModel);
    } else {
      sseBuffer = forwardSseEvents(sseBuffer + decoder.decode(result.value, { stream: true }), res, usage, options.canonicalModel, false);
    }
    if (context && (safeguardsRelay?.bufferedLength ?? sseBuffer.length) > 4 * 1024 * 1024) {
      context.controller.abort(new Error('Upstream SSE event exceeds size limit'));
      throw new Error('Upstream SSE event exceeds size limit');
    }
    if (context && res.writableNeedDrain) await once(res, 'drain', { signal: context.controller.signal });
  }
  const remaining = decoder.decode();
  if (safeguardsRelay) {
    if (remaining) safeguardsRelay.push(remaining);
    // Holds only the final message_delta/message_stop; the lease, deadline and heartbeat stay in force meanwhile.
    await safeguardsRelay.finish();
  } else if (filterCopilotDone) {
    if (remaining) sseBuffer = forwardSseEvents(sseBuffer + remaining, res, usage, options.canonicalModel);
    flushSseRemainder(sseBuffer, res, usage, options.canonicalModel, true);
  } else {
    if (remaining) sseBuffer = forwardSseEvents(sseBuffer + remaining, res, usage, options.canonicalModel, false);
    flushSseRemainder(sseBuffer, res, usage, options.canonicalModel, false);
  }
  const capturedBody = capture.result(true);
  // HTTP 200 streams can still end in an error (e.g. a Gemini choice with finish_reason "error"); the events were
  // relayed unchanged above, but the request is recorded as failed with a diagnostic.
  const inBandError = upstream.ok ? inBandStreamErrors.get(usage) : undefined;
  const failureReason = !upstream.ok
    ? await recordHttpFailureSummary(diagnostics, upstreamRequest, upstream, capturedBody)
    : inBandError ? await recordInBandFailure(diagnostics, upstreamRequest, upstream, capturedBody, inBandError) : undefined;
  context?.controller.signal.throwIfAborted();
  const success = upstream.ok && !inBandError && (!completion || completion.finish());
  if (context) {
    res.locals.poolSuccess = success;
    context.upstreamComplete = true;
  }
  if (!res.writableEnded) res.end();
  await recordRequestStat({
    ...stat,
    success,
    failureReason: success ? undefined : failureReason ?? 'incomplete_or_failed_stream',
    ...usageStatFields(usage),
  });
}

async function recordInBandFailure(
  diagnostics: ErrorDiagnosticContext,
  request: PreparedCopilotRequest,
  response: globalThis.Response,
  body: CapturedResponseBody,
  reason: string,
): Promise<string> {
  const diagnosticId = await recordStreamFailure(diagnostics, request, response, body,
    new Error(`Upstream reported an error inside an HTTP ${response.status} response: ${reason}`));
  return `Upstream in-band error (${diagnosticId}): ${reason}`;
}

async function recordHttpFailureSummary(
  diagnostics: ErrorDiagnosticContext,
  request: PreparedCopilotRequest,
  response: globalThis.Response,
  body?: CapturedResponseBody,
): Promise<string> {
  const diagnosticId = await recordHttpFailure(diagnostics, request, response, body);
  const sensitiveValues = [config.apiKey, config.internalApiToken];
  const addHeader = (name: string, value: string) => {
    if (!/(?:authorization|cookie|token|secret|password|api[-_]?key|identity)/i.test(name)) return;
    sensitiveValues.push(value);
    if (/authorization/i.test(name)) sensitiveValues.push(value.replace(/^\S+\s+/, ''));
    if (/cookie/i.test(name)) {
      for (const cookie of value.split(';')) {
        const separator = cookie.indexOf('=');
        if (separator !== -1) sensitiveValues.push(cookie.slice(separator + 1).trim());
      }
    }
  };
  for (const [name, value] of Object.entries(request.headers)) addHeader(name, value);
  for (let index = 0; index + 1 < diagnostics.inboundRequest.rawHeaders.length; index += 2) {
    addHeader(diagnostics.inboundRequest.rawHeaders[index]!, diagnostics.inboundRequest.rawHeaders[index + 1]!);
  }
  const addUrlSecrets = (url: string) => {
    try {
      const parsed = new URL(url, 'http://summary.invalid');
      for (const raw of [parsed.username, parsed.password]) {
        if (raw) { sensitiveValues.push(raw); try { sensitiveValues.push(decodeURIComponent(raw)); } catch { /* Keep encoded value. */ } }
      }
      for (const [name, value] of parsed.searchParams) addHeader(name, value);
    } catch { /* An invalid URL cannot supply additional redaction hints. */ }
  };
  addUrlSecrets(request.url);
  addUrlSecrets(diagnostics.inboundRequest.url);
  return summarizeHttpFailure({ status: response.status, contentType: response.headers.get('content-type') ?? undefined,
    body, sensitiveValues, diagnosticId });
}

interface PipeOptions {
  claudeCodeOptimized?: boolean;
  requestBody?: Record<string, unknown>;
  canonicalModel?: string;
  /** Claude Code auto mode: fills `safeguard_results` for the response's tool_use blocks. */
  safeguards?: SafeguardsEvaluator;
}

interface SafeguardsEvaluator {
  evaluate: (toolUses: PendingToolUse[]) => Promise<SafeguardResultEntry[]>;
}

/**
 * Binds the safeguards classifier to the account that served the user's request. In pool mode that is the leased
 * member's credential and enterprise endpoint; each classifier upstream call first re-verifies the lease, is
 * aborted by the pool request deadline and by client disconnect, and its 401/429 is handled like the main call's.
 */
function safeguardsEvaluator(
  req: Request,
  res: Response,
  identity: string,
  copilot: CopilotAuthContext,
  safeguards: SafeguardsRequestContext,
): SafeguardsEvaluator {
  const context = poolRequest(res);
  return {
    evaluate: (toolUses) => withResponseDisconnectSignal(res, (disconnect) => {
      const modelsDiagnostics = createErrorDiagnosticContext(req, identity, '/v1/models');
      modelsDiagnostics.enterpriseId = copilot.enterpriseId;
      return evaluateDangerousToolUses(copilot, safeguards, toolUses, {
        signal: context ? AbortSignal.any([disconnect, context.controller.signal]) : disconnect,
        diagnostics: modelsDiagnostics,
        beforeUpstreamCall: context ? () => assertLeaseHeld(context) : undefined,
        onModelsFailure: (err) => handleClassifierUpstreamFailure(context, identity, copilot, err),
        afterClassifierCall: (call) => recordClassifierCall(req, res, identity, copilot, call),
      });
    }),
  };
}

async function assertLeaseHeld(context: PoolRequest): Promise<void> {
  context.controller.signal.throwIfAborted();
  if (!await context.store.heartbeat(context.held)) throw new UserPoolError(503, 'member_unavailable');
}

async function handleClassifierUpstreamFailure(
  context: PoolRequest | undefined,
  identity: string,
  copilot: CopilotAuthContext,
  err: unknown,
): Promise<void> {
  await handlePoolFailure(context, copilot.accessToken, err);
  if (!context) await invalidateUnauthorizedAuth(identity, copilot.accessToken, err);
}

/** The classifier call is a Copilot request of its own: it gets a request statistic and error diagnostics. */
async function recordClassifierCall(
  req: Request,
  res: Response,
  identity: string,
  copilot: CopilotAuthContext,
  call: ClassifierCallRecord,
): Promise<void> {
  const model = toCanonicalModelId(call.model);
  const diagnostics = createErrorDiagnosticContext(req, identity, call.path, model);
  diagnostics.enterpriseId = copilot.enterpriseId;
  const stat = { ...statIdentity(res, identity), path: call.path, model };
  if (!call.response) {
    await recordFetchFailure(diagnostics, call.request, call.error);
    await recordRequestStat({ ...stat, success: false, failureReason: errorMessage(call.error) });
    return;
  }
  const capture = new DiagnosticBodyCapture();
  if (call.responseBody) capture.add(call.responseBody);
  if (call.error !== undefined) {
    const diagnosticId = await recordStreamFailure(diagnostics, call.request, call.response, capture.result(false), call.error);
    await recordRequestStat({ ...stat, success: false, failureReason: `Upstream stream failed (${diagnosticId}): ${errorMessage(call.error)}` });
    return;
  }
  if (!call.response.ok) {
    const failureReason = await recordHttpFailureSummary(diagnostics, call.request, call.response, capture.result(true));
    const status = call.response.status;
    await handleClassifierUpstreamFailure(poolRequest(res), identity, copilot,
      new CopilotApiError(`Safeguards classifier returned HTTP ${status}`, status, call.response.headers.get('retry-after') ?? undefined));
    await recordRequestStat({ ...stat, success: false, failureReason });
    return;
  }
  const usage = parseUsage(call.responseBody?.toString('utf8') ?? '');
  await recordRequestStat({ ...stat, success: true, ...usageStatFields(usage) });
}

async function applyNonStreamingSafeguards(buffer: Buffer, safeguards: SafeguardsEvaluator): Promise<Buffer> {
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = recordField(JSON.parse(buffer.toString('utf8')));
  } catch {
    return buffer;
  }
  if (!parsed || Array.isArray(parsed.safeguard_results)) return buffer;
  const extracted = extractToolUsesFromMessageResponse(parsed);
  const results = extracted.valid ? await safeguards.evaluate(extracted.toolUses) : unavailableSafeguardResults();
  return Buffer.from(JSON.stringify({ ...parsed, safeguard_results: results }), 'utf8');
}

async function withResponseDisconnectSignal<T>(res: Response, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) controller.abort();
  };
  if (res.destroyed && !res.writableEnded) controller.abort();
  if (typeof res.once === 'function') res.once('close', onClose);
  try {
    return await run(controller.signal);
  } finally {
    if (typeof res.off === 'function') res.off('close', onClose);
  }
}

interface BufferedResponseBody {
  buffer: Buffer;
  capture: CapturedResponseBody;
}

class ResponseStreamReadError extends Error {
  constructor(
    readonly cause: unknown,
    readonly capture: CapturedResponseBody,
  ) {
    super(errorMessage(cause));
    this.name = 'ResponseStreamReadError';
  }
}

class HandledUpstreamStreamError extends Error {
  constructor(readonly cause: unknown) {
    super(errorMessage(cause));
    this.name = 'HandledUpstreamStreamError';
  }
}

async function readBufferedBody(body: ReadableStream<Uint8Array>): Promise<BufferedResponseBody> {
  const reader = body.getReader();
  const capture = new DiagnosticBodyCapture();
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for (;;) {
    let result: { done: boolean; value?: Uint8Array };
    try {
      result = await reader.read();
    } catch (err) {
      throw new ResponseStreamReadError(err, capture.result(false));
    }
    if (result.done || !result.value) break;
    const chunk = Buffer.from(result.value);
    chunks.push(chunk);
    totalBytes += chunk.byteLength;
    capture.add(result.value);
  }
  return {
    buffer: Buffer.concat(chunks, totalBytes),
    capture: capture.result(true),
  };
}

async function handleStreamReadFailure(
  upstream: globalThis.Response,
  upstreamRequest: PreparedCopilotRequest,
  res: Response,
  stat: { identity: string; path: CopilotApiPath; model?: string },
  diagnostics: ErrorDiagnosticContext,
  err: ResponseStreamReadError,
): Promise<void> {
  const diagnosticId = await recordStreamFailure(diagnostics, upstreamRequest, upstream, err.capture, err.cause);
  await recordRequestStat({
    ...stat,
    success: false,
    failureReason: `Upstream stream failed (${diagnosticId}): ${errorMessage(err.cause)}`,
  });
  if (res.headersSent) res.end();
}

function usageStatFields(usage: UsageStats): UsageStats {
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheTokens: cacheTokenTotal(usage),
    cacheInputTokens: usage.cacheInputTokens,
    cacheWriteTokens: usage.cacheWriteTokens,
  };
}

function parseUsage(text: string): UsageStats {
  try {
    const usage: UsageStats = {};
    collectUsageFromValue(JSON.parse(text) as unknown, usage);
    return usage;
  } catch {
    return {};
  }
}

function collectSseUsage(buffer: string, usage: UsageStats): string {
  let remaining = buffer;
  for (;;) {
    const boundary = nextSseEventBoundary(remaining);
    if (!boundary) return remaining;
    collectSseEventUsage(remaining.slice(0, boundary.eventEnd), usage);
    remaining = remaining.slice(boundary.nextEventStart);
  }
}

function forwardSseEvents(
  buffer: string,
  res: Response,
  usage: UsageStats,
  canonicalModel?: string,
  filterDone = true,
): string {
  let remaining = buffer;
  for (;;) {
    const boundary = nextSseEventBoundary(remaining);
    if (!boundary) return remaining;
    const eventText = remaining.slice(0, boundary.eventEnd);
    collectSseEventUsage(eventText, usage);
    if (!filterDone || !isCopilotDoneEvent(eventText)) {
      const delimiter = remaining.slice(boundary.eventEnd, boundary.nextEventStart);
      res.write(`${canonicalizeSseEvent(eventText, canonicalModel)}${delimiter}`);
    }
    remaining = remaining.slice(boundary.nextEventStart);
  }
}

function flushSseRemainder(
  buffer: string,
  res: Response,
  usage: UsageStats,
  canonicalModel?: string,
  filterDone = true,
): void {
  if (!buffer) return;
  collectSseEventUsage(buffer, usage);
  if (!filterDone || !isCopilotDoneEvent(buffer)) res.write(canonicalizeSseEvent(buffer, canonicalModel));
}

function canonicalizeJsonResponse(buffer: Buffer, canonicalModel?: string): Buffer {
  if (!canonicalModel) return buffer;
  try {
    const value = JSON.parse(buffer.toString('utf8')) as unknown;
    if (!setResponseModel(value, canonicalModel)) return buffer;
    return Buffer.from(JSON.stringify(value));
  } catch {
    return buffer;
  }
}

function canonicalizeSseEvent(eventText: string, canonicalModel?: string): string {
  if (!canonicalModel) return eventText;
  const data = sseData(eventText);
  if (!data || data === '[DONE]') return eventText;
  try {
    const value = JSON.parse(data) as unknown;
    if (!setResponseModel(value, canonicalModel)) return eventText;
    const serialized = JSON.stringify(value);
    let replaced = false;
    return eventText.split(/\r?\n/).map((line) => {
      if (replaced || !line.startsWith('data:')) return line;
      replaced = true;
      return `data: ${serialized}`;
    }).filter((line) => !replaced || !line.startsWith('data:') || line === `data: ${serialized}`).join('\n');
  } catch {
    return eventText;
  }
}

function setResponseModel(value: unknown, canonicalModel: string): boolean {
  const object = recordField(value);
  if (!object) return false;
  if (typeof object.model === 'string' && object.model !== canonicalModel) {
    object.model = canonicalModel;
    return true;
  }
  const message = recordField(object.message);
  if (typeof message?.model === 'string' && message.model !== canonicalModel) {
    message.model = canonicalModel;
    return true;
  }
  const response = recordField(object.response);
  if (typeof response?.model === 'string' && response.model !== canonicalModel) {
    response.model = canonicalModel;
    return true;
  }
  return false;
}

function nextSseEventBoundary(buffer: string): { eventEnd: number; nextEventStart: number } | undefined {
  const lf = buffer.indexOf('\n\n');
  const crlf = buffer.indexOf('\r\n\r\n');
  if (lf === -1 && crlf === -1) return undefined;
  if (crlf !== -1 && (lf === -1 || crlf < lf)) return { eventEnd: crlf, nextEventStart: crlf + 4 };
  return { eventEnd: lf, nextEventStart: lf + 2 };
}

/** First in-band error seen in a response stream, keyed by that response's usage accumulator. */
const inBandStreamErrors = new WeakMap<UsageStats, string>();

function collectSseEventUsage(eventText: string, usage: UsageStats): void {
  const data = sseData(eventText);
  if (!inBandStreamErrors.has(usage)) {
    const inBandError = inBandErrorOfSseEvent(sseEventName(eventText), data);
    if (inBandError) inBandStreamErrors.set(usage, inBandError);
  }
  if (!data || data === '[DONE]') return;
  try {
    collectUsageFromValue(JSON.parse(data) as unknown, usage);
  } catch {
    return;
  }
}

function sseData(eventText: string): string | undefined {
  const dataLines: string[] = [];
  for (const line of eventText.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5);
    dataLines.push(data.startsWith(' ') ? data.slice(1) : data);
  }
  return dataLines.length > 0 ? dataLines.join('\n') : undefined;
}

function sseEventName(eventText: string): string | undefined {
  for (const line of eventText.split(/\r?\n/)) {
    if (!line.startsWith('event:')) continue;
    const eventName = line.slice(6).trim();
    return eventName || undefined;
  }
  return undefined;
}

function isCopilotDoneEvent(eventText: string): boolean {
  const data = sseData(eventText)?.trim();
  if (data !== '[DONE]') return false;
  const eventName = sseEventName(eventText);
  return eventName === undefined || eventName === 'message';
}

function collectUsageFromValue(value: unknown, usage: UsageStats): void {
  if (Array.isArray(value)) {
    for (const item of value) collectUsageFromValue(item, usage);
    return;
  }

  const object = recordField(value);
  if (!object) return;

  const usageObject = recordField(object.usage);
  if (usageObject) mergeUsage(usage, usageFromObject(usageObject));

  const copilotUsage = recordField(object.copilot_usage);
  if (copilotUsage) mergeUsage(usage, usageFromCopilotObject(copilotUsage));

  for (const childValue of Object.values(object)) collectUsageFromValue(childValue, usage);
}

function usageFromObject(usage: Record<string, unknown>): UsageStats {
  const promptDetails = recordField(usage.prompt_tokens_details);
  const inputDetails = recordField(usage.input_tokens_details);
  const cacheInputTokens =
    numberField(usage.cache_read_input_tokens) ??
    numberField(usage.input_cached_tokens) ??
    numberField(promptDetails?.cached_tokens) ??
    numberField(inputDetails?.cached_tokens);
  const cacheWriteTokens =
    numberField(usage.cache_creation_input_tokens) ?? cacheCreationInputTokens(recordField(usage.cache_creation));
  return {
    inputTokens: numberField(usage.prompt_tokens) ?? numberField(usage.input_tokens),
    outputTokens: numberField(usage.completion_tokens) ?? numberField(usage.output_tokens),
    cacheTokens: numberField(usage.cache_tokens) ?? sumDefined(cacheInputTokens, cacheWriteTokens),
    cacheInputTokens,
    cacheWriteTokens,
  };
}

function usageFromCopilotObject(copilotUsage: Record<string, unknown>): UsageStats {
  const details = Array.isArray(copilotUsage.token_details) ? copilotUsage.token_details : [];
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  let cacheTokens: number | undefined;
  let cacheInputTokens: number | undefined;
  let cacheWriteTokens: number | undefined;

  for (const detail of details) {
    const detailObject = recordField(detail);
    const tokenType = typeof detailObject?.token_type === 'string' ? detailObject.token_type : undefined;
    const tokenCount = numberField(detailObject?.token_count);
    if (!tokenType || tokenCount === undefined) continue;

    if (tokenType === 'input') inputTokens = addDefined(inputTokens, tokenCount);
    else if (tokenType === 'output') outputTokens = addDefined(outputTokens, tokenCount);
    else if (tokenType === 'cache_read') cacheInputTokens = addDefined(cacheInputTokens, tokenCount);
    else if (tokenType === 'cache_write' || tokenType === 'cache_creation') {
      cacheWriteTokens = addDefined(cacheWriteTokens, tokenCount);
    } else if (tokenType.startsWith('cache_')) {
      cacheTokens = addDefined(cacheTokens, tokenCount);
    }
  }

  return { inputTokens, outputTokens, cacheTokens, cacheInputTokens, cacheWriteTokens };
}

function mergeUsage(target: UsageStats, source: UsageStats): void {
  if (source.inputTokens !== undefined) target.inputTokens = source.inputTokens;
  if (source.outputTokens !== undefined) target.outputTokens = source.outputTokens;
  if (source.cacheTokens !== undefined) target.cacheTokens = source.cacheTokens;
  if (source.cacheInputTokens !== undefined) target.cacheInputTokens = source.cacheInputTokens;
  if (source.cacheWriteTokens !== undefined) target.cacheWriteTokens = source.cacheWriteTokens;
}

function addDefined(current: number | undefined, value: number): number {
  return (current ?? 0) + value;
}

function sumDefined(...values: Array<number | undefined>): number | undefined {
  let total: number | undefined;
  for (const value of values) {
    if (value !== undefined) total = addDefined(total, value);
  }
  return total;
}

function cacheCreationInputTokens(cacheCreation: Record<string, unknown> | undefined): number | undefined {
  if (!cacheCreation) return undefined;
  return sumDefined(
    numberField(cacheCreation.ephemeral_5m_input_tokens),
    numberField(cacheCreation.ephemeral_1h_input_tokens),
  );
}

function cacheTokenTotal(usage: UsageStats): number | undefined {
  return usage.cacheTokens ?? sumDefined(usage.cacheInputTokens, usage.cacheWriteTokens);
}

function recordField(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function numberField(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function stringField(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function readJsonObject(body: unknown): Record<string, unknown> | undefined {
  return body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : undefined;
}

function requireIdentity(req: Request, res: Response): string | undefined {
  if (req.identity) return req.identity;
  res.status(400).json(apiError('missing_identity', 'Request identity has not been resolved.'));
  return undefined;
}

function requireClaudeCodeOptimized(req: Request, res: Response): boolean | undefined {
  const resolved = resolveClaudeCodeOptimized(req);
  if (resolved.ok) return resolved.enabled;
  sendOpenAiLikeError(req, res, 400, resolved.message, 'invalid_request_error');
  return undefined;
}

function sendCompatibleError(req: Request, res: Response, err: unknown): void {
  if (isMysqlStorageUnavailable(err)) err = new UserPoolError(503, 'pool_storage_unavailable', 1);
  if (err instanceof UserPoolError) {
    if (err.retryAfter) res.setHeader('Retry-After', err.retryAfter);
    res.status(err.status).json({ type: 'error', error: {
      type: err.status === 429 ? 'rate_limit_error' : 'api_error', code: err.code, message: err.message,
    } });
    return;
  }
  if (err instanceof CopilotAuthNotReadyError) {
    res.status(err.status).json(apiError(err.code, err.message, err.details));
    return;
  }
  const status = proxyErrorStatus(err);
  if (err instanceof CopilotApiError && err.retryAfter) res.setHeader('Retry-After', err.retryAfter);
  sendOpenAiLikeError(req, res, status, errorMessage(err), proxyErrorType(err));
}

function sendOpenAiLikeError(req: Request, res: Response, status: number, message: string, type = 'api_error'): void {
  if (req.path.startsWith('/v1/messages')) {
    res.status(status).json({ type: 'error', error: { type, message } });
    return;
  }
  res.status(status).json({ error: { message, type } });
}

function sendAnthropicError(res: Response, status: number, type: string, message: string): void {
  res.status(status).type('application/json').json({ type: 'error', error: { type, message } });
}

function sendUnsupportedCompatiblePath(req: Request, res: Response, claudeCodeOptimized: boolean): void {
  const message =
    `Unsupported Copilot API path: ${req.originalUrl}. ` +
    supportedPathsMessage(claudeCodeOptimized);
  sendOpenAiLikeError(req, res, 404, message, 'invalid_request_error');
}

function supportedPathsMessage(claudeCodeOptimized: boolean): string {
  const paths = ['GET /v1/models', 'POST /chat/completions', 'POST /v1/messages', 'POST /responses'];
  if (claudeCodeOptimized) paths.splice(3, 0, 'POST /v1/messages/count_tokens');
  if (config.imageUploadMode !== 'off') paths.push('POST /copilot/chat/attachments');
  return `Supported paths: ${paths.join(', ')}.`;
}

function toClaudeCodeModel(model: ModelInfo): Record<string, unknown> {
  const capabilities = recordField(model.capabilities);
  const limits = recordField(capabilities?.limits);
  return {
    type: 'model',
    id: model.id,
    display_name: stringField(model.name) ?? model.id,
    created_at: '1970-01-01T00:00:00Z',
    max_input_tokens: numberField(limits?.max_context_window_tokens),
    max_tokens: numberField(limits?.max_output_tokens),
  };
}

function proxyErrorStatus(err: unknown): number {
  if (err instanceof CopilotModelPathError) return err.status;
  if (err instanceof CopilotApiError && [401, 403, 429].includes(err.status)) return err.status;
  return 502;
}

function proxyErrorType(err: unknown): string {
  return err instanceof CopilotModelPathError ? 'invalid_request_error' : 'api_error';
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

type RequestStatInput = Omit<RecordRequestStatInput, 'enterpriseId'> & { enterpriseId?: EnterpriseId };

/**
 * Statistics belong to the enterprise of the account that served the request. A direct request that failed
 * before its account was resolved falls back to the account row, then to DIRECT_MODE_ENTERPRISE_ID.
 */
async function recordRequestStat(input: RequestStatInput): Promise<void> {
  try {
    const enterpriseId = input.enterpriseId ?? await directStatEnterprise(input.identity);
    await persistRequestStat({ ...input, enterpriseId });
  } catch (err) {
    requestStatsLogger.error('write-failed', 'Failed to persist Proxy request statistics', {
      identity: input.identity,
      path: input.path,
      error: errorMessage(err),
    });
  }
}

async function directStatEnterprise(identity: string): Promise<EnterpriseId> {
  return (await getAccount(identity))?.enterpriseId ?? directModeEnterprise().id;
}

async function invalidateUnauthorizedAuth(identity: string, accessToken: string | undefined, err: unknown): Promise<void> {
  if (accessToken && err instanceof CopilotApiError && err.status === 401) {
    await copilotAuthManager.invalidate(identity, accessToken);
  }
}
