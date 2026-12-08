import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { logger } from '../lib/logger';
import { display } from '../lib/tool';
import { skillsPath } from '../workspace';
import { fetchWithRetry, SourceSync, validItems } from './ysws-sync';

const yswsEventSchema = z.object({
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
const yswsVerifiedProgramSchema = z.object({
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

const yswsVerifiedSchema = z.object({
  verifiedAt: z.string(),
  programs: z.array(yswsVerifiedProgramSchema),
});

type YswsVerifiedProgram = z.infer<typeof yswsVerifiedProgramSchema>;

type YswsEvent = z.infer<typeof yswsEventSchema>;

// Shop readers parse each item on its own (validItems in tools/ysws-sync.ts),
// so these describe one item, not the whole response.
const phantomProductSchema = z.object({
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
});

const taiyakiItemSchema = z.object({
  name: z.string(),
  description: z.string().nullish(),
  cost: z.number(),
  regions: z.array(z.string()),
  isActive: z.boolean(),
  isDraft: z.boolean(),
});

const githubEntrySchema = z.object({ name: z.string() });

const torqueItemSchema = z.object({
  name: z.string(),
  description: z.string().nullish(),
  price: z.number(),
});

// Forge renders its shop server-side and embeds the page props as JSON.
const forgeItemSchema = z.object({
  name: z.string(),
  description: z.string().nullish(),
  coin_cost: z.number(),
});

// Priced in hours (with per-region prices where the shop has them), or in a
// shop's own currency. Keyed by field rather than a tag, so items saved by an
// earlier version of the sync still parse.
type YswsItem = {
  allowedIn: string[];
  blockedIn: string[];
  description: string;
  name: string;
  usdPerHour?: number;
  verifiedOnly?: boolean;
} & (
  | {
      hours: number;
      regionalHours?: Record<string, number> & { worldwide?: number };
    }
  | { price: { amount: number; unit: string } }
);

const fetchJson = async (url: string): Promise<unknown> =>
  (await fetchWithRetry(url)).json();

// For APIs that wrap their list in an object.
async function listAt<T extends z.ZodType>({
  key,
  schema,
  source,
  url,
}: {
  key: string;
  schema: T;
  source: string;
  url: string;
}): Promise<z.infer<T>[]> {
  const body = z.object({ [key]: z.unknown() }).parse(await fetchJson(url));
  return validItems({ raw: body[key], schema, source });
}

const events = (status: 'ongoing' | 'upcoming') =>
  listAt({
    key: 'data',
    schema: yswsEventSchema,
    source: `events ${status}`,
    url: `https://hackclub.com/api/v1/events?status=${status}&limit=100`,
  });

// Crossroads keeps its live shop behind a login but publishes a dated price
// sheet in its repo; the newest file is the current one.
async function crossroads(): Promise<YswsItem[]> {
  const latest = validItems({
    raw: await fetchJson(
      'https://api.github.com/repos/hackclub/crossroads/contents/planning'
    ),
    schema: githubEntrySchema,
    source: 'crossroads planning folder',
  })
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
  const missing = ['item', 'hours_after'].filter(
    (name) => !columns.includes(name)
  );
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
  return validItems({
    raw: props.shop_items,
    schema: forgeItemSchema,
    source: 'forge',
  }).map((item) => ({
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

const shopSources: {
  load: () => Promise<YswsItem[]>;
  program: string;
  source: string;
}[] = [
  {
    program: 'phantom',
    source: 'phantom.hackclub.com/api/shop',
    load: async () =>
      (
        await listAt({
          key: 'products',
          schema: phantomProductSchema,
          source: 'phantom',
          url: 'https://phantom.hackclub.com/api/shop',
        })
      )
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
        })),
  },
  {
    program: 'taiyaki',
    source: 'taiyaki.hackclub.com/api/shop/items',
    load: async () =>
      validItems({
        raw: await fetchJson('https://taiyaki.hackclub.com/api/shop/items'),
        schema: taiyakiItemSchema,
        source: 'taiyaki',
      })
        .filter(({ isActive, isDraft }) => isActive && !isDraft)
        .map((item) => ({
          name: item.name,
          description: item.description ?? '',
          hours: item.cost,
          allowedIn: item.regions,
          blockedIn: [],
        })),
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
    // Torque's full shop needs a login; the marquee is its public sample.
    load: async () =>
      validItems({
        raw: await fetchJson('https://torque.hackclub.com/api/shop/marquee'),
        schema: torqueItemSchema,
        source: 'torque',
      }).map((item) => ({
        name: item.name,
        description: item.description ?? '',
        price: { amount: item.price, unit: 'torque volts' },
        allowedIn: [],
        blockedIn: [],
      })),
  },
  { program: 'forge', source: 'forge.hackclub.com/shop', load: forge },
];

const SYNC_INTERVAL_MS = 30 * 60_000;
// How long a question waits for a sync when the saved data is old or missing.
const SYNC_WAIT_MS = 15_000;

const eventSync = new SourceSync<YswsEvent>({
  intervalMs: SYNC_INTERVAL_MS,
  name: 'ysws-events',
  sources: {
    ongoing: () => events('ongoing'),
    upcoming: () => events('upcoming'),
  },
});

const shopSync = new SourceSync<YswsItem>({
  intervalMs: SYNC_INTERVAL_MS,
  name: 'ysws-shops',
  sources: Object.fromEntries(
    shopSources.map(({ program, load }) => [program, load])
  ),
});

const OPEN_STATUSES = new Set<string>(
  yswsVerifiedProgramSchema.shape.status.exclude([
    'not-launched',
    'upcoming',
    'ended',
  ]).options
);

const key = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, '');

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
    const { verifiedAt, programs } = await readFile(
      join(skillsPath, 'ysws/references/programs.json'),
      'utf8'
    )
      .then((text) => yswsVerifiedSchema.parse(JSON.parse(text)))
      .catch((error: unknown) => {
        logger.warn('[ysws] could not read the verified programs', { error });
        return { verifiedAt: 'unavailable', programs: [] };
      });
    // The model often calls this tool without loading the ysws skill, so the
    // skill's rules ride in every result, like the notes.
    return {
      instructions: skill.replace(/^---\n[\s\S]*?\n---\n/, '').trim(),
      notes,
      verified: programs,
      verifiedAt,
    };
  })();
  return skillFiles;
}

function dataProblems(): string[] {
  return [
    ...eventSync
      .health()
      .map((health) => ({ ...health, label: `events API (${health.source})` })),
    ...shopSync
      .health()
      .map((health) => ({ ...health, label: `${health.source} shop` })),
  ].flatMap(({ ageMinutes, error, items, label }) => {
    if (ageMinutes === null) {
      return [
        `${label}: never loaded${error ? ` (${error})` : ''}, no data from it`,
      ];
    }
    // Data older than six hours is flagged so the answer can say so.
    if (error || ageMinutes > 6 * 60) {
      return [
        `${label}: showing ${items} items from ${ageMinutes} minutes ago${error ? `, the latest fetch failed (${error})` : ''}`,
      ];
    }
    return [];
  });
}

function words(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9$]+/)
    .filter((word) => word.length > 1)
    .map((word) => word.replace(/s$/, ''));
}

