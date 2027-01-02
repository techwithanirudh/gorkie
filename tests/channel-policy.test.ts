import { describe, expect, mock, test } from 'bun:test';
import { SlackAdapter } from '@chat-adapter/slack';
import { ChannelPolicy } from '../src/mastra/chat/channel-policy';

const channel = 'C0CHANNEL0';
const membersTag = '!--no-agents-as-members--!';
const readsTag = '!--no-agent-reads--!';

function fakeSlack({ isMember = false, topic = '' } = {}) {
  const state = { isMember, topic };
  const client = new SlackAdapter({
    appToken: 'xapp-test',
    botToken: 'xoxb-test',
    mode: 'socket',
  }).webClient;
  const info = mock(() =>
    Promise.resolve({
      channel: {
        id: channel,
        is_member: state.isMember,
        topic: { value: state.topic },
      },
      ok: true,
    })
  );
  const join = mock(() => Promise.resolve({ ok: true }));
  const leave = mock(() => {
    state.isMember = false;
    return Promise.resolve({ ok: true });
  });
  const list = mock(() =>
    Promise.resolve({
      channels: [{ id: channel, topic: { value: state.topic } }],
      ok: true,
    })
  );
  Object.assign(client.conversations, { info, join, leave });
  Object.assign(client.users, { conversations: list });
  return {
    info,
    join,
    leave,
    list,
    policy: new ChannelPolicy(() => client),
    state,
  };
}

describe('joining and leaving', () => {
  test('joins an untagged channel once', async () => {
    const { join, policy } = fakeSlack();
    await policy.join(channel);
    await policy.join(channel);
    expect(join).toHaveBeenCalledTimes(1);
  });

  test('never joins a tagged channel, even one cached as untagged', async () => {
    const { join, policy, state } = fakeSlack();
    await policy.rules(channel);
    state.topic = membersTag;
    await expect(policy.join(channel)).rejects.toThrow(membersTag);
    expect(join).not.toHaveBeenCalled();
  });

  test('does not join to find out whether it may', async () => {
    const { info, join, policy } = fakeSlack();
    info.mockImplementation(() => Promise.reject(new Error('missing')));
    await expect(policy.join(channel)).rejects.toThrow("couldn't read");
    expect(join).not.toHaveBeenCalled();
  });

  test('does not join on old rules when the channel cannot be reread', async () => {
    const { info, join, policy } = fakeSlack();
    await policy.rules(channel);
    info.mockImplementation(() => Promise.reject(new Error('offline')));
    await expect(policy.join(channel)).rejects.toThrow("couldn't read");
    expect(join).not.toHaveBeenCalled();
  });

  test('joins again after someone removed it', async () => {
    const { join, policy } = fakeSlack();
    await policy.join(channel);
    await policy.refresh(channel);
    await policy.join(channel);
    expect(join).toHaveBeenCalledTimes(2);
  });

  test('leaves when the tag appears, and does not come back', async () => {
    const { join, leave, policy, state } = fakeSlack();
    await policy.join(channel);
    state.isMember = true;
    state.topic = membersTag;
    await policy.changed(channel);
    expect(leave).toHaveBeenCalledTimes(1);
    await expect(policy.join(channel)).rejects.toThrow(membersTag);
    expect(join).toHaveBeenCalledTimes(1);
  });

  test('leaves when it is added to a tagged channel', async () => {
    const { leave, policy } = fakeSlack({ isMember: true, topic: membersTag });
    await policy.refresh(channel);
    expect(leave).toHaveBeenCalledTimes(1);
  });

  test('a sweep leaves tagged channels, other tags do not', async () => {
    const tagged = fakeSlack({ isMember: true, topic: '!--no-agents--!' });
    await tagged.policy.sweep();
    expect(tagged.leave).toHaveBeenCalledTimes(1);
    const reads = fakeSlack({ isMember: true, topic: readsTag });
    await reads.policy.sweep();
    expect(reads.leave).not.toHaveBeenCalled();
    expect(
      reads.policy.lastKnown(channel).restrictions.has('no-agent-reads')
    ).toBe(true);
  });

  test('leaves when a read that does not know about membership won', async () => {
    const { info, leave, policy } = fakeSlack({
      isMember: true,
      topic: membersTag,
    });
    const answer = await info();
    const slow = Promise.withResolvers<typeof answer>();
    info.mockImplementationOnce(() => slow.promise);
    const early = policy.refresh(channel);
    await Bun.sleep(1);
    await policy.learn({
      channelId: channel,
      details: { isDM: false, topic: membersTag },
      readAt: performance.now(),
    });
    expect(leave).not.toHaveBeenCalled();
    slow.resolve(answer);
    await early;
    expect(leave).toHaveBeenCalledTimes(1);
  });

  test('a failed leave is survived', async () => {
    const { leave, policy } = fakeSlack({ isMember: true, topic: membersTag });
    leave.mockImplementation(() => Promise.reject(new Error('missing_scope')));
    const rules = await policy.refresh(channel);
    expect(rules.restrictions.has('no-agents-as-members')).toBe(true);
  });
});

