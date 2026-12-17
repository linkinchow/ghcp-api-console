import assert from 'node:assert/strict';
import test from 'node:test';
import type { Request } from 'express';
import { config } from '../config.js';
import { estimateInputTokens, prepareClaudeCodeMessagesRequest, preprocessClaudeCodeMessagesBody, replaceToolSearchBeta } from './claudeCodeCompat.js';

test('keeps text outside a tool result that contains a tool reference', () => {
  const prepared = preprocessClaudeCodeMessagesBody({
    model: 'claude-opus-4.7',
    messages: [{
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'toolu_search',
          content: [{ tool_name: 'Bash', type: 'tool_reference' }],
        },
        { type: 'text', text: 'Tool loaded.' },
        { type: 'text', text: 'Run the loaded tool.' },
      ],
    }],
  });

  assert.deepEqual(prepared.messages, [{
    role: 'user',
    content: [
      {
        type: 'tool_result',
        tool_use_id: 'toolu_search',
        content: [{ tool_name: 'Bash', type: 'tool_reference' }],
      },
      { type: 'text', text: 'Run the loaded tool.' },
    ],
  }]);
});

test('still merges sibling text into a normal tool result', () => {
  const prepared = preprocessClaudeCodeMessagesBody({
    model: 'claude-opus-4.7',
    messages: [{
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'toolu_bash',
          content: [{ type: 'text', text: 'command output' }],
        },
        { type: 'text', text: 'Continue from this output.' },
      ],
    }],
  });

  assert.deepEqual(prepared.messages, [{
    role: 'user',
    content: [{
      type: 'tool_result',
      tool_use_id: 'toolu_bash',
      content: [
        { type: 'text', text: 'command output' },
        { type: 'text', text: 'Continue from this output.' },
      ],
    }],
  }]);
});

test('keeps model selection for the live catalog resolver', () => {
  for (const model of ['claude-opus-4.8', 'claude-opus-4-8', 'claude-opus-5-2']) {
    const prepared = preprocessClaudeCodeMessagesBody({ model, messages: [] });
    assert.equal(prepared.model, model);
  }
});

test('classifies an optimized generated continuation as agent initiated', () => {
  const prepared = prepareClaudeCodeMessagesRequest(request(), {
    model: 'claude-opus-4.7',
    messages: [{ role: 'assistant', content: [{ type: 'text', text: 'Partial answer' }] }],
  });

  assert.equal(prepared.forwardOptions.initiator, 'agent');
  assert.deepEqual(
    (prepared.body.messages as Array<Record<string, unknown>>).at(-1),
    { role: 'user', content: [{ type: 'text', text: 'Please continue.' }] },
  );
});

test('lets a valid incoming initiator override optimized compact inference', () => {
  const prepared = prepareClaudeCodeMessagesRequest(request({ 'x-initiator': ' User ' }), {
    model: 'claude-opus-4.7',
    messages: [{ role: 'user', content: '<compact-summary>state</compact-summary>' }],
  });

  assert.equal(prepared.forwardOptions.initiator, 'user');
  assert.equal(prepared.forwardOptions.interactionType, 'conversation-compaction');
});

test('marks Claude Code subagent requests with conversation-subagent and agent initiator', () => {
  const prepared = prepareClaudeCodeMessagesRequest(request({ 'x-claude-code-agent-id': 'agent-42' }), {
    model: 'claude-opus-4.7',
    messages: [{ role: 'user', content: 'Inspect tests.' }],
  });

  assert.equal(prepared.forwardOptions.initiator, 'agent');
  assert.equal(prepared.forwardOptions.interactionType, 'conversation-subagent');
});

function protocolRequest(beta?: string): Request {
  const header = (name: string): string | undefined => {
    if (name.toLowerCase() === 'anthropic-beta') return beta;
    if (name.toLowerCase() === 'anthropic-version') return '2023-06-01';
    return undefined;
  };
  return { get: header, header } as Request;
}

const effortBeta = 'mid-conversation-output-config-2026-07-01';

