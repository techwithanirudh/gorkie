// RFC 2i ("Extended guidelines for AI agents in Slack") agent rule tags.
// Tags live in a channel's topic or description. They are restrictions only:
// they can never grant permission, and several tags combine additively.

export const AGENT_TAG_NAMES = [
  'no-agents',
  'no-agents-as-members',
  'no-agent-reads',
  'no-agent-thread-subscriptions',
] as const;

export type AgentTagName = (typeof AGENT_TAG_NAMES)[number];

export interface AgentRules {
  noAgentReads: boolean;
  noAgentsAsMembers: boolean;
  noAgentThreadSubscriptions: boolean;
}

export type AgentTagSource = 'topic' | 'purpose';
export type AgentTagEncoding = 'delimiters' | 'unicode-tags';

export interface AgentTagFinding {
  encoding: AgentTagEncoding;
  source: AgentTagSource;
  tag: AgentTagName;
}

export interface IgnoredAgentTag {
  raw: string;
  reason: string;
  source: AgentTagSource;
}

export interface AgentTagScan {
  findings: AgentTagFinding[];
  ignored: IgnoredAgentTag[];
}

export interface ParsedAgentTags {
  ignored: IgnoredAgentTag[];
  rules: AgentRules;
  tags: AgentTagFinding[];
}

export const NO_AGENT_RULES: AgentRules = {
  noAgentsAsMembers: false,
  noAgentReads: false,
  noAgentThreadSubscriptions: false,
};

const TAG_NAMES: ReadonlySet<string> = new Set(AGENT_TAG_NAMES);
const UNICODE_TAG_START = 0xe_00_20;
const UNICODE_TAG_END = 0xe_00_7f;

function classify(raw: string): { tag?: AgentTagName; reason?: string } {
  if (TAG_NAMES.has(raw)) {
    return { tag: raw as AgentTagName };
  }
  const lower = raw.toLowerCase();
  if (TAG_NAMES.has(lower)) {
    return { reason: 'wrong case; tag names are lowercase only' };
  }
  const trimmed = lower.trim();
  if (TAG_NAMES.has(trimmed)) {
    return { reason: 'spaces inside the tag markers' };
  }
  return { reason: 'unknown tag name' };
}

function scanDelimited(
  text: string,
  source: AgentTagSource,
  encoding: AgentTagEncoding,
  out: AgentTagScan
): void {
  let position = 0;
  while (position < text.length) {
    const open = text.indexOf('!--', position);
    if (open === -1) {
      break;
    }
    const close = text.indexOf('--!', open + 3);
    if (close === -1) {
      out.ignored.push({
        raw: text.slice(open),
        source,
        reason: 'unclosed marker',
      });
      break;
    }
    const inner = text.slice(open + 3, close);
    if (inner.includes('!--')) {
      // A malformed opener before a real tag; resume at the nested opener.
      out.ignored.push({
        raw: inner.slice(0, inner.indexOf('!--')),
        source,
        reason: 'malformed tag marker',
      });
      position = open + 3 + inner.indexOf('!--');
      continue;
    }
    const raw = text.slice(open, close + 3);
    const verdict = classify(inner);
    if (verdict.tag) {
      out.findings.push({ tag: verdict.tag, source, encoding });
    } else {
      out.ignored.push({
        raw,
        source,
        reason: verdict.reason ?? 'malformed tag',
      });
    }
    position = close + 3;
  }
}

interface UnicodeRun {
  decoded: string;
  raw: string;
}

function unicodeTagRuns(text: string): UnicodeRun[] {
  const runs: UnicodeRun[] = [];
  let decoded = '';
  let raw = '';
  for (const char of text) {
    const point = char.codePointAt(0) ?? 0;
    if (point >= UNICODE_TAG_START && point <= UNICODE_TAG_END) {
      decoded += String.fromCharCode(point - 0xe_00_00);
      raw += char;
      continue;
    }
    if (decoded) {
      runs.push({ decoded, raw });
      decoded = '';
      raw = '';
    }
  }
  if (decoded) {
    runs.push({ decoded, raw });
  }
  return runs;
}

function scanUnicode(
  text: string,
  source: AgentTagSource,
  out: AgentTagScan
): void {
  for (const run of unicodeTagRuns(text)) {
    if (run.decoded.includes('!--') || run.decoded.includes('--!')) {
      scanDelimited(run.decoded, source, 'unicode-tags', out);
      continue;
    }
    const verdict = classify(run.decoded.trim());
    if (verdict.tag && verdict.tag === run.decoded) {
      out.findings.push({ tag: verdict.tag, source, encoding: 'unicode-tags' });
    } else {
      out.ignored.push({
        raw: run.decoded,
        source,
        reason: verdict.reason ?? 'malformed unicode tag sequence',
      });
    }
  }
}

export function scanAgentTags(
  text: string | undefined,
  source: AgentTagSource
): AgentTagScan {
  const out: AgentTagScan = { findings: [], ignored: [] };
  if (!text) {
    return out;
  }
  scanDelimited(text, source, 'delimiters', out);
  scanUnicode(text, source, out);
  return out;
}

export function rulesForTags(
  tags: readonly (AgentTagFinding | AgentTagName)[]
): AgentRules {
  const names = new Set<string>(
    tags.map((tag) => (typeof tag === 'string' ? tag : tag.tag))
  );
  const all = names.has('no-agents');
  return {
    noAgentsAsMembers: all || names.has('no-agents-as-members'),
    noAgentReads: all || names.has('no-agent-reads'),
    noAgentThreadSubscriptions:
      all || names.has('no-agent-thread-subscriptions'),
  };
}

export function parseChannelTags({
  topic,
  purpose,
}: {
  topic?: string;
  purpose?: string;
}): ParsedAgentTags {
  const topicScan = scanAgentTags(topic, 'topic');
  const purposeScan = scanAgentTags(purpose, 'purpose');
  const tags = [...topicScan.findings, ...purposeScan.findings];
  const ignored = [...topicScan.ignored, ...purposeScan.ignored];
  return { tags, rules: rulesForTags(tags), ignored };
}

// RFC 2i message prefixes that are never answered and never used as context.
// Check on the raw text, after skipping leading whitespace, before any mention
// stripping.
export function isAgentAsidePrefix(text: string | undefined): boolean {
  if (!text) {
    return false;
  }
  const leading = text.replace(/^\s+/, '');
  return leading.startsWith(';;') || /^aside\s+##/i.test(leading);
}

export type ReadScope = 'normal' | 'thread-only' | 'direct-mentions-only';

// What a direct invocation may read in a restricted channel:
// - no-agent-reads alone: the invoking message and its thread only.
// - no-agent-reads plus no-agent-thread-subscriptions: only messages that
//   directly mention the bot.
export function readScope(rules: AgentRules): ReadScope {
  if (rules.noAgentReads && rules.noAgentThreadSubscriptions) {
    return 'direct-mentions-only';
  }
  return rules.noAgentReads ? 'thread-only' : 'normal';
}

export function canSubscribeThread(rules: AgentRules): boolean {
  return !(rules.noAgentReads || rules.noAgentThreadSubscriptions);
}

export function activeRuleNames(rules: AgentRules): string[] {
  const names: string[] = [];
  if (rules.noAgentsAsMembers) {
    names.push('no-agents-as-members');
  }
  if (rules.noAgentReads) {
    names.push('no-agent-reads');
  }
  if (rules.noAgentThreadSubscriptions) {
    names.push('no-agent-thread-subscriptions');
  }
  return names;
}
