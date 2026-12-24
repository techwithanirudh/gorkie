import type {
  AgentRules,
  AgentTagFinding,
  IgnoredAgentTag,
} from './agent-tags';

export type AgentTagStatus = 'known' | 'unknown';

export interface ChannelAgentTags {
  channelId: string;
  error?: string;
  fetchedAt: number;
  ignored: IgnoredAgentTag[];
  isDM: boolean;
  rules: AgentRules;
  status: AgentTagStatus;
  tags: AgentTagFinding[];
}

// A per-channel cache of parsed RFC 2i tags. Kept dependency-free so both the
// Slack adapter (topic/purpose change events) and the policy layer can use it
// without a circular import.
export const AGENT_TAG_TTL_MS = 5 * 60_000;
export const AGENT_TAG_POLL_MS = 60_000;

const cache = new Map<string, ChannelAgentTags>();

export function cachedAgentTags(
  channelId: string
): ChannelAgentTags | undefined {
  return cache.get(channelId);
}

export function setCachedAgentTags(entry: ChannelAgentTags): void {
  cache.set(entry.channelId, entry);
}

export function invalidateAgentTags(channelId: string): void {
  cache.delete(channelId);
}

export function clearAgentTagCache(): void {
  cache.clear();
}

export function cachedAgentTagEntries(): ChannelAgentTags[] {
  return [...cache.values()];
}
