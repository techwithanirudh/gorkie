import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { slack } from '../chat/client';
import { logger } from '../lib/logger';
import {
  forgeItemSchema,
  githubEntrySchema,
  input,
  output,
  phantomProductSchema,
  slackHistoryPageSchema,
  taiyakiItemSchema,
  torqueItemSchema,
  ttyPrizeSchema,
  ttyRateSchema,
  type YswsEvent,
  type YswsItem,
  type YswsShop,
  type YswsVerifiedProgram,
  yswsEventSchema,
  yswsVerifiedSchema,
} from '../types/tools/index';
import { skillsPath } from '../workspace';
import { createSync, fetchWithRetry, validItems } from './ysws-sync';

// One decimal is enough for hours and keeps answers from quoting 20.2727.
function roundHours(hours: number): number {
  return Math.round(hours * 10) / 10;
}

async function getJson(url: string): Promise<unknown> {
  return (await fetchWithRetry(url)).json();
}

async function events(status: 'ongoing' | 'upcoming'): Promise<YswsEvent[]> {
  const { data } = z
    .object({ data: z.unknown() })
    .parse(
      await getJson(
        `https://hackclub.com/api/v1/events?status=${status}&limit=100`
      )
    );
  return validItems(yswsEventSchema, data, `events ${status}`);
}

async function phantom(): Promise<YswsItem[]> {
  const { products } = z
    .object({ products: z.unknown() })
    .parse(await getJson('https://phantom.hackclub.com/api/shop'));
  return validItems(phantomProductSchema, products, 'phantom')
    .filter(({ available }) => available)
    .map((product) => ({
      name: product.name,
      description: product.description ?? '',
      hours: product.priceHours,
      regionalHours: Object.fromEntries(
        Object.entries(product.prices).map(([region, { priceHours }]) => [
          region,
          priceHours,
        ])
      ),
      allowedIn: product.countries.allowed,
      blockedIn: product.countries.blocked,
      verifiedOnly: product.requiresEligibility,
      ...(product.blackMarket
        ? {
            locked:
              'black market item: shown in the shop but not buyable with fragments alone; it needs black-market access (ask in #phantom how to unlock)',
          }
        : {}),
      ...(product.sale
        ? {
            description: `${product.description ?? ''} (on sale, regular price ${product.sale.regularPriceHours}h)`,
          }
        : {}),
    }));
}

async function taiyaki(): Promise<YswsItem[]> {
  return validItems(
    taiyakiItemSchema,
    await getJson('https://taiyaki.hackclub.com/api/shop/items'),
    'taiyaki'
  )
    .filter(({ isActive, isDraft }) => isActive && !isDraft)
    .map((item) => ({
      name: item.name,
      description: item.description ?? '',
      hours: item.cost,
      allowedIn: item.regions,
      blockedIn: [],
    }));
}

const CROSSROADS_COLUMNS = ['item', 'hours_after'];

// Crossroads keeps its live shop behind a login but publishes a dated price
// sheet in its repo; the newest file is the current one.
async function crossroads(): Promise<YswsItem[]> {
  const latest = validItems(
    githubEntrySchema,
    await getJson(
      'https://api.github.com/repos/hackclub/crossroads/contents/planning'
    ),
    'crossroads planning folder'
  )
    .map(({ name }) => name)
    .filter((name) => /^shop-price-per-hour.*\.csv$/.test(name))
    .sort((a, b) => a.localeCompare(b))
    .at(-1);
  if (!latest) {
    throw new Error('crossroads: no shop-price-per-hour sheet in planning/');
  }
  const response = await fetchWithRetry(
    `https://raw.githubusercontent.com/hackclub/crossroads/HEAD/planning/${latest}`
  );
  const [header = '', ...rows] = (await response.text()).trim().split('\n');
  const columns = header.split(',');
  const missing = CROSSROADS_COLUMNS.filter((name) => !columns.includes(name));
  if (missing.length > 0) {
    throw new Error(
      `crossroads: ${latest} has no ${missing.join(', ')} column`
    );
  }
  return rows
    .map((row) => {
      const cells = row
        .split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/)
        .map((cell) => cell.replace(/^"|"$/g, ''));
      const cell = (name: string) => cells[columns.indexOf(name)] ?? '';
      return {
        name: cell('item'),
        description: cell('notes'),
        hours: Number(cell('hours_after')),
        usdPerHour: Number(cell('US $/hour')) || undefined,
        allowedIn: [],
        blockedIn: cell('excluded_countries').split(' ').filter(Boolean),
      };
    })
    .filter(({ hours, name }) => name && Number.isFinite(hours) && hours > 0);
}

