import { z } from 'zod';

export const yswsEventSchema = z.object({
  slug: z.string(),
  name: z.string(),
  url: z.string().nullish(),
  status: z.string(),
  startDate: z.string().nullish(),
  endDate: z.string().nullish(),
  description: z.string().nullish(),
  slackChannel: z.string().nullish(),
  slackUrl: z.string().nullish(),
});

// Hand-verified program facts (workspace/skills/ysws/references/programs.json).
// The events API misses open programs and keeps ended ones as ongoing, so
// these override its status and dates.
export const yswsVerifiedProgramSchema = z.object({
  name: z.string(),
  apiSlug: z.string().nullish(),
  status: z.enum([
    'open',
    'clubs-only',
    'existing-projects-only',
    'between-rounds',
    'not-launched',
    'upcoming',
    'ended',
    // Sources disagree on whether it takes new ships; never recommend as open.
    'unconfirmed',
  ]),
  statusNote: z.string().nullish(),
  url: z.string().nullish(),
  channels: z.array(z.string()).nullish(),
  endDate: z.string().nullish(),
  deadlines: z.string().nullish(),
  build: z.string().nullish(),
  hoursFrom: z.string().nullish(),
  earn: z.string().nullish(),
  shop: z.string().nullish(),
  facts: z.array(z.string()).nullish(),
  // Set when this entry was rechecked after the file's verifiedAt.
  checkedAt: z.string().nullish(),
});

export const yswsVerifiedSchema = z.object({
  verifiedAt: z.string(),
  programs: z.array(yswsVerifiedProgramSchema),
});

export type YswsVerifiedProgram = z.infer<typeof yswsVerifiedProgramSchema>;

export type YswsEvent = z.infer<typeof yswsEventSchema>;

// Shop readers parse each item on its own (validItems in tools/ysws-sync.ts),
// so these describe one item, not the whole response.
export const phantomProductSchema = z.object({
  name: z.string(),
  description: z.string().nullish(),
  available: z.boolean(),
  priceHours: z.number(),
  prices: z.record(z.string(), z.object({ priceHours: z.number() })),
  countries: z.object({
    blocked: z.array(z.string()),
    allowed: z.array(z.string()),
  }),
  requiresEligibility: z.boolean(),
  // Listed but locked behind Phantom's "black market" access.
  blackMarket: z.boolean().nullish(),
  sale: z.object({ regularPriceHours: z.number() }).nullish(),
});

export const taiyakiItemSchema = z.object({
  name: z.string(),
  description: z.string().nullish(),
  cost: z.number(),
  regions: z.array(z.string()),
  isActive: z.boolean(),
  isDraft: z.boolean(),
});

export const githubEntrySchema = z.object({ name: z.string() });

export const torqueItemSchema = z.object({
  name: z.string(),
  description: z.string().nullish(),
  price: z.number(),
});

// Forge renders its shop server-side and embeds the page props as JSON.
export const forgeItemSchema = z.object({
  name: z.string(),
  description: z.string().nullish(),
  coin_cost: z.number(),
});

export const ttyPrizeSchema = z.object({
  name: z.string(),
  description: z.string().nullish(),
  per: z.string().nullish(),
  shells: z.number(),
  available: z.boolean(),
});

// tty.hackclub.com/api/shop/rate: shells per approved hour right now, with
// any promo already applied.
export const ttyRateSchema = z.object({ rate: z.number().positive() });

// A conversations.history page; the Embassy shop is rebuilt from the
// unofficial #embassy-tracker-not-official bot's messages.
export const slackHistoryPageSchema = z.object({
  messages: z.array(z.object({ text: z.string().optional() })).default([]),
  response_metadata: z
    .object({ next_cursor: z.string().optional() })
    .optional(),
});

export interface YswsItem {
  allowedIn: string[];
  blockedIn: string[];
  description: string;
  // Set when the shop prices in hours; otherwise `price` is in its currency.
  hours?: number;
  // Hours at a better rate the person can earn, such as Embassy's 11 stamps
  // an hour with an accepted zine. Worked out here so the answer never divides.
  hoursWithBonus?: { hours: number; when: string };
  // Why the item cannot simply be bought, such as Phantom's black market.
  locked?: string;
  name: string;
  price?: { amount: number; unit: string };
  // Hours by region where the shop prices them differently.
  regionalHours?: Record<string, number>;
  usdPerHour?: number;
  verifiedOnly?: boolean;
}

export interface YswsShop {
  items: YswsItem[];
  program: string;
  source: string;
}
