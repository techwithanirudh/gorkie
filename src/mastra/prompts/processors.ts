export const nearLimitPrompt =
  "You are about to hit this run's limit. Wrap up now: finish the step you are on, then write your final report as text for the agent that delegated to you, not for the user. Do not start any new work.";

export const runLimitPrompt =
  'This run has reached its limit. Stop working and write your final report now, as text for the agent that delegated to you, not for the user, from what you already have: what you found, how sure you are, and what is left undone. Do not call any more tools.';

export const turnNearLimitPrompt =
  'This turn is about to hit its time limit, and if it does, nothing more gets posted. Stop starting new work: no new commands, scans, delegations or repo changes. Finish the step you are on, then write your final answer as text from what you already have: what is done, any PR, branch or file links, and what is left undone.';

export const turnLimitPrompt =
  'This turn is out of time. Do not call any more tools. Write your final answer as text now from what you already have: what is done, any PR, branch or file links, and what is left undone.';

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
  '<ysws_verify>\nYou looked up YSWS data this turn, so you cannot answer yet. First finish the ysws steps (several lookups with synonyms, the hidden shops, each program confirmed open), then write your draft answer and call agent-research with: the question, the draft, and every claim in it (program open for new ships, deadline, item, price or hours, rate, what the grant covers, any "none exists") with the source you used. Ask it to recheck each claim against ysws_lookup, the program site and the program channel, recompute every hours figure from the stated price and rate, and return each claim as confirmed, wrong (with the right value and source) or unverifiable. Answer only from its result: fix what it marks wrong and drop or flag what it could not verify.\n</ysws_verify>';

export const yswsVerifiedPrompt =
  '<ysws_verify>\nThe YSWS draft has gone to agent-research for checking. Answer from its result.\n</ysws_verify>';
