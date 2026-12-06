import { commandsPrompt } from './commands';
import { corePrompt } from './core';
import { guardrailsPrompt } from './guardrails';
import { personalityPrompt } from './personality';
import { slackPrompt } from './slack';
import { toolsPrompt } from './tools';

export const systemPrompt = [
  corePrompt,
  personalityPrompt,
  slackPrompt,
  commandsPrompt,
  toolsPrompt,
  guardrailsPrompt,
].join('\n\n');
