import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { logger } from '../lib/logger';
import {
  forgePageSchema,
  githubContentsSchema,
  input,
  output,
  phantomShopSchema,
  taiyakiItemsSchema,
  torqueMarqueeSchema,
  type YswsEvent,
  type YswsItem,
  type YswsShop,
  type YswsVerifiedProgram,
  yswsEventsSchema,
  yswsVerifiedSchema,
} from '../types/tools/index';
import { skillsPath } from '../workspace';

async function getJson(url: string): Promise<unknown> {
  const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!response.ok) {
    throw new Error(`${url} returned ${response.status}`);
  }
  return response.json();
}

async function events(status: 'ongoing' | 'upcoming'): Promise<YswsEvent[]> {
  return yswsEventsSchema.parse(
    await getJson(
      `https://hackclub.com/api/v1/events?status=${status}&limit=100`
    )
  ).data;
}

async function phantom(): Promise<YswsItem[]> {
  const { products } = phantomShopSchema.parse(
    await getJson('https://phantom.hackclub.com/api/shop')
  );
  return products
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
    }));
}

async function taiyaki(): Promise<YswsItem[]> {
  const items = taiyakiItemsSchema.parse(
    await getJson('https://taiyaki.hackclub.com/api/shop/items')
  );
  return items
    .filter(({ isActive, isDraft }) => isActive && !isDraft)
    .map((item) => ({
      name: item.name,
      description: item.description ?? '',
      hours: item.cost,
      allowedIn: item.regions,
      blockedIn: [],
    }));
}

// Crossroads keeps its live shop behind a login but publishes a dated price
// sheet in its repo; the newest file is the current one.
async function crossroads(): Promise<YswsItem[]> {
  const files = githubContentsSchema
    .parse(
      await getJson(
        'https://api.github.com/repos/hackclub/crossroads/contents/planning'
      )
    )
    .map(({ name }) => name)
    .filter((name) => /^shop-price-per-hour.*\.csv$/.test(name))
    .sort();
  const response = await fetch(
    `https://raw.githubusercontent.com/hackclub/crossroads/main/planning/${files.at(-1)}`,
    { signal: AbortSignal.timeout(20_000) }
  );
  const [header = '', ...rows] = (await response.text()).trim().split('\n');
  const columns = header.split(',');
  return rows.map((row) => {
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
  });
}

// Torque's full shop needs a login; the marquee is its public sample.
async function torque(): Promise<YswsItem[]> {
  return torqueMarqueeSchema
    .parse(await getJson('https://torque.hackclub.com/api/shop/marquee'))
    .map((item) => ({
      name: item.name,
      description: item.description ?? '',
      price: { amount: item.price, unit: 'torque points' },
      allowedIn: [],
      blockedIn: [],
    }));
}