// TTY prices in shells. The shells-per-hour rate changes with promos, so it
// is read live with the catalog and every price is converted here: the answer
// quotes hours instead of dividing on its own.
async function tty(): Promise<YswsItem[]> {
  const [catalog, rate] = await Promise.all([
    getJson('https://tty.hackclub.com/api/shop/catalog'),
    getJson('https://tty.hackclub.com/api/shop/rate'),
  ]);
  const { prizes } = z.object({ prizes: z.unknown() }).parse(catalog);
  const shellsPerHour = ttyRateSchema.parse(rate).rate;
  return validItems(ttyPrizeSchema, prizes, 'tty')
    .filter(({ available }) => available)
    .map((prize) => ({
      name: prize.per ? `${prize.name} (${prize.per})` : prize.name,
      description: prize.description ?? '',
      price: { amount: prize.shells, unit: 'tty shells' },
      hours: roundHours(prize.shells / shellsPerHour),
      allowedIn: [],
      blockedIn: [],
    }));
}

const EMBASSY_TRACKER_CHANNEL = 'C0CMSF3G66N';
const EMBASSY_STAMPS_PER_HOUR = 10;
const EMBASSY_STAMPS_PER_HOUR_WITH_ZINE = 11;
const EMBASSY_EVENT =
  /\*(NEW ITEM ADDED!|ITEM UPDATE|Item Deleted!)\*\s+\*(.+?)\*\s+Price:\s+(?:~\d+~\s*-(?:>|&gt;)\s*)?\*(\d+)\*\s+stamps/;

// Embassy's shop needs a login. The unofficial #embassy-tracker-not-official
// bot posts every item added, repriced or deleted there (India region prices),
// so replaying its history oldest first rebuilds the current shop.
async function embassy(): Promise<YswsItem[]> {
  const texts: string[] = [];
  let cursor: string | undefined;
  do {
    const page = slackHistoryPageSchema.parse(
      // biome-ignore lint/performance/noAwaitInLoops: pages are sequential by design
      await slack.webClient.conversations.history({
        channel: EMBASSY_TRACKER_CHANNEL,
        limit: 999,
        cursor,
      })
    );
    texts.push(...page.messages.map(({ text }) => text ?? ''));
    cursor = page.response_metadata?.next_cursor || undefined;
  } while (cursor);
  const shop = new Map<string, number>();
  for (const text of texts.reverse()) {
    const [, event, name, stamps] = EMBASSY_EVENT.exec(text) ?? [];
    if (!(event && name && stamps)) {
      continue;
    }
    if (event === 'Item Deleted!') {
      shop.delete(name);
    } else {
      shop.set(name, Number(stamps));
    }
  }
  return [...shop].map(([name, stamps]) => ({
    name,
    description: '',
    price: { amount: stamps, unit: 'embassy stamps (India region)' },
    hours: roundHours(stamps / EMBASSY_STAMPS_PER_HOUR),
    hoursWithBonus: {
      hours: roundHours(stamps / EMBASSY_STAMPS_PER_HOUR_WITH_ZINE),
      when: 'with an accepted zine (11 stamps an hour)',
    },
    allowedIn: [],
    blockedIn: [],
  }));
}

// Torque's full shop needs a login; the marquee is its public sample.
async function torque(): Promise<YswsItem[]> {
  return validItems(
    torqueItemSchema,
    await getJson('https://torque.hackclub.com/api/shop/marquee'),
    'torque'
  ).map((item) => ({
    name: item.name,
    description: item.description ?? '',
    price: { amount: item.price, unit: 'torque volts' },
    allowedIn: [],
    blockedIn: [],
  }));
}

async function forge(): Promise<YswsItem[]> {
  const response = await fetchWithRetry('https://forge.hackclub.com/shop');
  const page = /<script data-page="app"[^>]*>(.*?)<\/script>/s.exec(
    await response.text()
  )?.[1];
  if (!page) {
    throw new Error('forge.hackclub.com/shop has no page data');
  }
  const { props } = z
    .object({ props: z.object({ shop_items: z.unknown() }) })
    .parse(JSON.parse(page));
  return validItems(forgeItemSchema, props.shop_items, 'forge').map((item) => ({
    name: item.name,
    description: item.description ?? '',
    price: {
      amount: item.coin_cost,
      unit: 'forge coins (rest-of-world price)',
    },
    allowedIn: [],
    blockedIn: [],
  }));
}

