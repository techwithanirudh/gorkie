import { beforeEach, expect, mock, test } from 'bun:test';
import { RequestContext } from '@mastra/core/request-context';

const add = mock(() => Promise.resolve({ ok: true }));
const remove = mock(() => Promise.resolve({ ok: true }));

mock.module('../src/mastra/chat/client', () => ({
  slack: { webClient: { reactions: { add, remove } } },
}));
mock.module('../src/mastra/tools/slack/utils', () => ({
  assertReadableChannel: () => Promise.resolve({}),
}));

const { reactTool } = await import('../src/mastra/tools/slack/react');

function react({
  action,
  requestContext,
}: {
  action: 'add' | 'remove';
  requestContext: RequestContext;
}) {
  return reactTool.execute?.(
    {
      action,
      channelId: 'C0AAAAAAA',
      emoji: 'wave',
      messageId: '1798424965.134889',
    },
    { requestContext }
  );
}

beforeEach(() => {
  add.mockClear();
  remove.mockClear();
});

test('a single reaction is added', async () => {
  await react({ action: 'add', requestContext: new RequestContext() });
  expect(add).toHaveBeenCalledTimes(1);
});

test('a turn adds at most three reactions', async () => {
  const requestContext = new RequestContext();
  const results = await Promise.allSettled(
    Array.from({ length: 45 }, () => react({ action: 'add', requestContext }))
  );
  expect(add).toHaveBeenCalledTimes(3);
  expect(results.filter(({ status }) => status === 'rejected')).toHaveLength(
    42
  );

  await react({ action: 'add', requestContext: new RequestContext() });
  expect(add).toHaveBeenCalledTimes(4);
});

test('removing reactions has no limit', async () => {
  const requestContext = new RequestContext();
  await Promise.all(
    Array.from({ length: 10 }, () =>
      react({ action: 'remove', requestContext })
    )
  );
  expect(remove).toHaveBeenCalledTimes(10);
});

test('a reaction Slack refuses is not counted', async () => {
  const requestContext = new RequestContext();
  add.mockImplementationOnce(() => Promise.reject(new Error('invalid_name')));
  await expect(react({ action: 'add', requestContext })).rejects.toThrow(
    'invalid_name'
  );
  await Promise.all(
    Array.from({ length: 3 }, () => react({ action: 'add', requestContext }))
  );
  expect(add).toHaveBeenCalledTimes(4);
});
