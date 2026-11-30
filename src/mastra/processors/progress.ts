import type { Processor } from '@mastra/core/processors';
import { z } from 'zod';
import { setThreadState, threadState } from '../chat/state';
import {
  addAction,
  liveStatus,
  runContexts,
  statusText,
  toolLabel,
} from '../chat/status';
import { activity as config } from '../config';
import { channelContext } from '../lib/context';
import { deferredTools } from '../tools/toolsets';
import {
  type ActivityTask,
  activitySchema,
  delegationActivitySchema,
  type Phase,
  subagentStepPrefix,
  subagentToolNames,
  type Turn,
} from '../types/progress';
import { statusUpdateInputSchema } from '../types/tools/status-update';

const turns = new WeakMap<object, Turn>();

function delegationTitle({ agent, args }: { agent: string; args: unknown }) {
  const prompt = z.looseObject({ prompt: z.string() }).safeParse(args)
    .data?.prompt;
  const named = prompt?.match(/^Title: (.+)$/m)?.[1]?.trim();
  return named ? `${agent}: ${named}` : agent;
}

function newPhase({
  automatic,
  id,
  title,
}: {
  automatic: boolean;
  id: string;
  title: string;
}): Phase {
  return {
    id,
    title,
    automatic,
    current: true,
    error: false,
    actions: [],
    startedAt: Date.now(),
  };
}

function endTurn({
  state,
  threadId,
}: {
  state: object;
  threadId: string | undefined;
}): void {
  turns.delete(state);
  liveStatus.delete(threadId ?? '');
  runContexts.delete(threadId ?? '');
}

function taskUpdate({ phase, calls }: { phase: Phase; calls: Turn['calls'] }) {
  let status: ActivityTask['status'] = 'complete';
  if (phase.error) {
    status = 'error';
  } else if (phase.current || [...calls.values()].includes(phase)) {
    status = 'in_progress';
  }
  return {
    type: 'task_update',
    id: phase.id,
    title: phase.title.slice(0, config.maxTitleChars),
    status,
    details: phase.actions.join('\n'),
    startedAt: phase.startedAt,
  } satisfies ActivityTask;
}