const shopSources = [
  {
    program: 'phantom',
    source: 'phantom.hackclub.com/api/shop',
    load: phantom,
  },
  {
    program: 'taiyaki',
    source: 'taiyaki.hackclub.com/api/shop/items',
    load: taiyaki,
  },
  {
    program: 'crossroads',
    source: 'github.com/hackclub/crossroads planning price sheet',
    load: crossroads,
  },
  {
    program: 'torque',
    source:
      'torque.hackclub.com/api/shop/marquee (sample, full shop needs a login)',
    load: torque,
  },
  { program: 'forge', source: 'forge.hackclub.com/shop', load: forge },
  {
    program: 'tty',
    source:
      'tty.hackclub.com/api/shop/catalog (shells), hours at the live rate from tty.hackclub.com/api/shop/rate',
    load: tty,
  },
  {
    program: 'embassy',
    source:
      'unofficial #embassy-tracker-not-official bot, India region; hours at 10 stamps per approved hour (11 with an accepted zine)',
    load: embassy,
  },
];

const SYNC_INTERVAL_MS = 30 * 60_000;
// Data older than this is flagged in the result so the answer can say so.
const STALE_MINUTES = 6 * 60;
// How long a question waits for the very first sync when nothing is saved.
const FIRST_SYNC_WAIT_MS = 15_000;

const eventSync = createSync<YswsEvent>({
  intervalMs: SYNC_INTERVAL_MS,
  name: 'ysws-events',
  sources: {
    ongoing: () => events('ongoing'),
    upcoming: () => events('upcoming'),
  },
});

const shopSync = createSync<YswsItem>({
  intervalMs: SYNC_INTERVAL_MS,
  name: 'ysws-shops',
  sources: Object.fromEntries(
    shopSources.map(({ program, load }) => [program, load])
  ),
});

interface Snapshot {
  dataProblems: string[];
  fetchedAt: number;
  instructions: string;
  notes: string;
  ongoing: YswsEvent[];
  shops: YswsShop[];
  upcoming: YswsEvent[];
  verified: YswsVerifiedProgram[];
  verifiedAt: string;
}

const OPEN_STATUSES = new Set([
  'open',
  'clubs-only',
  'existing-projects-only',
  'between-rounds',
]);

const MAX_EXPANDED = 8;

const key = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, '');

async function verifiedPrograms() {
  try {
    return yswsVerifiedSchema.parse(
      JSON.parse(
        await readFile(
          join(skillsPath, 'ysws/references/programs.json'),
          'utf8'
        )
      )
    );
  } catch (error) {
    logger.warn('[ysws] could not read the verified programs', { error });
    return { verifiedAt: 'unavailable', programs: [] };
  }
}

const FRONTMATTER = /^---\n[\s\S]*?\n---\n/;

// The skill files only change with a deploy, which restarts the process.
let skillFiles:
  | Promise<{
      instructions: string;
      notes: string;
      verified: YswsVerifiedProgram[];
      verifiedAt: string;
    }>
  | undefined;

function loadSkillFiles() {
  skillFiles ??= (async () => {
    const [skill = '', notes = ''] = await Promise.all(
      ['ysws/SKILL.md', 'ysws/references/notes.md'].map((path) =>
        readFile(join(skillsPath, path), 'utf8').catch((error: unknown) => {
          logger.warn('[ysws] could not read a skill file', { error, path });
          return '';
        })
      )
    );
    const { verifiedAt, programs } = await verifiedPrograms();
    // The model often calls this tool without loading the ysws skill, so the
    // skill's rules ride in every result, like the notes.
    return {
      instructions: skill.replace(FRONTMATTER, '').trim(),
      notes,
      verified: programs,
      verifiedAt,
    };
  })();
  return skillFiles;
}

