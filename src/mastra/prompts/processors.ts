export const nearLimitPrompt =
  "You are about to hit this run's limit. Wrap up now: finish the step you are on, then write your final report as text for the agent that delegated to you, not for the user. Do not start any new work.";

export const runLimitPrompt =
  'This run has reached its limit. Stop working and write your final report now, as text for the agent that delegated to you, not for the user, from what you already have: what you found, how sure you are, and what is left undone. Do not call any more tools.';

export const cutOffPrompt = (text: string) =>
  `This subagent was cut off before it finished, so there is no report. Tell the user that part is not done; do not present it as finished. ${text.trim() ? `What it had written so far:\n${text}` : 'It had written nothing.'}`;

export const turnNearLimitPrompt =
  'This turn is about to hit its time limit, and if it does, nothing more gets posted. Stop starting new work: no new commands, scans, delegations or repo changes. Finish the step you are on, then write your final answer as text from what you already have: what is done, any PR, branch or file links, and what is left undone.';

export const turnLimitPrompt =
  'This turn is out of time. Do not call any more tools. Write your final answer as text now from what you already have: what is done, any PR, branch or file links, and what is left undone.';

export const emptyAnswerPrompt =
  'Your last response in this turn was empty, so the person has seen nothing. Write your answer to their message now, as plain reply text, from what you already found or did in this turn. You have no tools for this one response. If something is unfinished or unchecked, say so. Do not mention this reminder.';

export const wrapUpClearPrompt =
  'Any earlier note about running out of time was for a previous run. This run has its full time.';

export const lowQuotaPrompt = (lines: string[]) =>
  `<low_quota>\nThis person is near or at a usage limit:\n${lines.join('\n')}\nUse what is left sparingly. Anything used up is refused until it resets, so say what you could not do instead of retrying.\n</low_quota>`;

export const quotaClearPrompt =
  '<low_quota>\nThis person is back under 80% of every usage limit.\n</low_quota>';

export const mcpDownPrompt = (servers: string[]) =>
  `<mcps>The user's MCP server(s) ${servers.join(', ')} failed to connect. If they ask about missing tools or the request calls for one of these servers, mention casually that it looks down and they may want to check it in App Home.</mcps>`;

export const mcpUpPrompt =
  "<mcps>All of the user's MCP servers are connected again.</mcps>";

export const yswsVerifyPrompt =
  '<ysws_verify>\nYou looked up YSWS data this turn, so you cannot answer yet, and skip, wait and delegation are off until you do. Finish the ysws steps (several lookups with synonyms, the hidden shops, each program confirmed open), then call ysws_check with the question, your draft answer and every claim in it (program open for new ships, deadline, item, price or hours with the sum, rate, what the grant covers, any "none exists" with what you searched) with the source you used. Put the draft only in ysws_check, not in your reply text. It runs in this turn and returns each claim as confirmed, wrong, conflicting or unverifiable.\n</ysws_verify>';

export const yswsCheckedPrompt =
  '<ysws_verify>\nysws_check has returned. Write your answer now as reply text, from its result: fix what it marked wrong, use the newest value where it found a conflict, drop or flag what it could not verify. Do not call skip or wait; the person is waiting for this answer.\n</ysws_verify>';

export const yswsAnswerPrompt =
  '<ysws_verify>\nYour tool calls after ysws_check are used up, so this step has no tools. Write your answer now as reply text from what you already have. If you did not finish looking, give what you found and say which parts are unchecked.\n</ysws_verify>';

export const yswsVerifiedPrompt =
  '<ysws_verify>\nAny earlier YSWS note was for a previous run and no longer applies.\n</ysws_verify>';
