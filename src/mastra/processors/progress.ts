import type {
  ProcessOutputStreamArgs,
  Processor,
} from '@mastra/core/processors';
import { z } from 'zod';
import { setThreadState, threadState } from '../chat/state';
import { addAction, liveRuns, statusText, toolLabel } from '../chat/status';
import { activity as config } from '../config';
import { channelContext } from '../lib/context';
import { deferredTools } from '../tools/toolsets';
import {
  type ActivityOutcome,
  type ActivityTask,
  activitySchema,
  subagentStepPrefix,
  subagentToolNames,
} from '../types/progress';
import { statusUpdateInputSchema } from '../types/tools/status-update';

type Part = ProcessOutputStreamArgs['part'];

interface Phase {
  actions: string[];
  id: string;
  // An automatic phase is titled by its first tool and takes the first
  // status_update's title instead.
  origin: 'auto' | 'named';
  startedAt: number;
  status: 'active' | 'done' | 'failed';
  title: string;
}

const delegationSchema = z.object({
  toolCallId: z.string(),
  toolName: z.string(),
});

class TurnProgress {
  readonly calls = new Map<string, Phase>();
  readonly delegations = new Map<string, Phase>();
  readonly phases: Phase[] = [];
  readonly startedAt = Date.now();
  chunks: ActivityTask[] = [];
  outcome: ActivityOutcome | undefined;
  // One answer stream spans every step, and a step's text rarely ends on a
  // newline, so text after a tool call would run into the sentence before it.
  text: 'none' | 'streaming' | 'paused' = 'none';
  tools: Promise<Record<string, unknown>> | undefined;

  current(): Phase | undefined {
    return this.phases.at(-1);
  }

  emit(phase: Phase): void {
    let status: ActivityTask['status'] = 'complete';
    if (phase.status === 'failed') {
      status = 'error';
    } else if (
      phase.status === 'active' ||
      [...this.calls.values()].includes(phase)
    ) {
      status = 'in_progress';
    }
    this.chunks.push({
      type: 'task_update',
      id: phase.id,
      title: phase.title.slice(0, config.maxTitleChars),
      status,
      details: phase.actions.join('\n'),
      startedAt: phase.startedAt,
    });
  }

  phase({ id, origin, title }: Pick<Phase, 'id' | 'origin' | 'title'>) {
    const phase: Phase = {
      actions: [],
      id,
      origin,
      startedAt: Date.now(),
      status: 'active',
      title,
    };
    this.emit(phase);
    return phase;
  }

  advance({ origin, title }: Pick<Phase, 'origin' | 'title'>): Phase {
    const previous = this.current();
    if (!previous) {
      const phase = this.phase({ id: 'phase-1', origin, title });
      this.phases.push(phase);
      return phase;
    }
    if (previous.title === title) {
      return previous;
    }
    if (
      previous.origin === 'auto' &&
      origin === 'named' &&
      this.text === 'none'
    ) {
      previous.title = title;
      previous.origin = 'named';
      this.emit(previous);
      return previous;
    }
    if (previous.status === 'active') {
      previous.status = 'done';
    }
    this.emit(previous);
    // At most 8 phases: past that the last one is reused.
    if (this.phases.length >= 8) {
      Object.assign(previous, {
        actions: [],
        origin,
        startedAt: Date.now(),
        status: 'active',
        title,
      });
      this.emit(previous);
      return previous;
    }
    const phase = this.phase({
      id: `phase-${this.phases.length + 1}`,
      origin,
      title,
    });
    this.phases.push(phase);
    return phase;
  }

  act({ label, phase }: { label: string; phase: Phase }): void {
    phase.actions = addAction({ actions: phase.actions, label });
    this.emit(phase);
  }
}

const turns = new WeakMap<object, TurnProgress>();

function endTurn({
  state,
  threadId,
}: {
  state: object;
  threadId: string | undefined;
}): void {
  turns.delete(state);
  liveRuns.delete(threadId ?? '');
}

// Returns false when the call is hidden from the plan.
async function onToolCall({
  args,
  part,
  turn,
}: {
  args: Pick<ProcessOutputStreamArgs, 'agent' | 'requestContext'>;
  part: Extract<Part, { type: 'tool-call' }>;
  turn: TurnProgress;
}): Promise<boolean> {
  const { toolName, toolCallId } = part.payload;
  if (subagentToolNames.includes(toolName)) {
    if (!turn.delegations.has(toolCallId)) {
      const agent = toolName.slice('agent-'.length);
      const named = z
        .looseObject({ prompt: z.string() })
        .safeParse(part.payload.args)
        .data?.prompt.match(/^Title: (.+)$/m)?.[1]
        ?.trim();
      const phase = turn.phase({
        id: `${subagentStepPrefix}${toolCallId}`,
        origin: 'named',
        title: named ? `${agent}: ${named}` : agent,
      });
      turn.delegations.set(toolCallId, phase);
      turn.calls.set(toolCallId, phase);
    }
    return true;
  }
  if (toolName === 'status_update') {
    const parsed = statusUpdateInputSchema.safeParse(part.payload.args);
    if (parsed.success) {
      turn.advance({ origin: 'named', title: parsed.data.status });
    }
    return true;
  }
  turn.tools ??= Promise.resolve(
    args.agent?.listTools({ requestContext: args.requestContext })
  )
    .catch(() => undefined)
    .then((tools) => ({ ...deferredTools, ...tools }));
  const delegation = delegationSchema.safeParse(
    part.metadata?.gorkieDelegation
  ).data;
  const ownName = delegation
    ? toolName.slice(delegation.toolName.length + 1)
    : toolName;
  const label = await toolLabel({
    args: part.payload.args,
    title: part.payload.title,
    tool: (await turn.tools)[ownName],
    toolName: ownName,
  });
  if (label === null) {
    return false;
  }
  const phase =
    (delegation && turn.delegations.get(delegation.toolCallId)) ||
    turn.current() ||
    turn.advance({ origin: 'auto', title: label });
  if (!turn.calls.has(toolCallId)) {
    turn.calls.set(toolCallId, phase);
    turn.act({ label, phase });
  }
  return true;
}