function problems() {
  const label = (sync: 'events' | 'shop', source: string) =>
    sync === 'events' ? `events API (${source})` : `${source} shop`;
  return [
    ...eventSync
      .health()
      .map((health) => ({ ...health, sync: 'events' as const })),
    ...shopSync
      .health()
      .map((health) => ({ ...health, sync: 'shop' as const })),
  ].flatMap(({ ageMinutes, error, items, source, sync }) => {
    if (ageMinutes === null) {
      return [
        `${label(sync, source)}: never loaded${error ? ` (${error})` : ''}, no data from it`,
      ];
    }
    if (error || ageMinutes > STALE_MINUTES) {
      return [
        `${label(sync, source)}: showing ${items} items from ${ageMinutes} minutes ago${error ? `, the latest fetch failed (${error})` : ''}`,
      ];
    }
    return [];
  });
}

async function snapshot(): Promise<Snapshot> {
  await Promise.all([
    eventSync.ready({ maxWaitMs: FIRST_SYNC_WAIT_MS }),
    shopSync.ready({ maxWaitMs: FIRST_SYNC_WAIT_MS }),
  ]);
  const files = await loadSkillFiles();
  const ongoing = eventSync.items('ongoing');
  const upcoming = eventSync.items('upcoming');
  const ended = new Set(
    files.verified
      .filter(({ status }) => !OPEN_STATUSES.has(status))
      .flatMap(({ apiSlug }) => (apiSlug ? [apiSlug] : []))
  );
  // Open by the events API or by the verified facts, so an events API outage
  // does not hide every shop.
  const open = new Set(
    [
      ...ongoing.map(({ slug }) => slug),
      ...files.verified
        .filter(({ status }) => OPEN_STATUSES.has(status))
        .flatMap(({ apiSlug }) => (apiSlug ? [apiSlug] : [])),
    ].filter((slug) => !ended.has(slug))
  );
  // A shop with no data (never loaded) is left out, so it shows up under
  // noShopData instead of looking searched and empty.
  const shops = shopSources
    .filter(({ program }) => open.has(program))
    .map(({ program, source }) => ({
      program,
      source,
      items: shopSync.items(program),
    }))
    .filter(({ items }) => items.length > 0);
  const fetchedAt = Math.min(
    ...eventSync
      .health()
      .map(({ ageMinutes }) => Date.now() - (ageMinutes ?? 0) * 60_000)
  );
  return {
    dataProblems: problems(),
    fetchedAt,
    instructions: files.instructions,
    notes: files.notes,
    ongoing,
    upcoming,
    shops,
    verified: files.verified,
    verifiedAt: files.verifiedAt,
  };
}

function words(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9$]+/)
    .filter((word) => word.length > 1)
    .map((word) => word.replace(/s$/, ''));
}

// Shops name things their own way ("lossless music player", "pc grant ...
// monitors, and other peripherals"), so a search also tries these. Keys are
// in the form words() produces.
const SYNONYMS: Record<string, string[]> = {
  mp3: ['music player', 'audio player'],
  ipod: ['music player'],
  walkman: ['music player'],
  mouse: ['mice', 'peripheral'],
  mousepad: ['desk mat', 'mat', 'peripheral'],
  keyboard: ['peripheral'],
  webcam: ['peripheral', 'camera'],
  monitor: ['peripheral', 'pc part', 'pc grant', 'homelab'],
  screen: ['monitor'],
  display: ['monitor'],
  headphone: ['headset', 'earbud', 'bud', 'audio'],
  headset: ['headphone'],
  earbud: ['bud', 'headphone'],
  console: ['ps5', 'playstation', 'xbox', 'nintendo switch', 'steam deck'],
  playstation: ['ps5'],
  phone: ['smartphone', 'iphone'],
  smartphone: ['phone'],
  iphone: ['phone'],
  laptop: ['macbook', 'computer grant'],
  computer: ['pc grant', 'pc part', 'laptop', 'homelab'],
  pc: ['homelab', 'computer'],
  printer: ['3d printing', 'bambu', 'a1 mini'],
  ai: ['amp credit', 'ai credit'],
  clothe: ['drip', 'clothing', 'wardrobe'],
  clothing: ['drip', 'wardrobe'],
  shoe: ['drip', 'gear grant'],
  drip: ['clothing'],
  food: ['snack'],
  snack: ['food'],
  book: ['kindle'],
  soldering: ['pinecil'],
  ipad: ['tablet'],
  tablet: ['ipad'],
};

function matches({ query, text }: { query: string[]; text: string }) {
  const haystack = new Set(words(text));
  return query.every((word) => haystack.has(word));
}

