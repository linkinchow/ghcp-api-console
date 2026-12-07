/**
 * Errors that Copilot reports inside a successful (HTTP 200) response instead of with an HTTP status:
 * a Chat Completions choice that ends with `finish_reason: "error"` (seen with Gemini models, usually with
 * no message at all), an Anthropic `error` event, or a Responses `error` / `response.failed` event.
 * The Proxy still relays such responses unchanged; these helpers only let it record a diagnostic and count
 * the request as failed.
 */

const MAX_DETAIL = 300;

/** Describes the in-band error carried by one parsed SSE event or JSON body, if any. */
export function inBandErrorOf(value: unknown, eventName?: string): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return eventName === 'error' ? 'upstream error event' : undefined;
  }
  const object = value as Record<string, unknown>;
  const type = typeof object.type === 'string' ? object.type : eventName;
  if (type === 'error' || eventName === 'error') {
    return withDetail('upstream error event', errorMessage(object.error) ?? errorMessage(object));
  }
  if (type === 'response.failed') {
    const response = record(object.response);
    return withDetail('response.failed', errorMessage(response?.error));
  }
  if (Array.isArray(object.choices)) {
    for (const choice of object.choices) {
      const finishReason = record(choice)?.finish_reason;
      if (finishReason === 'error') return withDetail('finish_reason "error"', errorMessage(object.error));
    }
  }
  return undefined;
}

/** In-band error of one SSE event (`event:` and `data:` lines), if any. */
export function inBandErrorOfSseEvent(eventName: string | undefined, data: string | undefined): string | undefined {
  if (!data || data.trim() === '[DONE]') return eventName === 'error' ? 'upstream error event' : undefined;
  try {
    return inBandErrorOf(JSON.parse(data) as unknown, eventName);
  } catch {
    return eventName === 'error' ? 'upstream error event' : undefined;
  }
}

/** In-band error of a buffered JSON response body, if any. */
export function inBandErrorOfJson(text: string): string | undefined {
  try {
    return inBandErrorOf(JSON.parse(text) as unknown);
  } catch {
    return undefined;
  }
}

function errorMessage(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  const message = record(value)?.message;
  return typeof message === 'string' ? message : undefined;
}

function withDetail(kind: string, detail: string | undefined): string {
  const text = detail?.replace(/\s+/g, ' ').trim();
  if (!text) return `${kind} (no message from upstream)`;
  return `${kind}: ${text.length > MAX_DETAIL ? `${text.slice(0, MAX_DETAIL)}…` : text}`;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
