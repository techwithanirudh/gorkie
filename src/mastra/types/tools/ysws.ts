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

export const yswsEventsSchema = z.object({ data: z.array(yswsEventSchema) });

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
});

export const yswsVerifiedSchema = z.object({
  verifiedAt: z.string(),
  programs: z.array(yswsVerifiedProgramSchema),
});

export type YswsVerifiedProgram = z.infer<typeof yswsVerifiedProgramSchema>;

export type YswsEvent = z.infer<typeof yswsEventSchema>;

export const phantomShopSchema = z.object({
  products: z.array(
    z.object({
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
    })
  ),
});

export const taiyakiItemsSchema = z.array(
  z.object({
    name: z.string(),
    description: z.string().nullish(),
    cost: z.number(),
    regions: z.array(z.string()),
    isActive: z.boolean(),
    isDraft: z.boolean(),
  })
);

export const githubContentsSchema = z.array(z.object({ name: z.string() }));

export const torqueMarqueeSchema = z.array(
  z.object({
    name: z.string(),
    description: z.string().nullish(),
    price: z.number(),
  })
);

// Forge renders its shop server-side and embeds the page props as JSON.
export const forgePageSchema = z.object({
  props: z.object({
    shop_items: z.array(
      z.object({
        name: z.string(),
        description: z.string().nullish(),
        coin_cost: z.number(),
      })
    ),
  }),
});

export interface YswsItem {
  allowedIn: string[];
  blockedIn: string[];
  description: string;
  // Set when the shop prices in hours; otherwise `price` is in its currency.
  hours?: number;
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
