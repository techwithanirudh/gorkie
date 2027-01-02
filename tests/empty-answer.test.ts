import { beforeEach, expect, mock, test } from 'bun:test';
import { Agent } from '@mastra/core/agent';
import { RequestContext } from '@mastra/core/request-context';
import { InMemoryStore } from '@mastra/core/storage';
import { createTool } from '@mastra/core/tools';
import { Memory } from '@mastra/memory';
import { convertArrayToReadableStream, MockLanguageModelV4 } from 'ai/test';
import { z } from 'zod';

const postMessage = mock((_threadId: string, _message: unknown) =>
  Promise.resolve({ id: '1' })
);
const attachFooter = mock(() => Promise.resolve());
let stopped = false;

mock.module('../src/mastra/chat/client', () => ({
  slack: { postMessage, startTyping: () => Promise.resolve() },
}));
mock.module('../src/mastra/chat/activity', () => ({ attachFooter }));
mock.module('../src/mastra/chat/status', () => ({
  closeActivity: () => Promise.resolve(),
}));
mock.module('../src/mastra/chat/commands/stop', () => ({
  wasStoppedByUser: () => Promise.resolve(stopped),
}));

const { triedAgain, turnFooter } = await import(
  '../src/mastra/processors/turn-footer'
);
const { yswsVerify } = await import('../src/mastra/processors/ysws-verify');
const { defaultErrorProcessors } = await import(
  '../src/mastra/lib/error-handling'
);
const { toolCall } = await import('../src/mastra/lib/tools');
const { emptyAnswerPrompt, yswsAnswerPrompt } = await import(
  '../src/mastra/prompts/processors'
);

type Step = { text: string } | { tool: string } | 'empty' | 'thinking' | 'fail';

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};

function chunks(step: Exclude<Step, 'fail'>, index: number) {
  if (step === 'empty') {
    return [];
  }
  if (step === 'thinking') {
    return [
      { type: 'reasoning-start' as const, id: 'r' },
      { type: 'reasoning-delta' as const, id: 'r', delta: 'Let me look.' },
      { type: 'reasoning-end' as const, id: 'r' },
    ];
  }
  if ('text' in step) {
    return [
      { type: 'text-start' as const, id: 't' },
      { type: 'text-delta' as const, id: 't', delta: step.text },
      { type: 'text-end' as const, id: 't' },
    ];
  }
  return [
    {
      type: 'tool-call' as const,
      toolCallId: `call-${index}`,
      toolName: step.tool,
      input: '{}',
    },
  ];
}

const ran: string[] = [];

function tool(id: string) {
  return createTool({
    id,
    description: id,
    inputSchema: z.object({}),
    execute: () => {
      ran.push(id);
      return Promise.resolve({ ok: true });
    },
  });
}

async function turn(script: Step[]) {
  let index = 0;
  const model = new MockLanguageModelV4({
    doStream: () => {
      const step = script[index] ?? 'empty';
      index += 1;
      if (step === 'fail') {
        return Promise.reject(new Error('read ECONNRESET'));
      }
      return Promise.resolve({
        stream: convertArrayToReadableStream([
          { type: 'stream-start' as const, warnings: [] },
          ...chunks(step, index),
          {
            type: 'finish' as const,
            finishReason: {
              unified:
                typeof step === 'object' && 'tool' in step
                  ? ('tool-calls' as const)
                  : ('stop' as const),
              raw: undefined,
            },
            usage,
          },
        ]),
      });
    },
  });
  const names = [
    'look',
    'post_message',
    'react',
    'skip',
    'wait',
    'ysws_lookup',
    'ysws_check',
  ];
  const agent = new Agent({
    id: 'test',
    name: 'test',
    instructions: 'test',
    model,
    memory: new Memory({ storage: new InMemoryStore() }),
    maxProcessorRetries: 2,
    errorProcessors: defaultErrorProcessors(),
    inputProcessors: [yswsVerify, turnFooter],
    outputProcessors: [turnFooter],
    tools: Object.fromEntries(names.map((name) => [name, tool(name)])),
  });
  const requestContext = new RequestContext();
  requestContext.set('channel', {
    threadId: 'slack:C0AAAAAAA:1.1',
    channelId: 'slack:C0AAAAAAA',
    messageId: String(Date.now() / 1000),
    userId: 'U0AAAAAAA',
  });
  const stream = await agent.stream('hi', {
    requestContext,
    memory: { resource: 'test', thread: 'test' },
    maxSteps: 20,
    stopWhen: [toolCall('skip'), toolCall('wait'), triedAgain],
  });
  let text = '';
  const continued: boolean[] = [];
  const reader = stream.fullStream.getReader();
  for (
    let part = await reader.read();
    !part.done;
    // biome-ignore lint/performance/noAwaitInLoops: a stream is read in order
    part = await reader.read()
  ) {
    if (part.value.type === 'text-delta') {
      text += part.value.payload.text;
    }
    if (part.value.type === 'step-finish') {
      continued.push(part.value.payload.stepResult.isContinued === true);
    }
  }
  return { calls: model.doStreamCalls, continued, text };
}

