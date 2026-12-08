import type {
  ComputeStateSignalArgs,
  ProcessInputStepArgs,
  Processor,
} from '@mastra/core/processors';
import { yswsVerifiedPrompt, yswsVerifyPrompt } from '../prompts/processors';

// Asked to fact-check YSWS answers in a prompt, the model mostly skipped it, so
// a turn that looked something up in ysws_lookup cannot answer until it has
// handed its draft to agent-research for a claim-by-claim check. Until then
// every step must call a tool, and the tools that end a turn or post
// elsewhere are hidden. Counting from the last user message keeps the gate
// open on the run that wakes up with the checker's result.
const blocked = new Set(['skip', 'wait', 'post_message']);

function needsVerification({
  messages,
  steps,
}: Pick<ProcessInputStepArgs, 'messages' | 'steps'>) {
  const lastUser = messages.map(({ role }) => role).lastIndexOf('user');
  const called = [
    ...messages
      .slice(lastUser + 1)
      .flatMap(({ content }) => content.parts)
      .flatMap((part) =>
        part.type === 'tool-invocation' ? [part.toolInvocation.toolName] : []
      ),
    ...steps.flatMap(({ toolCalls }) =>
      toolCalls.map(({ toolName }) => toolName)
    ),
  ];
  return called.includes('ysws_lookup') && !called.includes('agent-research');
}

export const yswsVerify = {
  id: 'ysws-verify',
  stateId: 'ysws-verify',
  name: 'YSWS Verify',
  description:
    'Holds a YSWS answer until agent-research has checked its claims.',
  processInputStep: ({ messages, steps, tools }: ProcessInputStepArgs) =>
    needsVerification({ messages, steps })
      ? {
          toolChoice: 'required' as const,
          activeTools: Object.keys(tools ?? {}).filter(
            (name) => !blocked.has(name)
          ),
        }
      : undefined,
  computeStateSignal({ messages, steps, tracking }: ComputeStateSignalArgs) {
    if (needsVerification({ messages, steps })) {
      return {
        mode: 'snapshot' as const,
        cacheKey: 'verify',
        contents: yswsVerifyPrompt,
      };
    }
    if (tracking?.currentCacheKey === 'verify') {
      return {
        mode: 'snapshot' as const,
        cacheKey: 'clear',
        contents: yswsVerifiedPrompt,
      };
    }
  },
} satisfies Processor<'ysws-verify'>;