function matches({ query, text }: { query: string[]; text: string }) {
  const haystack = new Set(words(text));
  return query.every((word) => haystack.has(word));
}

// Verified facts win over the events API: it lists ended and not yet launched
// programs as ongoing, misses open ones, and has stale end dates.
const facts = (entry: YswsVerifiedProgram) => ({
  name: entry.name,
  status: entry.status,
  ...(entry.statusNote ? { statusNote: entry.statusNote } : {}),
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

// Every program from the events API and the verified facts, each with the
// slugs a shop could be listed under. Full facts only for the programs asked
// about, so a call stays small.
function programs({
  isWanted,
  listed,
  verified,
}: {
  isWanted: (name: string) => boolean;
  listed: YswsEvent[];
  verified: YswsVerifiedProgram[];
}) {
  const bySlug = new Map(
    verified.flatMap((entry) =>
      entry.apiSlug ? [[entry.apiSlug, entry] as const] : []
    )
  );
  const byName = new Map(verified.map((entry) => [key(entry.name), entry]));
  const seen = new Set<YswsVerifiedProgram>();
  const merged = listed.map((event) => {
    const program = {
      name: event.name,
      slug: event.slug,
      url: event.url,
      startDate: event.startDate,
      endDate: event.endDate ?? 'none published',
      channel: event.slackChannel,
      channelUrl: event.slackUrl,
      description: event.description?.slice(0, 200),
    };
    const entry = bySlug.get(event.slug) ?? byName.get(key(event.name));
    if (!entry) {
      return {
        slugs: [event.slug],
        view: {
          ...program,
          status: event.status === 'upcoming' ? 'upcoming' : 'open',
          statusNote: 'not verified by hand, from the events API only',
        },
      };
    }
    seen.add(entry);
    return {
      slugs: [event.slug, entry.apiSlug],
      view: { ...program, ...facts(entry), channelUrl: event.slackUrl },
    };
  });
  return [
    ...merged,
    ...verified
      .filter((entry) => !seen.has(entry))
      .map((entry) => ({ slugs: [entry.apiSlug], view: facts(entry) })),
  ].map(({ slugs, view }) => ({
    slugs,
    view:
      isWanted(view.name) || !('facts' in view)
        ? view
        : {
            ...view,
            build: undefined,
            shop: undefined,
            facts: undefined,
            description: undefined,
          },
  }));
}

// Dollars per hour only where the shop states both numbers: its own column,
// or a dollar amount in the item name over its hour price.
function usdPerHour(entry: YswsItem): number | undefined {
  if (entry.usdPerHour) {
    return entry.usdPerHour;
  }
  const dollars = Number(/\$(\d+(?:\.\d+)?)/.exec(entry.name)?.[1]);
  return 'hours' in entry && entry.hours && dollars
    ? Math.round((dollars / entry.hours) * 100) / 100
    : undefined;
}

function itemView({
  code,
  entry,
  program,
  source,
}: {
  code: string | undefined;
  entry: YswsItem;
  program: string;
  source: string;
}) {
  const rate = usdPerHour(entry);
  return {
    program,
    item: entry.name,
    ...('hours' in entry
      ? {
          hours:
            (code &&
              (entry.regionalHours?.[code.toLowerCase()] ??
                entry.regionalHours?.worldwide)) ||
            entry.hours,
        }
      : { price: entry.price }),
    ...(rate ? { usdPerHour: rate } : {}),
    ...(entry.verifiedOnly ? { verifiedOnly: true } : {}),
    ...(entry.blockedIn.length > 0 ? { notShippedTo: entry.blockedIn } : {}),
    ...(entry.allowedIn.length > 0 ? { onlyShippedTo: entry.allowedIn } : {}),
    ...(code
      ? {
          availableInCountry:
            !entry.blockedIn.includes(code) &&
            (entry.allowedIn.length === 0 || entry.allowedIn.includes(code)),
        }
      : {}),
    source,
  };
}

// Open by the events API or by the verified facts, so an events API outage
// does not hide every shop. A shop with no data (never loaded) is left out, so
// it shows up under noShopData instead of looking searched and empty.
function openShops({
  ongoing,
  verified,
}: {
  ongoing: YswsEvent[];
  verified: YswsVerifiedProgram[];
}) {
  const slugsWhere = (open: boolean) =>
    verified.flatMap(({ apiSlug, status }) =>
      apiSlug && OPEN_STATUSES.has(status) === open ? [apiSlug] : []
    );
  const ended = new Set(slugsWhere(false));
  const open = new Set(
    [...ongoing.map(({ slug }) => slug), ...slugsWhere(true)].filter(
      (slug) => !ended.has(slug)
    )
  );
  return shopSources
    .filter(({ program }) => open.has(program))
    .map(({ program, source }) => ({
      program,
      source,
      items: shopSync.items(program),
    }))
    .filter(({ items }) => items.length > 0);
}

// Shop items matching any alternative; with none, bestValue lists every item
// whose shop states a rate. bestValue only orders the results: an item still
// filters them, or "cheapest monitor" came back as the overall best-rate list.
function pickItems({
  alternatives,
  bestValue,
  shops,
}: {
  alternatives: string[][];
  bestValue: boolean;
  shops: ReturnType<typeof openShops>;
}) {
  const picked = shops.flatMap(({ program, source, items }) =>
    items
      .filter((entry) =>
        alternatives.length > 0
          ? alternatives.some((query) =>
              matches({ query, text: `${entry.name} ${entry.description}` })
            )
          : bestValue && usdPerHour(entry) !== undefined
      )
      .map((entry) => ({ program, source, entry }))
  );
  // Most things are bought with a grant rather than stocked, so a search that
  // finds no item returns the grants instead of nothing.
  const grants =
    picked.length === 0 && alternatives.length > 0
      ? shops
          .map(({ program, source, items }) =>
            items
              .filter(({ name }) => /grant|stipend/i.test(name))
              .map((entry) => ({ program, source, entry }))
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
  return { grants, picked };
}

const splitItem = (item: string | undefined) =>
  (item ?? '').split(/,|\/|\bor\b/i);

// Which programs get full facts: those named in `program` or `item`, and
// those whose facts match a searched term.
function interest({
  alternatives,
  asked,
  item,
  verified,
}: {
  alternatives: string[][];
  asked: string | undefined;
  item: string | undefined;
  verified: YswsVerifiedProgram[];
}) {
  // A program named in `item` ("crossroads") counts as asked about too; the
  // model often puts it there, and then got no facts back.
  const programKeys = new Set(
    verified.flatMap(({ apiSlug, name }) => [key(name), key(apiSlug ?? '')])
  );
  const wanted = [
    ...(asked ?? '').split(',').map(key),
    ...splitItem(item)
      .map(key)
      .filter((name) => programKeys.has(name)),
  ].filter((name) => name.length > 2);
  // Programs that pay for an item without stocking it (Tickets' cinema
  // snacks, a grant only described in Slack) show up only in their facts.
  // Per search term, so a broad term ("food") cannot crowd out a narrow one
  // ("snack"); a term matching more than 8 programs only names them.
  const perTerm = alternatives.map((query) =>
    verified
      .filter(
        (entry) =>
          OPEN_STATUSES.has(entry.status) &&
          matches({
            query,
            text: [
              entry.earn,
              entry.build,
              entry.deadlines,
              ...(entry.facts ?? []),
            ]
              .filter(Boolean)
              .join(' '),
          })
      )
      .map(({ name }) => name)
  );
  const expand = new Set(perTerm.filter((names) => names.length <= 8).flat());
  return {
    isWanted: (name: string) =>
      expand.has(name) ||
      wanted.some(
        (want) => key(name).includes(want) || want.includes(key(name))
      ),
    perTerm,
  };
}

export const yswsLookupTool = createTool({
  id: 'ysws_lookup',
  description:
    'Look up Hack Club YSWS programs and shop items from live and hand-verified data (pass `program` for full program facts): which programs are open or upcoming (with deadlines and channels), and which public shop items match a search, with hours and country limits. Use it for any YSWS, grant, shop item, hours or deadline question before anything else. Only open programs are returned. Most shops need a login and are not covered; the result names the open programs it has no shop data for, and includes notes of facts only said in Slack (grants in hidden shops, review times, rules). The result starts with `instructions`, the rules for YSWS answers: follow them and read the notes before answering.',
  inputSchema: z.strictObject({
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
  transform: display<{ item?: string }>((input) =>
    input?.item
      ? `looking up ysws shops for ${input.item}`
      : 'looking up open ysws programs'
  ),
  execute: async ({ bestValue = false, country, item, program: asked }) => {
    await Promise.all([
      eventSync.ready({ maxWaitMs: SYNC_WAIT_MS }),
      shopSync.ready({ maxWaitMs: SYNC_WAIT_MS }),
    ]);
    const { instructions, notes, verified, verifiedAt } =
      await loadSkillFiles();
    const ongoing = eventSync.items('ongoing');
    const shops = openShops({ ongoing, verified });
    const code = country?.toUpperCase();
    const alternatives = splitItem(item)
      .map(words)
      .filter((query) => query.length > 0);
    const { isWanted, perTerm } = interest({
      alternatives,
      asked,
      item,
      verified,
    });
    const all = programs({
      isWanted,
      listed: [...ongoing, ...eventSync.items('upcoming')],
      verified,
    });
    const openPrograms = all.filter(({ view }) =>
      OPEN_STATUSES.has(view.status)
    );
    const { grants, picked } = pickItems({ alternatives, bestValue, shops });
    const covered = new Set(shops.map(({ program }) => program));
    const fetchedAt = Math.min(
      ...eventSync
        .health()
        .map(({ ageMinutes }) => Date.now() - (ageMinutes ?? 0) * 60_000)
    );
    const problems = dataProblems();
    return {
      instructions,
      fetchedAt: new Date(fetchedAt).toISOString(),
      verifiedAt,
      programsMentioningItem: [...new Set(perTerm.flat())],
      ongoing: openPrograms.map(({ view }) => view),
      upcoming: all
        .filter(
          ({ view }) =>
            view.status === 'upcoming' || view.status === 'not-launched'
        )
        .map(({ view }) => view),
      closed: all
        .filter(({ view }) => view.status === 'ended')
        .map(({ view: { name, statusNote } }) => ({ name, statusNote })),
      items:
        alternatives.length === 0 && !bestValue
          ? []
          : [...picked, ...grants]
              .slice(0, bestValue ? 15 : 40)
              .map((found) => itemView({ code, ...found })),
      ...(grants.length > 0
        ? {
            note: 'No item matched, so items lists every grant in the visible shops. Say which grant would pay for what they asked.',
          }
        : {}),
      shopsSearched: [...covered],
      noShopData: openPrograms
        .filter(({ slugs }) => !slugs.some((slug) => slug && covered.has(slug)))
        .map(({ view }) => view.name),
      ...(problems.length > 0 ? { dataProblems: problems } : {}),
      notes,
    };
  },
});