export const yswsLookupTool = createTool({
  id: 'ysws_lookup',
  description:
    'Look up Hack Club YSWS programs and shop items from live and hand-verified data (pass `program` for full program facts): which programs are open or upcoming (with deadlines and channels), and which public shop items match a search, with hours and country limits. Use it for any YSWS, grant, shop item, hours or deadline question before anything else, and call it several times with synonyms. Open programs are returned in full; upcoming, closed and unconfirmed ones only by name and reason. Most shops need a login and are not covered; the result names the open programs it has no shop data for, and includes notes of facts only said in Slack (grants in hidden shops, review times, rules). The result starts with `instructions`, the verification steps for YSWS answers: do every step and read the notes before answering.',
  inputSchema: input({
    item: z
      .string()
      .max(100)
      .optional()
      .describe(
        'Item or grant to find in shops. Separate alternatives with commas: "ps5, xbox, console". Omit to only list programs.'
      ),
    program: z
      .string()
      .max(200)
      .optional()
      .describe(
        'Program(s) the question is about, comma separated: "phantom, crossroads". Returns their full facts (what to build, rules, items, gotchas). Other programs come back as a short summary.'
      ),
    country: z
      .string()
      .length(2)
      .optional()
      .describe("Two-letter country code to check shipping, e.g. 'IN'."),
    bestValue: z
      .boolean()
      .optional()
      .describe(
        'Order items by dollars per hour, best first, for "best rate" or "cheapest" questions. With item it ranks the matching items; without, every item whose shop states a rate.'
      ),
  }),
  outputSchema: output({
    instructions: z.string(),
    fetchedAt: z.string(),
    ongoing: z.array(z.record(z.string(), z.unknown())),
    upcoming: z.array(z.record(z.string(), z.unknown())),
    closed: z.array(z.record(z.string(), z.unknown())),
    unconfirmed: z.array(z.record(z.string(), z.unknown())).optional(),
    verifiedAt: z.string(),
    programsMentioningItem: z.array(z.string()),
    items: z.array(z.record(z.string(), z.unknown())),
    note: z.string().optional(),
    shopsSearched: z.array(z.string()),
    noShopData: z.array(z.string()),
    requiredSearches: z.array(z.string()).optional(),
    dataProblems: z.array(z.string()).optional(),
    notes: z.string(),
  }),
  transform: {
    display: {
      input: ({ input }) => ({
        summary: input?.item
          ? `looking up ysws shops for ${input.item}`
          : 'looking up open ysws programs',
      }),
    },
  },
  execute: async ({ bestValue, country, item, program: asked }) => {
    const {
      dataProblems,
      fetchedAt,
      instructions,
      notes,
      ongoing,
      upcoming,
      shops,
      verified,
      verifiedAt,
    } = await snapshot();
    const requested = (item ?? '')
      .split(/,|\/|\bor\b/i)
      .map(words)
      .filter((query) => query.length > 0);
    const alternatives = [
      ...requested,
      ...requested.flatMap((query) =>
        query.flatMap((word) => (SYNONYMS[word] ?? []).map(words))
      ),
    ];
    const code = country?.toUpperCase();
    const program = (event: YswsEvent) => ({
      name: event.name,
      slug: event.slug,
      url: event.url,
      startDate: event.startDate,
      endDate: event.endDate ?? 'none published',
      channel: event.slackChannel,
      channelUrl: event.slackUrl,
      description: event.description?.slice(0, 200),
    });
    const today = new Date().toISOString().slice(0, 10);
    // Verified facts win over the events API: it lists ended and unlaunched
    // programs as ongoing, misses open ones, and has stale end dates.
    const facts = (entry: YswsVerifiedProgram) => ({
      name: entry.name,
      status: entry.status,
      ...(entry.statusNote ? { statusNote: entry.statusNote } : {}),
      checkedAt: entry.checkedAt ?? verifiedAt,
      // A hand-checked end date goes stale the day it passes, and recommending
      // a program after it closed was a common wrong answer.
      ...(entry.endDate && entry.endDate < today
        ? {
            warning: `endDate ${entry.endDate} has passed: only recommend it if its channel shows a newer extension`,
          }
        : {}),
      url: entry.url,
      channels: entry.channels,
      endDate: entry.endDate ?? 'none confirmed',
      deadlines: entry.deadlines,
      build: entry.build,
      hoursCountFrom: entry.hoursFrom,
      earn: entry.earn,
      shop: entry.shop,
      facts: entry.facts,
    });
    const bySlug = new Map(
      verified.flatMap((entry) =>
        entry.apiSlug ? [[entry.apiSlug, entry] as const] : []
      )
    );
    const byName = new Map(verified.map((entry) => [key(entry.name), entry]));
    const seen = new Set<YswsVerifiedProgram>();
    const merged = [...ongoing, ...upcoming].map((event) => {
      const entry = bySlug.get(event.slug) ?? byName.get(key(event.name));
      if (!entry) {
        return {
          ...program(event),
          status: event.status === 'upcoming' ? 'upcoming' : 'open',
          statusNote: 'not verified by hand, from the events API only',
        };
      }
      seen.add(entry);
      return {
        ...program(event),
        ...facts(entry),
        channelUrl: event.slackUrl,
      };
    });
    // Full facts only for the programs asked about, so a call stays small.
    // A program named in `item` ("crossroads") counts as asked about too;
    // the model often puts it there, and then got no facts back.
    const programKeys = new Set(
      verified.flatMap(({ apiSlug, name }) => [key(name), key(apiSlug ?? '')])
    );
    const namedInItem = (item ?? '')
      .split(/,|\/|\bor\b/i)
      .map(key)
      .filter((name) => programKeys.has(name));
    const wanted = [
      ...(asked ?? '').split(',').map(key),
      ...namedInItem,
    ].filter((name) => name.length > 2);
    // Programs that pay for an item without stocking it (Tickets' cinema
    // snacks, a grant only described in Slack) show up only in their facts.
    const factText = (entry: YswsVerifiedProgram) =>
      [entry.earn, entry.build, entry.deadlines, ...(entry.facts ?? [])]
        .filter(Boolean)
        .join(' ');
    // Per search term, so a broad term ("food") cannot crowd out a narrow
    // one ("snack"); a term matching most programs only names them.
    const perTerm = alternatives.map((query) =>
      verified
        .filter(
          (entry) =>
            OPEN_STATUSES.has(entry.status) &&
            matches({ query, text: factText(entry) })
        )
        .map(({ name }) => name)
    );
    const mentioning = [...new Set(perTerm.flat())];
    const expand = new Set(
      perTerm.filter((names) => names.length <= MAX_EXPANDED).flat()
    );
    const isWanted = (name: string) =>
      expand.has(name) ||
      wanted.some(
        (want) => key(name).includes(want) || want.includes(key(name))
      );
    const all = [
      ...merged,
      ...verified.filter((entry) => !seen.has(entry)).map(facts),
    ].map((entry) =>
      isWanted(entry.name) || !('facts' in entry)
        ? entry
        : {
            ...entry,
            build: undefined,
            shop: undefined,
            facts: undefined,
            description: undefined,
          }
    );
    const openPrograms = all.filter(({ status }) => OPEN_STATUSES.has(status));
    const soon = all.filter(
      ({ status }) => status === 'upcoming' || status === 'not-launched'
    );
    const closed = all
      .filter(({ status }) => status === 'ended')
      .map(({ name, statusNote }) => ({ name, statusNote }));
    const unconfirmed = all
      .filter(({ status }) => status === 'unconfirmed')
      .map(({ name, statusNote, url }) => ({ name, statusNote, url }));
    // Dollars per hour only where the shop states both numbers: its own
    // column, or a dollar amount in the item name over its hour price.
    const usdPerHour = (entry: YswsItem) => {
      if (entry.usdPerHour) {
        return entry.usdPerHour;
      }
      // "$10 grant" and Embassy's "Phone grant (100$)" both state dollars;
      // Phantom names a grant plainly and puts "$50" in its description.
      const [, before, after] =
        /\$(\d+(?:\.\d+)?)|(\d+(?:\.\d+)?)\$/.exec(
          /\d\$|\$\d/.test(entry.name) || !/grant|stipend/i.test(entry.name)
            ? entry.name
            : entry.description
        ) ?? [];
      const dollars = Number(before ?? after);
      return entry.hours && dollars
        ? Math.round((dollars / entry.hours) * 100) / 100
        : undefined;
    };
    const picked = shops.flatMap(({ program: slug, source, items: list }) =>
      list
        // bestValue only orders the results; an item still filters them,
        // or "cheapest monitor" came back as the overall best-rate list.
        .filter((entry) =>
          alternatives.length > 0
            ? alternatives.some((query) =>
                matches({ query, text: `${entry.name} ${entry.description}` })
              )
            : bestValue && usdPerHour(entry) !== undefined
        )
        .map((entry) => ({ slug, source, entry }))
    );
    // Most things are bought with a grant rather than stocked, so a search
    // that finds no item returns the grants instead of nothing.
    const grants =
      picked.length === 0 && alternatives.length > 0
        ? shops
            .map(({ program: slug, source, items: list }) =>
              list
                .filter(({ name }) => /grant|stipend/i.test(name))
                .map((entry) => ({ slug, source, entry }))
            )
            // Round-robin across shops so the cap keeps every shop's grants.
            .flatMap((list) => list.map((grant, index) => ({ grant, index })))
            .sort((a, b) => a.index - b.index)
            .map(({ grant }) => grant)
        : [];
    if (bestValue) {
      picked.sort(
        (a, b) => (usdPerHour(b.entry) ?? 0) - (usdPerHour(a.entry) ?? 0)
      );
    }
    const items =
      alternatives.length === 0 && !bestValue
        ? []
        : [...picked, ...grants]
            .slice(0, bestValue ? 15 : 40)
            .map(({ slug, source, entry }) => {
              const rate = usdPerHour(entry);
              return {
                program: slug,
                item: entry.name,
                ...(entry.price ? { price: entry.price } : {}),
                ...(entry.hours === undefined
                  ? {}
                  : {
                      hours:
                        (code &&
                          (entry.regionalHours?.[code.toLowerCase()] ??
                            entry.regionalHours?.worldwide)) ||
                        entry.hours,
                    }),
                ...(entry.hoursWithBonus
                  ? { hoursWithBonus: entry.hoursWithBonus }
                  : {}),
                ...(entry.locked ? { locked: entry.locked } : {}),
                ...(rate ? { usdPerHour: rate } : {}),
                ...(entry.verifiedOnly ? { verifiedOnly: true } : {}),
                ...(entry.blockedIn.length > 0
                  ? { notShippedTo: entry.blockedIn }
                  : {}),
                ...(entry.allowedIn.length > 0
                  ? { onlyShippedTo: entry.allowedIn }
                  : {}),
                ...(code
                  ? {
                      availableInCountry:
                        !entry.blockedIn.includes(code) &&
                        (entry.allowedIn.length === 0 ||
                          entry.allowedIn.includes(code)),
                    }
                  : {}),
                source,
              };
            });
    const covered = new Set(shops.map(({ program: slug }) => slug));
    const hidden = openPrograms.filter(
      (entry) =>
        !(
          covered.has(key(entry.name)) ||
          ('slug' in entry && entry.slug && covered.has(entry.slug))
        )
    );
    const loginShops = new Set(
      verified
        .filter(({ shop }) => shop?.includes('login'))
        .map(({ name }) => name)
    );
    const channelsOf = (entry: (typeof openPrograms)[number]) =>
      'channels' in entry && entry.channels ? entry.channels : [];
    const loginChannels = hidden
      .filter((entry) => loginShops.has(entry.name))
      .flatMap((entry) => channelsOf(entry).slice(0, 1))
      .map((channel) => `in:${channel}`);
    return {
      instructions,
      fetchedAt: new Date(fetchedAt).toISOString(),
      verifiedAt,
      programsMentioningItem: mentioning,
      ongoing: openPrograms,
      upcoming: soon,
      closed,
      items,
      ...(grants.length > 0
        ? {
            note: 'No item matched, so items lists every grant in the visible shops. Say which grant would pay for what they asked.',
          }
        : {}),
      shopsSearched: [...covered],
      // With channels, so the answer can search them for login-only prices.
      noShopData: hidden.map((entry) =>
        channelsOf(entry).length > 0
          ? `${entry.name} (${channelsOf(entry).join(', ')})`
          : entry.name
      ),
      ...(item
        ? {
            // Only login-only shops: searching every hidden program's
            // channel would spend the Slack search budget on programs with
            // no shop at all.
            // Slack ORs repeated in: filters, so a few searches of 7
            // channels each cover them.
            requiredSearches: Array.from(
              { length: Math.ceil(loginChannels.length / 7) },
              (_, index) =>
                `${item.split(',')[0]?.trim()} ${loginChannels.slice(index * 7, index * 7 + 7).join(' ')}`
            ),
          }
        : {}),
      ...(unconfirmed.length > 0 ? { unconfirmed } : {}),
      ...(dataProblems.length > 0 ? { dataProblems } : {}),
      notes,
    };
  },
});