function effortBody(content: unknown = []): Record<string, unknown> {
  return {
    model: 'claude-opus-5.5',
    max_tokens: 8192,
    output_config: { effort: 'xhigh' },
    thinking: { type: 'adaptive' },
    system: [{ type: 'text', text: "# currentDate\nToday's date is 2026-10-13.\n", cache_control: { type: 'ephemeral', scope: 'global' } }],
    tools: [{ name: 'mcp__ide__executeCode', input_schema: { type: 'object' } }],
    messages: [
      { role: 'user', content: 'Initial question' },
      { role: 'system', content, output_config: { effort: 'high' } },
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'Prior reasoning', signature: 'EqQBCkYIBxgCKkBvalidBase64Signature==' }, { type: 'text', text: 'Prior answer' }] },
    ],
  };
}

for (const content of [[], [{ type: 'text', text: 'Operator instruction' }]]) {
  test(`preserves message-level effort protocol and all prior context with ${Array.isArray(content) && !content.length ? 'empty' : 'nonempty'} content`, () => {
    const body = effortBody(content);
    const original = structuredClone(body);
    const prepared = prepareClaudeCodeMessagesRequest(protocolRequest(effortBeta), body);
    assert.deepEqual(prepared.body, original);
    assert.deepEqual(body, original, 'caller input is not mutated');
    assert.notEqual(prepared.body, body);
    assert.equal(prepared.forwardOptions.anthropicBeta, effortBeta);
    assert.equal(prepared.forwardOptions.anthropicVersion, '2023-06-01');
  });
}

test('message-level effort drops only the thinking blocks Copilot cannot verify and keeps everything else unchanged', () => {
  const signed = { type: 'thinking', thinking: 'Kept reasoning', signature: 'EqQBCkYIBxgCKkBvalidBase64Signature==' };
  const toolUse = { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { path: 'a.ts' } };
  const body = effortBody();
  const messages = body.messages as Array<Record<string, unknown>>;
  messages.push(
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_0', content: 'ok' }] },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'Unsigned', signature: '' }, toolUse] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }] },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'No signature field' }, signed, { type: 'text', text: 'Done' }] },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'Thinking...', signature: 'EqQBvalid==' }, { type: 'thinking', thinking: 'x', signature: 'opaque@signature' }] },
    { role: 'user', content: [{ type: 'thinking', thinking: 'user-side block is not touched', signature: '' }] },
  );
  const original = structuredClone(body);
  const prepared = prepareClaudeCodeMessagesRequest(protocolRequest(effortBeta), body);

  const expected = structuredClone(original);
  const expectedMessages = expected.messages as Array<Record<string, unknown>>;
  expectedMessages[4] = { role: 'assistant', content: [toolUse] };
  expectedMessages[6] = { role: 'assistant', content: [signed, { type: 'text', text: 'Done' }] };
  expectedMessages[7] = { role: 'assistant', content: [] };
  assert.deepEqual(prepared.body, expected);
  assert.deepEqual(body, original, 'caller input is not mutated');
  assert.equal(prepared.forwardOptions.anthropicBeta, effortBeta);
});

test('preserves the complete client beta value rather than a stale allowlist for message-level effort', () => {
  const beta = `${effortBeta},future-compatible-beta-2026-10-01,structured-outputs-2025-11-13`;
  const prepared = prepareClaudeCodeMessagesRequest(protocolRequest(beta), effortBody());
  assert.equal(prepared.forwardOptions.anthropicBeta, beta);
});

test('does not silently invent a beta or fix invalid message-level output_config', () => {
  const body = effortBody();
  (body.messages as Array<Record<string, unknown>>)[1] = { role: 'user', content: [], output_config: null };
  const prepared = prepareClaudeCodeMessagesRequest(protocolRequest(), body);
  assert.deepEqual(prepared.body, body);
  assert.equal(prepared.forwardOptions.anthropicBeta, undefined);
});

