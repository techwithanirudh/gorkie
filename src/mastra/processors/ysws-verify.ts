import type {
  ComputeStateSignalArgs,
  ProcessInputStepArgs,
  Processor,
} from '@mastra/core/processors';
import { agent, yswsCheck as config, wrapUp } from '../config';
import { toolCall } from '../lib/tools';
import {
  yswsAnswerPrompt,
  yswsCheckedPrompt,
  yswsVerifiedPrompt,
  yswsVerifyPrompt,
} from '../prompts/processors';
import { subagentToolNames } from '../types/progress';

// A turn that looked something up in ysws_lookup has to end with a written,
// checked answer. Delegating the check to background agent-research let the
// turn end on skip or wait with nothing posted, so the check is ysws_check, an
// inline tool. From the first ysws_lookup to the end of the run the tools that
// end a turn quietly, post elsewhere or start background work stay hidden.
// Before the check every step must call a tool, and after stepsBeforeCheck
// tool steps that tool is ysws_check. After it, the model may make
// stepsAfterCheck more tool calls and then has to write. It is told when that
// point comes: with its tools gone and no word why, it returned nothing at all.
const CHECK = 'ysws_check';
const hidden = new Set(['skip', 'wait', 'post_message', ...subagentToolNames]);

type Stage =
  | { kind: 'none' }
  | { kind: 'unchecked'; steps: number }
  | { kind: 'checked' }
  | { kind: 'answer' };

const stagePrompts = {
  unchecked: yswsVerifyPrompt,
  checked: yswsCheckedPrompt,
  answer: yswsAnswerPrompt,
};

// Only this run's steps count: a later run, such as one woken by a task
// started before the lookup, is a new run and may end quietly.
function stage({ steps }: Pick<ProcessInputStepArgs, 'steps'>): Stage {
  // A step that ended without tool calls (text only, or a failed model call
  // before the fallback) has no toolCalls array.
  const calls = steps.map(({ toolCalls }) =>
    (toolCalls ?? []).map(({ toolName }) => toolName)
  );
  const looked = calls.findIndex((names) => names.includes('ysws_lookup'));
  if (looked === -1) {
    return { kind: 'none' };
  }
  // Rejected input is a failed call, so the check still has to run.
  const checked = steps.findIndex((step) => toolCall(CHECK)({ steps: [step] }));
  if (checked === -1) {
    return { kind: 'unchecked', steps: calls.length - looked };
  }
  return calls.length - 1 - checked < config.stepsAfterCheck
    ? { kind: 'checked' }
    : { kind: 'answer' };
}

function visible(tools: ProcessInputStepArgs['tools']) {
  return Object.keys(tools ?? {}).filter((name) => !hidden.has(name));
}

export const yswsVerify = {
  id: 'ysws-verify',
  stateId: 'ysws-verify',
  name: 'YSWS Verify',
  description:
    'Makes a YSWS turn check its claims with ysws_check and end with a written answer.',
  processInputStep: ({ state, steps, tools }: ProcessInputStepArgs) => {
    state.startedAt ??= Date.now();
    // wrapUp tells the model to answer without tools from this point on.
    const outOfTime =
      Date.now() - Number(state.startedAt) >=
      agent.turnTimeoutMs - wrapUp.orchestrator.stopBeforeMs;
    const current = stage({ steps });
    if (current.kind === 'none' || outOfTime) {
      return;
    }
    if (current.kind === 'unchecked') {
      return current.steps < config.stepsBeforeCheck
        ? { toolChoice: 'required' as const, activeTools: visible(tools) }
        : {
            toolChoice: { type: 'tool' as const, toolName: CHECK },
            activeTools: [CHECK],
          };
    }
    return {
      toolChoice:
        current.kind === 'checked' ? ('auto' as const) : ('none' as const),
      activeTools: visible(tools),
    };
  },
  computeStateSignal({ steps, tracking }: ComputeStateSignalArgs) {
    const { kind } = stage({ steps });
    if (kind !== 'none') {
      return {
        mode: 'snapshot' as const,
        cacheKey: kind,
        contents: stagePrompts[kind],
      };
    }
    if (tracking?.currentCacheKey && tracking.currentCacheKey !== 'clear') {
      return {
        mode: 'snapshot' as const,
        cacheKey: 'clear',
        contents: yswsVerifiedPrompt,
      };
    }
  },
} satisfies Processor<'ysws-verify'>;