export const progress = {
  id: 'progress',
  name: 'Progress',
  description:
    'Groups tool activity into temporary work steps in the reply stream.',
  processDataParts: true,
  async processOutputStream({ agent, part, requestContext, state }) {
    if (!channelContext(requestContext).threadId) {
      return Promise.resolve(part);
    }
    const turn: Turn = turns.get(state) ?? {
      phases: [],
      calls: new Map(),
      delegations: new Map(),
      replied: false,
      startedAt: Date.now(),
    };
    turns.set(state, turn);
    const chunks: ReturnType<typeof taskUpdate>[] = [];
    const current = (): Phase | undefined => turn.phases.at(-1);
    const advance = ({
      title,
      automatic,
    }: {
      title: string;
      automatic: boolean;
    }) => {
      const previous = current();
      if (previous?.title === title) {
        return previous;
      }
      if (previous?.automatic && !automatic && !turn.replied) {
        previous.title = title;
        previous.automatic = false;
        chunks.push(taskUpdate({ phase: previous, calls: turn.calls }));
        return previous;
      }
      if (previous) {
        previous.current = false;
        chunks.push(taskUpdate({ phase: previous, calls: turn.calls }));
      }
      if (turn.phases.length >= config.maxPhases && previous) {
        previous.title = title;
        previous.automatic = automatic;
        previous.current = true;
        previous.actions = [];
        previous.startedAt = Date.now();
        chunks.push(taskUpdate({ phase: previous, calls: turn.calls }));
        return previous;
      }
      const phase = newPhase({
        automatic,
        id: `phase-${turn.phases.length + 1}`,
        title,
      });
      turn.phases.push(phase);
      chunks.push(taskUpdate({ phase, calls: turn.calls }));
      return phase;
    };
    const delegation = delegationActivitySchema.safeParse(
      part.metadata?.gorkieDelegation
    ).data;
    const delegatedPhase = delegation
      ? turn.delegations.get(delegation.toolCallId)
      : undefined;
    if (part.type === 'tool-call') {
      const { toolName, toolCallId } = part.payload;
      if (subagentToolNames.includes(toolName)) {
        if (!turn.delegations.has(toolCallId)) {
          const agent = toolName.slice('agent-'.length);
          const phase = newPhase({
            automatic: false,
            id: `${subagentStepPrefix}${toolCallId}`,
            title: delegationTitle({ agent, args: part.payload.args }),
          });
          turn.delegations.set(toolCallId, phase);
          turn.calls.set(toolCallId, phase);
          chunks.push(taskUpdate({ phase, calls: turn.calls }));
        }
      } else if (toolName === 'status_update') {
        const parsed = statusUpdateInputSchema.safeParse(part.payload.args);
        if (parsed.success) {
          advance({ title: parsed.data.status, automatic: false });
        }
      } else {
        turn.tools ??= Promise.resolve(agent?.listTools({ requestContext }))
          .catch(() => undefined)
          .then((tools) => ({ ...deferredTools, ...tools }));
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
          return Promise.resolve(part);
        }
        const phase =
          delegatedPhase ??
          current() ??
          advance({ title: label, automatic: true });
        if (!turn.calls.has(toolCallId)) {
          turn.calls.set(toolCallId, phase);
          phase.actions = addAction({ actions: phase.actions, label });
          chunks.push(taskUpdate({ phase, calls: turn.calls }));
        }
      }
    }
    if (part.type === 'data-code-mode-activity') {
      const parsed = activitySchema.safeParse(part.data);
      if (parsed.success) {
        const label = parsed.data.status;
        const phase = current() ?? advance({ title: label, automatic: true });
        phase.actions = addAction({ actions: phase.actions, label });
        chunks.push(taskUpdate({ phase, calls: turn.calls }));
      }
    }
    if (part.type === 'tool-result' || part.type === 'tool-error') {
      if (!delegation) {
        if (part.payload.toolName === 'wait') {
          turn.outcome = 'Waiting';
          if (part.type === 'tool-error' || part.payload.isError) {
            turn.outcome = 'Failed';
          }
        } else if (
          part.type === 'tool-result' &&
          !part.payload.isError &&
          part.payload.toolName === 'skip'
        ) {
          turn.outcome = turn.delegations.size > 0 ? 'Handed off' : 'Skipped';
        }
      }
      const phase = turn.calls.get(part.payload.toolCallId);
      if (phase) {
        turn.calls.delete(part.payload.toolCallId);
        if (part.payload.toolName === 'wait' && !delegation) {
          phase.current = false;
          phase.error = turn.outcome === 'Failed';
        }
        if (turn.delegations.get(part.payload.toolCallId) === phase) {
          phase.current = false;
          phase.error =
            part.type === 'tool-error' || part.payload.isError === true;
          for (const [id, owner] of turn.calls) {
            if (owner === phase) {
              turn.calls.delete(id);
            }
          }
        }
        chunks.push(taskUpdate({ phase, calls: turn.calls }));
      }
    }
    if (part.type === 'tool-call-approval') {
      advance({ title: 'waiting for your approval', automatic: false });
      turn.outcome = 'Asked for approval';
      const { threadId, userId } = channelContext(requestContext);
      if (threadId && userId) {
        const requesters = (await threadState({ id: threadId }))
          ?.approvalRequesters;
        await setThreadState({
          thread: { id: threadId },
          patch: {
            // Keep the newest 20; older cards were answered long ago.
            approvalRequesters: Object.fromEntries(
              [
                ...Object.entries(requesters ?? {}),
                [part.payload.toolCallId, userId],
              ].slice(-20)
            ),
          },
        });
      }
    }
    // One answer stream spans every step, and a step's text rarely ends on a
    // newline, so text after a tool call would run into the sentence before it.
    if (part.type === 'text-end' && turn.replied) {
      turn.textEnded = true;
    }
    if (
      part.type === 'text-delta' &&
      turn.textEnded &&
      part.payload.text.trim()
    ) {
      turn.textEnded = false;
      part.payload.text = `\n\n${part.payload.text}`;
    }
    if (
      part.type === 'text-delta' &&
      part.payload.text.trim() &&
      !turn.replied
    ) {
      turn.replied = true;
      turn.outcome = 'Completed';
      turn.calls.clear();
      for (const phase of [...turn.phases, ...turn.delegations.values()]) {
        phase.current = false;
        chunks.push(taskUpdate({ phase, calls: turn.calls }));
      }
    }
    const { threadId } = channelContext(requestContext);
    const status = current()?.title || 'working';
    if (['finish', 'error', 'abort'].includes(part.type)) {
      endTurn({ state, threadId });
    } else if (threadId) {
      liveStatus.set(threadId, statusText(status));
      if (requestContext) {
        runContexts.set(threadId, requestContext);
      }
    }
    return Promise.resolve({
      ...part,
      metadata: {
        ...part.metadata,
        gorkieActivity: {
          chunks,
          replied: turn.replied,
          outcome: turn.outcome,
          startedAt: turn.startedAt,
          status,
        },
      },
    });
  },
  processOutputResult({ messages, requestContext, state }) {
    endTurn({ state, threadId: channelContext(requestContext).threadId });
    return Promise.resolve(messages);
  },
} satisfies Processor<'progress'>;