test('message-level effort keeps unsupported web-search preflight errors', () => {
  const body = effortBody();
  body.tools = [{ type: 'web_search_20260209', name: 'web_search' }];
  const prepared = prepareClaudeCodeMessagesRequest(protocolRequest(effortBeta), body);
  assert.equal(prepared.preflightError?.status, 400);
  assert.deepEqual(prepared.body, body);
});

test('keeps effort-only directives at every position without changing their order', () => {
  const messages = [
    { role: 'system', content: [], output_config: { effort: 'low' } },
    { role: 'user', content: 'Question' },
    { role: 'system', content: [], output_config: { effort: 'high' } },
    { role: 'assistant', content: 'Answer' },
    { role: 'system', content: [], output_config: { effort: 'xhigh' } },
  ];
  const prepared = prepareClaudeCodeMessagesRequest(protocolRequest(effortBeta), { model: 'claude-opus-5.5', messages });
  assert.deepEqual(prepared.body.messages, messages);
  assert.notEqual(prepared.body.messages, messages);
});

test('output_config text inside content does not disable legacy adaptation', () => {
  const prepared = prepareClaudeCodeMessagesRequest(protocolRequest(effortBeta), {
    model: 'claude-opus-4.7', messages: [{ role: 'assistant', content: 'Discuss output_config here.' }],
  });
  assert.equal(prepared.forwardOptions.anthropicBeta, undefined);
  assert.equal((prepared.body.messages as Array<Record<string, unknown>>).length, 2);
});

test('legacy requests retain the existing beta filtering and body adaptation', () => {
  const prepared = prepareClaudeCodeMessagesRequest(protocolRequest(`${effortBeta},context-1m-2025-08-07`), {
    model: 'claude-opus-4.7', messages: [{ role: 'assistant', content: 'Partial' }],
  });
  assert.equal(prepared.forwardOptions.anthropicBeta, 'context-1m-2025-08-07');
  assert.equal((prepared.body.messages as Array<Record<string, unknown>>).at(-1)?.role, 'user');
});

test('estimates image blocks at a fixed token cost instead of their base64 length', () => {
  const text = { type: 'text', text: 'Describe these screenshots.' };
  const withoutImages = estimateInputTokens({ model: 'claude-sonnet-4.5', messages: [{ role: 'user', content: [text] }] });
  const withImages = estimateInputTokens({
    model: 'claude-sonnet-4.5',
    messages: [{
      role: 'user',
      content: [
        text,
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(4_000_000) } },
        {
          type: 'tool_result',
          tool_use_id: 'toolu_read',
          content: [{ type: 'image', source: { type: 'url', url: 'https://github.com/github-copilot/chat/attachments/a' } }],
        },
      ],
    }],
  });

  assert.ok(withImages >= withoutImages + 2 * 1600, `estimate ${withImages} should include both images`);
  assert.ok(withImages < withoutImages + 2 * 1600 + 50, `estimate ${withImages} should not count base64 bytes`);
});

test('strips dangerous-tool-use beta unless safeguardsMode is off', () => {
  const originalMode = config.safeguardsMode;
  try {
    config.safeguardsMode = 'classifier';
    const stripped = prepareClaudeCodeMessagesRequest(
      request({ 'anthropic-beta': 'interleaved-thinking-2025-05-14,dangerous-tool-use-2026-09-03' }),
      { model: 'claude-opus-4.7', messages: [{ role: 'user', content: 'Hi' }] },
    );
    assert.equal(stripped.forwardOptions.anthropicBeta, 'interleaved-thinking-2025-05-14');

    config.safeguardsMode = 'off';
    const passthrough = prepareClaudeCodeMessagesRequest(
      request({ 'anthropic-beta': 'interleaved-thinking-2025-05-14,dangerous-tool-use-2026-09-03' }),
      { model: 'claude-opus-4.7', messages: [{ role: 'user', content: 'Hi' }] },
    );
    assert.equal(passthrough.forwardOptions.anthropicBeta, 'interleaved-thinking-2025-05-14,dangerous-tool-use-2026-09-03');
  } finally {
    config.safeguardsMode = originalMode;
  }
});

