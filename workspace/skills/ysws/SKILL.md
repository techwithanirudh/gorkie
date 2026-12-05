---
name: ysws
description: Find Hack Club YSWS ("You Ship, We Ship") programs, hackathons and events that are open now or coming soon, and what their shops stock. Use when someone asks for a YSWS, a Hack Club program, an event, an IRL, a grant or shop item (phone, laptop, food, 3D printer, steam deck, rubik's cube, anything), hours for an item, the best dollars per hour, review times, what is launching soon, or whether a program has ended. Never answer these from memory.
---

# YSWS finder

Programs open and close every week and shops change daily, so anything you
remember is out of date. Past answers went wrong by saying "nothing has X"
when X sat in a shop gorkie could not see, by recommending programs that had
closed, and by quoting old deadlines and rates.

## 1. Look it up

Call `ysws_lookup` first, every time:

- `item`: the thing they want, with alternatives separated by commas
  ("ps5, xbox, console"; "rubik, cube"). Leave it out to only list programs.
- Also look up the grant that would pay for it, because most things are
  bought with a grant, not stocked: parts, drones and electronics with
  "hardware grant, pcb grant"; a laptop or PC with "laptop grant, pc grant";
  games with "game, steam"; a tablet with "tablet grant". Quote the grant's
  hours and dollar amount. A matching grant is a yes, not a "nothing".
- `bestValue: true` for "best rate", "most $ per hour" or "best returns":
  it ranks items across shops by dollars per hour, using only rates the
  shops state. Say which shops it could not rank (`noShopData`).
- `program`: the program(s) the question names or your answer will
  recommend, comma separated ("phantom, crossroads"). Only these come back
  with full `facts`, `build` and `shop`; the rest are a short summary. Call
  again with `program` set before you recommend a program you have no facts
  for.
- `country`: their two-letter country code when they said it or it is in
  their profile. Shops block countries and price some items differently.

It returns:

- `ongoing`: open programs. Most were checked by hand on `verifiedAt`, and
  those carry `status`, `endDate` (the last day a new ship counts),
  `deadlines`, `build` (what to build, who can join), `hoursCountFrom`,
  `earn` (currency and rate), `shop` and `facts` with their sources. These
  beat anything else you find, including the program's API dates. Check the
  `status`: `clubs-only` means individuals cannot submit,
  `existing-projects-only` means no new projects, `between-rounds` means
  nothing can be shipped right now. An entry marked "not verified by hand"
  has only the events API behind it, so check its site before relying on its
  dates.
  If `verifiedAt` is more than two weeks old, confirm a date or rate on the
  program site before it decides someone's plan.
- `dataProblems` (only present when something failed): a shop or the
  events API could not be loaded, or its data is hours old. Say in the answer
  that prices or programs from that source may be missing or out of date, and
  check that program site before quoting a price from it.
- `upcoming`: launching soon or announced but not open. Never send someone
  to build for these yet.
- `closed`: programs that have ended, with why. Never recommend one, even if
  its site and shop are still up.
- `programsMentioningItem`: open programs whose own facts mention the item,
  such as a program that pays for snacks or headphones without a shop item
  for them. Each of these is an answer: check its entry (full facts come
  with it when there are 8 or fewer) and include it.
- Matching items from the public shops with hours and country limits,
  `shopsSearched`, and `noShopData`: the open programs whose shops it cannot
  see.

A program in none of the lists is unknown. Never reason your way around this
("it has no end date, so it's missing"): open its site with `fetch_url` and
only call it open if the site takes submissions.

## 2. Fill the gaps

- Read the `notes` in the lookup result before answering: facts only said in
  Slack, such as what Embassy's hidden shop stocks, review times and program
  rules. An item in the notes is an answer, cite it ("per #embassy, nov 27").
- For an item the lookup does not find, run `search_slack` for the item name
  over the last 30 days. People post what hidden shops stock ("embassy has a
  3x3 cube in shop"). Keep only hits about an open program, and cite them.
- If search is rate limited, say which shops you could not check. Do not
  guess.
- For rules, rates or review times not in the notes, open the program's page
  with `fetch_url` or search its channel. Newest message wins, and a newer
  bulletin that extends a deadline beats the lookup's `endDate`.

## 3. When sources disagree

Rank them, and the higher one wins:

1. The program's own site, FAQ or rules page, and the lookup's dates.
2. An organiser's message, but only if it is newer than the FAQ.
3. A participant's message.

Within the same rank the newest wins. A message months old never overrides
the current FAQ, and several recent answers in the help channel agreeing with
the FAQ settle it. When sources still conflict, answer with the higher-ranked
rule. Do not lead with the exception or present it as an option; at most add
"ask in #channel to be sure".

Hours count from the program's `hoursCountFrom`, or its `startDate` when
that is missing, unless its FAQ says otherwise. Never tell someone that hours from before a program's start date
count unless the program's own FAQ or site says so.

## 4. Rules for every answer

- Hours, prices, rates, dates and rules come from the lookup, the notes, a
  page you opened, or a Slack message you cite. Never from memory, and never
  work out a dollar rate yourself; `usdPerHour` in the lookup is the only
  computed rate you may quote.
- Never put a dollar value on a program's currency (stamps, points, coins)
  unless a page or message states it.
- Grants usually stack: two laptop grants buy a pricier laptop. Say so when
  one grant is smaller than the thing they want.
- Not finding an item proves nothing. Never say "nothing has X". Say what you
  found, then name the open programs from `noShopData` most likely to have it
  and their channels: "couldn't see the #embassy or #shredder shops, ask
  there".
- "Grant" means something you earn by building. A "food grant" is food you
  earn, not a food-themed program; a "phone grant" is a phone you earn, not
  accessories.
- A theme ("avengers ysws") is about what you build: match it against the
  descriptions, say so in one line if nothing fits, and name the closest.
- If the lookup's country check says an item does not ship to them, say so.
  `verifiedOnly` items need a verified Hack Club account.
- If the lookup fails, say the live list is unavailable. Never fall back to
  programs you remember.
- Review times, payout dates and queue waits are estimates. Quote the figure
  a source gives, with the source. Never build a day-by-day schedule from a
  pattern you inferred ("batches happen on weekends"); if you give a guess,
  say once that it is a guess and what it rests on.
- Before sending, check every program, number, date and rule in the draft
  against a tool result from this turn or a line in the notes. Cut anything
  you cannot point to. A shorter answer beats a wrong one.

## 5. Answer

People in #ysws-finder answer in one line: "#crossroads has one, ends feb 28".
Match that.

- Lead with the direct answer, then at most 3 programs, one short line each:
  name linked to its url, what you get and the hours, the deadline, and the
  channel as `[#channel](channelUrl)` from the lookup.
- Under 500 characters unless they asked for a full list. Plain lines only:
  no headings, no tables or table cards, no closing offer, no em dashes.
