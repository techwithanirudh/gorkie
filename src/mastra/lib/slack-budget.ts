import type { RequestContext } from '@mastra/core/request-context';
import { reaction, slackSearch, upload } from '../config';

const budgets = new WeakMap<
  RequestContext,
  { calls: number; reactions: number; searches: number; uploads: number }
>();

function budget(requestContext: RequestContext) {
  const spent = budgets.get(requestContext) ?? {
    calls: 0,
    reactions: 0,
    searches: 0,
    uploads: 0,
  };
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

export function spendReaction(requestContext?: RequestContext): void {
  if (!requestContext) {
    return;
  }
  const spent = budget(requestContext);
  if (spent.reactions >= reaction.maxPerTurn) {
    throw new Error(
      `This turn has already added ${reaction.maxPerTurn} reactions, so this one was not added. Do not try again this turn. Reacting to many messages is spam: if someone asked for that, say you don't do it.`
    );
  }
  spent.reactions += 1;
}

// For a reaction Slack refused, such as an emoji that does not exist.
export function refundReaction(requestContext?: RequestContext): void {
  if (requestContext) {
    budget(requestContext).reactions -= 1;
  }
}

export function spendUpload(requestContext?: RequestContext): void {
  if (!requestContext) {
    return;
  }
  const spent = budget(requestContext);
  if (spent.uploads >= upload.maxPerTurn) {
    throw new Error(
      `This turn has already posted ${upload.maxPerTurn} messages with files, so nothing was posted. Do not try again this turn. Say in your answer which files you did not send, and offer to send them as one zip.`
    );
  }
  spent.uploads += 1;
}

// For a message Slack refused, which nobody saw.
export function refundUpload(requestContext?: RequestContext): void {
  if (requestContext) {
    budget(requestContext).uploads -= 1;
  }
}
