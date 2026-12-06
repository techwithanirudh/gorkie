import { failedOutput, type MastraStopCondition } from '../types/tools/common';

// Mastra rebuilds a step's results from the turn's response messages, and
// Observational Memory can move the previous turn's last message into those, so
// its `skip` or `wait` would end this turn before the model answers. Only a call
// made in this step counts.
export function toolCall(toolName: string): MastraStopCondition {
  return ({ steps }) => {
    const step = steps.at(-1);
    const calls = new Set(step?.toolCalls?.map(({ toolCallId }) => toolCallId));
    return (step?.toolResults ?? []).some(
      (result) =>
        calls.has(result.toolCallId) &&
        result.toolName === toolName &&
        !failedOutput.safeParse(result.output).success
    );
  };
}
