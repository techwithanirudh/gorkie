import type { RequestContext } from '@mastra/core/request-context';

const spent = new WeakMap<RequestContext, number>();

export function spendSlackCall(requestContext?: RequestContext): void {
  if (!requestContext) {
    return;
  }
  const next = (spent.get(requestContext) ?? 0) + 1;
  spent.set(requestContext, next);
  if (next > 200) {
    throw new Error(
      'This turn has made over 200 Slack calls and further reads are blocked. Narrow the channels or time range, and answer from what you already have.'
    );
  }
}