const prompted = (
  call: MockLanguageModelV4['doStreamCalls'][number] | undefined,
  prompt: string
) => JSON.stringify(call?.prompt).includes(JSON.stringify(prompt).slice(1, -1));

beforeEach(() => {
  ran.length = 0;
  stopped = false;
  postMessage.mockClear();
  attachFooter.mockClear();
});

for (const ending of ['empty', 'thinking'] as const) {
  test(`an ${ending} ending is asked once more and answered`, async () => {
    const { calls, continued, text } = await turn([
      { tool: 'look' },
      ending,
      { text: 'Here it is.' },
    ]);
    expect(text).toBe('Here it is.');
    expect(calls).toHaveLength(3);
    // Slack's live message closes on the first step that does not continue.
    expect(continued).toEqual([true, true, false]);
    expect(prompted(calls[2], emptyAnswerPrompt)).toBe(true);
    // What the turn already found is still in front of the model.
    expect(JSON.stringify(calls[2]?.prompt)).toContain('call-1');
    expect(calls[2]?.tools ?? []).toHaveLength(0);
    expect(postMessage).not.toHaveBeenCalled();
    expect(attachFooter).toHaveBeenCalledTimes(1);
  });
}

test('a second empty answer keeps the old message and never loops', async () => {
  const { calls } = await turn([{ tool: 'look' }, 'empty', 'empty']);
  expect(calls).toHaveLength(3);
  expect(postMessage).toHaveBeenCalledTimes(1);
  expect(postMessage.mock.calls[0]?.[1]).toEqual({
    markdown:
      'Something went wrong and I stopped before answering. Mention me again to retry.',
  });
});

test('a tool called in the second try does not run', async () => {
  const { calls } = await turn([
    { tool: 'post_message' },
    'empty',
    { tool: 'post_message' },
    { tool: 'post_message' },
  ]);
  expect(ran).toEqual(['post_message']);
  expect(calls).toHaveLength(3);
  expect(postMessage).toHaveBeenCalledTimes(1);
});

test('a normal reply costs no extra call', async () => {
  const { calls, text } = await turn([{ tool: 'look' }, { text: 'Done.' }]);
  expect(text).toBe('Done.');
  expect(calls).toHaveLength(2);
  expect(postMessage).not.toHaveBeenCalled();
});

for (const name of ['skip', 'wait']) {
  test(`${name} ends the turn quietly`, async () => {
    const { calls } = await turn([{ tool: name }]);
    expect(calls).toHaveLength(1);
    expect(postMessage).not.toHaveBeenCalled();
  });
}

test('a reaction with no text ends the turn quietly', async () => {
  const { calls } = await turn([{ tool: 'react' }, 'empty']);
  expect(calls).toHaveLength(2);
  expect(postMessage).not.toHaveBeenCalled();
});

test('a reaction followed by work still owes an answer', async () => {
  const { calls, text } = await turn([
    { tool: 'react' },
    { tool: 'look' },
    'empty',
    { text: 'Found it.' },
  ]);
  expect(text).toBe('Found it.');
  expect(calls).toHaveLength(4);
});

test('a turn the person stopped is not asked again', async () => {
  stopped = true;
  const { calls } = await turn([{ tool: 'look' }, 'empty']);
  expect(calls).toHaveLength(2);
  expect(postMessage).not.toHaveBeenCalled();
});

test('a failed model call is not treated as an empty answer', async () => {
  const { calls } = await turn([{ tool: 'look' }, 'fail', 'fail', 'fail']);
  expect(calls.some((call) => prompted(call, emptyAnswerPrompt))).toBe(false);
  expect(postMessage).not.toHaveBeenCalled();
});

test('a model call that recovers does not cut the turn short', async () => {
  const { calls, text } = await turn([
    { tool: 'look' },
    'fail',
    { tool: 'look' },
    { tool: 'look' },
    { text: 'Done.' },
  ]);
  expect(text).toBe('Done.');
  expect(ran).toHaveLength(3);
  expect(calls).toHaveLength(5);
});

test('a YSWS turn is told when its tools run out', async () => {
  const { calls, text } = await turn([
    { tool: 'ysws_lookup' },
    { tool: 'ysws_check' },
    { tool: 'look' },
    { tool: 'look' },
    { text: 'Two programs.' },
  ]);
  expect(text).toBe('Two programs.');
  expect(calls).toHaveLength(5);
  expect(prompted(calls[3], yswsAnswerPrompt)).toBe(false);
  expect(prompted(calls[4], yswsAnswerPrompt)).toBe(true);
  expect(calls[4]?.toolChoice).toEqual({ type: 'none' });
});