function outcomeAfter({
  delegated,
  failed,
  toolName,
  turn,
}: {
  delegated: boolean;
  failed: boolean;
  toolName: string;
  turn: TurnProgress;
}): ActivityOutcome | undefined {
  if (delegated) {
    return;
  }
  if (toolName === 'wait') {
    return failed ? 'Failed' : 'Waiting';
  }
  if (toolName === 'skip' && !failed) {
    return turn.delegations.size > 0 ? 'Handed off' : 'Skipped';
  }
}

function onToolEnd({
  part,
  turn,
}: {
  part: Extract<Part, { type: 'tool-result' | 'tool-error' }>;
  turn: TurnProgress;
}): void {
  const { toolCallId, toolName } = part.payload;
  const delegated = delegationSchema.safeParse(
    part.metadata?.gorkieDelegation
  ).success;
  const failed = part.type === 'tool-error' || part.payload.isError === true;
  const ownWait = !delegated && toolName === 'wait';
  turn.outcome =
    outcomeAfter({ delegated, failed, toolName, turn }) ?? turn.outcome;
  const phase = turn.calls.get(toolCallId);
  if (!phase) {
    return;
  }
  turn.calls.delete(toolCallId);
  const ownDelegation = turn.delegations.get(toolCallId) === phase;
  if (ownWait || ownDelegation) {
    phase.status = failed ? 'failed' : 'done';
  }
  if (ownDelegation) {
    for (const [id, owner] of turn.calls) {
      if (owner === phase) {
        turn.calls.delete(id);
      }
    }
  }
  turn.emit(phase);
}

async function rememberRequester({
  requestContext,
  toolCallId,
}: {
  requestContext: ProcessOutputStreamArgs['requestContext'];
  toolCallId: string;
}): Promise<void> {
  const { threadId, userId } = channelContext(requestContext);
  if (!(threadId && userId)) {
    return;
  }
  const requesters = (await threadState({ id: threadId }))?.approvalRequesters;
  await setThreadState({
    thread: { id: threadId },
    patch: {
      // Keep the newest 20; older cards were answered long ago.
      approvalRequesters: Object.fromEntries(
        [...Object.entries(requesters ?? {}), [toolCallId, userId]].slice(-20)
      ),
    },
  });
}

function onText({ part, turn }: { part: Part; turn: TurnProgress }): void {
  if (part.type === 'text-end' && turn.text !== 'none') {
    turn.text = 'paused';
  }
  if (part.type !== 'text-delta' || !part.payload.text.trim()) {
    return;
  }
  if (turn.text === 'paused') {
    turn.text = 'streaming';
    part.payload.text = `\n\n${part.payload.text}`;
    return;
  }
  if (turn.text === 'none') {
    turn.text = 'streaming';
    turn.outcome = 'Completed';
    turn.calls.clear();
    for (const phase of [...turn.phases, ...turn.delegations.values()]) {
      if (phase.status === 'active') {
        phase.status = 'done';
      }
      turn.emit(phase);
    }
  }
}

export const progress = {
  id: 'progress',
  name: 'Progress',
  description:
    'Groups tool activity into temporary work steps in the reply stream.',
  processDataParts: true,
  async processOutputStream({ agent, part, requestContext, state }) {
    const { threadId } = channelContext(requestContext);
    if (!threadId) {
      return part;
    }
    const turn = turns.get(state) ?? new TurnProgress();
    turns.set(state, turn);
    turn.chunks = [];
    if (
      part.type === 'tool-call' &&
      !(await onToolCall({ args: { agent, requestContext }, part, turn }))
    ) {
      return part;
    }
    if (part.type === 'data-code-mode-activity') {
      const parsed = activitySchema.safeParse(part.data);
      if (parsed.success) {
        const label = parsed.data.status;
        const phase =
          turn.current() ?? turn.advance({ origin: 'auto', title: label });
        turn.act({ label, phase });
      }
    }
    if (part.type === 'tool-result' || part.type === 'tool-error') {
      onToolEnd({ part, turn });
    }
    if (part.type === 'tool-call-approval') {
      turn.advance({ origin: 'named', title: 'waiting for your approval' });
      turn.outcome = 'Asked for approval';
      await rememberRequester({
        requestContext,
        toolCallId: part.payload.toolCallId,
      });
    }
    onText({ part, turn });
    const status = turn.current()?.title || 'working';
    if (['finish', 'error', 'abort'].includes(part.type)) {
      endTurn({ state, threadId });
    } else if (requestContext) {
      liveRuns.set(threadId, {
        context: requestContext,
        status: statusText(status),
      });
    }
    return {
      ...part,
      metadata: {
        ...part.metadata,
        gorkieActivity: {
          chunks: turn.chunks,
          replied: turn.text !== 'none',
          outcome: turn.outcome,
          startedAt: turn.startedAt,
          status,
        },
      },
    };
  },
  processOutputResult({ messages, requestContext, state }) {
    endTurn({ state, threadId: channelContext(requestContext).threadId });
    return Promise.resolve(messages);
  },
} satisfies Processor<'progress'>;