async function forge(): Promise<YswsItem[]> {
  const response = await fetch('https://forge.hackclub.com/shop', {
    signal: AbortSignal.timeout(20_000),
  });
  const page = /<script data-page="app"[^>]*>(.*?)<\/script>/s.exec(
    await response.text()
  )?.[1];
  if (!page) {
    throw new Error('forge.hackclub.com/shop has no page data');
  }
  return forgePageSchema
    .parse(JSON.parse(page))
    .props.shop_items.map((item) => ({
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
];

interface Snapshot {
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

let cached: Promise<Snapshot> | undefined;
let cachedAt = 0;

async function load(): Promise<Snapshot> {
  const [ongoing, upcoming] = await Promise.all([
    events('ongoing'),
    events('upcoming'),
  ]);
  const { verifiedAt, programs: verified } = await verifiedPrograms();
  const ended = new Set(
    verified
      .filter(({ status }) => !OPEN_STATUSES.has(status))
      .flatMap(({ apiSlug }) => (apiSlug ? [apiSlug] : []))
  );
  const open = new Set(
    ongoing.map(({ slug }) => slug).filter((slug) => !ended.has(slug))
  );
  // A shop whose program is not in the ongoing list is closed even if the
  // shop still answers, so it never reaches an answer.
  const shops = await Promise.all(
    shopSources
      .filter(({ program }) => open.has(program))
      .map(async ({ program, source, load: loadItems }) => ({
        program,
        source,
        items: await loadItems().catch((error: unknown) => {
          logger.warn('[ysws] shop fetch failed', { error, program });
          return [];
        }),
      }))
  );
  const [skill = '', notes = ''] = await Promise.all(
    ['ysws/SKILL.md', 'ysws/references/notes.md'].map((path) =>
      readFile(join(skillsPath, path), 'utf8').catch((error: unknown) => {
        logger.warn('[ysws] could not read a skill file', { error, path });
        return '';
      })
    )
  );
  // The model often calls this tool without loading the ysws skill, so the
  // skill's rules ride in every result, like the notes.
  const instructions = skill.replace(FRONTMATTER, '').trim();
  return {
    fetchedAt: Date.now(),
    instructions,
    notes,
    ongoing,
    upcoming,
    shops,
    verified,
    verifiedAt,
  };
}

function snapshot(): Promise<Snapshot> {
  if (!cached || Date.now() - cachedAt > 30 * 60_000) {
    cachedAt = Date.now();
    cached = load().catch((error: unknown) => {
      cached = undefined;
      throw error;
    });
  }
  return cached;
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

export const yswsLookupTool = createTool({
  id: 'ysws_lookup',
  description:
    'Look up Hack Club YSWS programs and shop items from live and hand-verified data (pass `program` for full program facts): which programs are open or upcoming (with deadlines and channels), and which public shop items match a search, with hours and country limits. Use it for any YSWS, grant, shop item, hours or deadline question before anything else. Only open programs are returned. Most shops need a login and are not covered; the result names the open programs it has no shop data for, and includes notes of facts only said in Slack (grants in hidden shops, review times, rules). The result starts with `instructions`, the rules for YSWS answers: follow them and read the notes before answering.',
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
        'Return the items worth the most dollars per hour across every shop, for "best rate" questions.'
      ),
  }),
  outputSchema: output({
    instructions: z.string(),
    fetchedAt: z.string(),
    ongoing: z.array(z.record(z.string(), z.unknown())),
    upcoming: z.array(z.record(z.string(), z.unknown())),
    closed: z.array(z.record(z.string(), z.unknown())),
    verifiedAt: z.string(),
    programsMentioningItem: z.array(z.string()),
    items: z.array(z.record(z.string(), z.unknown())),
    note: z.string().optional(),
    shopsSearched: z.array(z.string()),
    noShopData: z.array(z.string()),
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
      fetchedAt,
      instructions,
      notes,
      ongoing,
      upcoming,
      shops,
      verified,
      verifiedAt,
    } = await snapshot();
    const alternatives = (item ?? '')
      .split(/,|\/|\bor\b/i)
      .map(words)
      .filter((query) => query.length > 0);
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
    // Verified facts win over the events API: it lists ended and unlaunched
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
    const wanted = (asked ?? '')
      .split(',')
      .map(key)
      .filter((name) => name.length > 2);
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
    // Dollars per hour only where the shop states both numbers: its own
    // column, or a dollar amount in the item name over its hour price.
    const usdPerHour = (entry: YswsItem) => {
      if (entry.usdPerHour) {
        return entry.usdPerHour;
      }
      const dollars = Number(/\$(\d+(?:\.\d+)?)/.exec(entry.name)?.[1]);
      return entry.hours && dollars
        ? Math.round((dollars / entry.hours) * 100) / 100
        : undefined;
    };
    const picked = shops.flatMap(({ program: slug, source, items: list }) =>
      list
        .filter((entry) =>
          bestValue
            ? usdPerHour(entry) !== undefined
            : alternatives.some((query) =>
                matches({ query, text: `${entry.name} ${entry.description}` })
              )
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
                ...(entry.hours === undefined
                  ? { price: entry.price }
                  : {
                      hours:
                        (code &&
                          (entry.regionalHours?.[code.toLowerCase()] ??
                            entry.regionalHours?.worldwide)) ||
                        entry.hours,
                    }),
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
      noShopData: openPrograms
        .filter(
          (entry) => !('slug' in entry && entry.slug && covered.has(entry.slug))
        )
        .map(({ name }) => name),
      notes,
    };
  },
});