function request(headers: Record<string, string> = {}): Request {
  const lower = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  const header = (name: string): string | undefined => lower.get(name.toLowerCase());
  return { get: header, header } as Request;
}

const CLAUDE_5_MODELS = ['claude-haiku-5.5', 'claude-haiku-5-5', 'claude-sonnet-5.5', 'claude-opus-5.5', 'claude-haiku-5-5-20261201'];

for (const model of CLAUDE_5_MODELS) {
  test(`keeps adaptive thinking and effort for ${model} above the 1024-token legacy threshold`, () => {
    const prepared = preprocessClaudeCodeMessagesBody({
      model,
      max_tokens: 32_000,
      thinking: { type: 'adaptive' },
      output_config: { effort: 'xhigh' },
      messages: [{ role: 'user', content: 'Hi' }],
    });
    assert.deepEqual(prepared.thinking, { type: 'adaptive' });
    assert.deepEqual(prepared.output_config, { effort: 'xhigh' });
  });

  test(`converts legacy enabled thinking to adaptive for ${model}`, () => {
    const prepared = preprocessClaudeCodeMessagesBody({
      model,
      max_tokens: 4096,
      thinking: { type: 'enabled', budget_tokens: 2048 },
      messages: [{ role: 'user', content: 'Hi' }],
    });
    assert.deepEqual(prepared.thinking, { type: 'adaptive' });
  });
}

test('keeps the 1M-context beta for Haiku 5.5 but still strips it for Haiku 4.5', () => {
  const haiku55 = prepareClaudeCodeMessagesRequest(protocolRequest('context-1m-2025-08-07'), {
    model: 'claude-haiku-5.5', messages: [{ role: 'user', content: 'Hi' }],
  });
  assert.equal(haiku55.forwardOptions.anthropicBeta, 'context-1m-2025-08-07');

  const haiku45 = prepareClaudeCodeMessagesRequest(protocolRequest('context-1m-2025-08-07'), {
    model: 'claude-haiku-4.5', messages: [{ role: 'user', content: 'Hi' }],
  });
  assert.equal(haiku45.forwardOptions.anthropicBeta, undefined);
});

test('still converts adaptive thinking to an enabled budget for Haiku 4.5', () => {
  const prepared = preprocessClaudeCodeMessagesBody({
    model: 'claude-haiku-4.5',
    max_tokens: 4096,
    thinking: { type: 'adaptive' },
    output_config: { effort: 'high' },
    messages: [{ role: 'user', content: 'Hi' }],
  });
  assert.deepEqual(prepared.thinking, { type: 'enabled', budget_tokens: 4095 });
  assert.equal(prepared.output_config, undefined);
});

test('message-level effort swaps tool-search for advanced-tool-use and keeps every other beta in order', () => {
  const beta = `claude-code-20250219,${effortBeta},tool-search-tool-2025-10-19,future-compatible-beta-2026-10-01`;
  const prepared = prepareClaudeCodeMessagesRequest(protocolRequest(beta), effortBody());
  assert.equal(prepared.forwardOptions.anthropicBeta, `claude-code-20250219,${effortBeta},advanced-tool-use-2025-11-20,future-compatible-beta-2026-10-01`);
  assert.deepEqual(prepared.body.messages, effortBody().messages);
});

test('replaceToolSearchBeta leaves headers without tool-search untouched and de-duplicates', () => {
  assert.equal(replaceToolSearchBeta(undefined), undefined);
  assert.equal(replaceToolSearchBeta('a-beta, b-beta'), 'a-beta, b-beta');
  assert.equal(replaceToolSearchBeta('advanced-tool-use-2025-11-20,tool-search-tool-2025-10-19'), 'advanced-tool-use-2025-11-20');
  assert.equal(replaceToolSearchBeta('tool-search-tool-2025-10-19, tool-search-tool-2026-01-01'), 'advanced-tool-use-2025-11-20');
});
