import type { RequestContext } from '@mastra/core/request-context';
import { slackSearch } from '../config';

const budgets = new WeakMap<
  RequestContext,
  { calls: number; searches: number }
>();

function budget(requestContext: RequestContext) {
  const spent = budgets.get(requestContext) ?? { calls: 0, searches: 0 };
  budgets.set(requestContext, spent);
  return spent;
}

// A run on a copied context still belongs to the same turn.
export function shareSlackBudget({
  from,
  to,
}: {
  from: RequestContext;
  to: RequestContext;
}): void {
  budgets.set(to, budget(from));
}

export function spendSlackCall(requestContext?: RequestContext): void {
  if (!requestContext) {
    return;
  }
  const spent = budget(requestContext);
  spent.calls += 1;
  if (spent.calls > 200) {
    throw new Error(
      'This turn has made over 200 Slack calls and further reads are blocked. Narrow the channels or time range, and answer from what you already have.'
    );
  }
}

export function spendSearch(requestContext?: RequestContext): void {
  if (!requestContext) {
    return;
  }
  const spent = budget(requestContext);
  if (spent.searches >= slackSearch.maxPerTurn) {
    throw new Error(
      `This turn has used its ${slackSearch.maxPerTurn} Slack searches, so this one did not run. Everyone shares one small search limit. Answer from what you already have, or read a known channel with read_conversation_history.`
    );
  }
  spent.searches += 1;
}