describe('keeping rules current', () => {
  test('reads a channel once until something changes', async () => {
    const { info, policy, state } = fakeSlack();
    await policy.rules(channel);
    await policy.rules(channel);
    expect(info).toHaveBeenCalledTimes(1);
    state.topic = readsTag;
    await policy.changed(channel);
    expect(
      (await policy.rules(channel)).restrictions.has('no-agent-reads')
    ).toBe(true);
    expect(info).toHaveBeenCalledTimes(2);
  });

  test('a read that began before a change cannot bring old rules back', async () => {
    const { info, policy, state } = fakeSlack();
    const slow = Promise.withResolvers<Awaited<ReturnType<typeof info>>>();
    info.mockImplementationOnce(() => slow.promise);
    const early = policy.rules(channel);
    state.topic = readsTag;
    await policy.changed(channel);
    slow.resolve({
      channel: { id: channel, is_member: true, topic: { value: '' } },
      ok: true,
    });
    expect((await early).restrictions.has('no-agent-reads')).toBe(true);
    expect(
      (await policy.rules(channel)).restrictions.has('no-agent-reads')
    ).toBe(true);
  });

  test('an old read that ends first does not answer with old rules', async () => {
    const { info, policy, state } = fakeSlack();
    const early = policy.rules(channel);
    const slow = Promise.withResolvers<Awaited<ReturnType<typeof info>>>();
    info.mockImplementationOnce(() => slow.promise);
    const changed = policy.changed(channel);
    state.topic = readsTag;
    slow.resolve(await info());
    const answers = await Promise.all([early, changed]);
    expect(answers.map((rules) => [...rules.restrictions])).toEqual([
      ['no-agent-reads'],
      ['no-agent-reads'],
    ]);
  });

  test('an old read waits when the newer answer is outdated too', async () => {
    const { info, policy, state } = fakeSlack();
    const before = await info();
    const early = Promise.withResolvers<typeof before>();
    const reread = Promise.withResolvers<typeof before>();
    info.mockImplementationOnce(() => early.promise);
    info.mockImplementationOnce(() => reread.promise);
    const first = policy.rules(channel);
    await Bun.sleep(1);
    await policy.sweep();
    await Bun.sleep(1);
    const changed = policy.changed(channel);
    early.resolve(before);
    await Bun.sleep(1);
    state.topic = readsTag;
    reread.resolve({
      channel: { id: channel, is_member: true, topic: { value: readsTag } },
      ok: true,
    });
    await changed;
    expect((await first).restrictions.has('no-agent-reads')).toBe(true);
  });

  test('a slow read does not replace what a later one found', async () => {
    const { info, policy, state } = fakeSlack();
    const before = await info();
    const slow = Promise.withResolvers<typeof before>();
    info.mockImplementationOnce(() => slow.promise);
    const early = policy.rules(channel);
    await Bun.sleep(1);
    state.topic = readsTag;
    await policy.sweep();
    slow.resolve(before);
    expect((await early).restrictions.has('no-agent-reads')).toBe(true);
    expect(policy.lastKnown(channel).restrictions.has('no-agent-reads')).toBe(
      true
    );
  });

  test('a failed read keeps the last known rules', async () => {
    const { info, policy } = fakeSlack({ topic: readsTag });
    await policy.rules(channel);
    info.mockImplementation(() => Promise.reject(new Error('offline')));
    const rules = await policy.changed(channel);
    expect(rules.status).toBe('known');
    expect(rules.restrictions.has('no-agent-reads')).toBe(true);
  });

  test('a channel nobody could read is unknown, and is tried again', async () => {
    const { info, policy } = fakeSlack();
    info.mockImplementationOnce(() => Promise.reject(new Error('offline')));
    expect((await policy.rules(channel)).status).toBe('unknown');
    expect((await policy.rules(channel)).status).toBe('known');
  });

  test('a DM is never looked up', async () => {
    const { info, policy } = fakeSlack({ topic: '!--no-agents--!' });
    expect((await policy.rules('D0DIRECT00')).restrictions.size).toBe(0);
    expect(info).not.toHaveBeenCalled();
  });
});
