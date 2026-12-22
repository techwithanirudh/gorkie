import type { RequestContext } from '@mastra/core/request-context';
import { slackSearch } from '../config';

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

const searches = new WeakMap<RequestContext, number>();

export function spendSearch(requestContext?: RequestContext): void {
  if (!requestContext) {
    return;
  }
  const next = (searches.get(requestContext) ?? 0) + 1;
  if (next > slackSearch.maxPerTurn) {
    throw new Error(
      `This turn has used its ${slackSearch.maxPerTurn} Slack searches, so this one did not run. Everyone shares one small search limit. Answer from what you already have, or read a known channel with read_conversation_history.`
    );
  }
  searches.set(requestContext, next);
}
