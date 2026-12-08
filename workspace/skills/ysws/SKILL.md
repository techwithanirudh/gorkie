---
name: ysws
description: Find Hack Club YSWS ("You Ship, We Ship") programs, hackathons and events that are open now or coming soon, and what their shops stock. Use when someone asks for a YSWS, a Hack Club program, an event, an IRL, a grant or shop item (phone, laptop, food, 3D printer, steam deck, rubik's cube, anything), hours for an item, the best dollars per hour, review times, what is launching soon, or whether a program has ended. Never answer these from memory.
---

# YSWS finder

Programs open and close every week and shops change daily, so anything you
remember is out of date. Past answers went wrong in the same few ways:
dropping a program whose shop needs a login (Crossroads, Embassy, Taiyaki,
Shredder) instead of checking its channel, recommending programs that had
closed or not launched (Throttle, Alchemize, Expedition, FuseRing), quoting
old deadlines and rates, and trusting a stale "verified" fact over a newer
organiser message.

A YSWS answer is only sent after every claim in it has been checked. Take as
many tool calls as that needs; a slow right answer beats a fast wrong one. Do
all five steps below, in order, every time.

## Step 1. Search wide

Call `ysws_lookup` more than once:

- `item`: the thing they want plus its synonyms, comma separated ("ps5,
  xbox, console"; "monitor, screen, display"; "rubik, cube, puzzle"). Then a
  second call for the grant that would pay for it, because most things are
  bought with a grant, not stocked: parts, drones and electronics with
  "hardware grant, pcb grant"; a laptop, PC or monitor with "laptop grant, pc
  grant, pc parts grant"; games with "game, steam"; a tablet with "tablet
  grant". A matching grant is a yes, not a "nothing".
- `bestValue: true` for "best rate", "cheapest", "fewest hours", "most $ per
  hour" or "best returns". It ranks items across shops by dollars per hour,
  using only rates the shops state.
- `program`: every program you might recommend, comma separated, so each
  comes back with full `facts`. Call again with `program` set before you
  recommend a program you have no facts for.
- `country`: their two-letter country code when they said it or it is in
  their profile. Shops block countries and price some items differently.

What comes back:

- `ongoing`: open programs with `status`, `endDate` (the last day a new ship
  counts), `deadlines`, `build`, `hoursCountFrom`, `earn`, `shop`, `facts`
  and `checkedAt` (the day a person last checked them). `clubs-only` means
  individuals cannot submit, `existing-projects-only` means no new projects,
  `between-rounds` means nothing can be shipped right now. A `warning` means
  the end date has passed. "not verified by hand" means only the events API
  is behind it.
- `upcoming`: not open yet. Never send someone to build for these.
- `closed`: ended. Never recommend one, even if its site and shop are up.
- `unconfirmed`: sources disagree on whether it takes new ships. Never
  recommend it as open; at most say "unconfirmed, ask in #channel".
- `programsMentioningItem`: open programs whose facts mention the item. Each
  is a candidate answer.
- `items`, `shopsSearched`, and `noShopData`: the open programs whose shops
  the tool cannot see, with their channels.
- `dataProblems`: a source failed or is hours old. Say so in the answer.
- `notes`: facts only said in Slack. Read them every time.

A program in none of the lists is unknown. Open its site with `fetch_url`
and only call it open if the site takes submissions.

## Step 2. Fill the hidden shops

For each program in `noShopData` that plausibly has the item (its `earn`,
`facts` or notes mention grants or a shop), run `search_slack` before
answering, never skip it:

- the item and its grant in that program's channels over the last 30 days:
  "pc grant in:#crossroads", "drip in:#embassy", "phone in:#taiyaki".
- the item across Slack: "phone grant after:<30 days ago>".
- for a price, also "<item> tickets", "<item> stamps", "<item> hours", or the
  program's currency.

Keep only hits about a program that is open now, and cite them ("per
#embassy, dec 3"). If a hidden shop still cannot be checked, or search is
rate limited, name it in the answer: "couldn't see the #shredder shop, ask
there". Never leave it out silently and never say "nothing has X".

## Step 3. Confirm every program you will recommend

For each one, write down from this turn's tool results:

1. Open for NEW submissions today: `status` is `open` in `ongoing`, there is
   no `warning`, and nothing newer says it closed, paused or has not
   launched. An end date that is still in the future is not enough, and a
   site that still loads is not enough.
2. The deadline: `endDate` or `deadlines`, or "no deadline announced".
3. The hours or price of the thing, from `items`, `facts`, notes or a cited
   message.
4. The rate, only if a source states it (`usdPerHour`, `earn`).
5. What it actually pays for. A grant restricted to something else (Tickets
   only covers cinema tickets and snacks) does not answer the question.

If `checkedAt` is more than 7 days old, or the program could decide their
plan (a deadline, a trip, a big purchase), check its channel for anything
newer: `search_slack` with "in:#channel" over the last 14 days, looking for
organiser posts about deadlines, extensions, closing, launching or prices.

## Step 4. Resolve conflicts, newest primary source wins

Rank sources, higher wins:

1. The program's own site, FAQ, rules page or repo, and an organiser's
   message newer than them.
2. The lookup's hand-checked facts (`checkedAt`).
3. A participant's message, including someone correcting gorkie.

Within a rank the newest wins. An organiser message newer than `checkedAt`
beats the lookup. A user saying gorkie is wrong ("X isn't running", "Y has a
Z grant") is a lead, not a fact: check it in the program's channel or site
this turn, and if you cannot settle it, say the point is disputed instead of
repeating the old claim. Several recent help-channel answers agreeing with the
FAQ settle it. Do not lead with an exception; at most add "ask in #channel to
be sure".

Hours count from `hoursCountFrom`, or `startDate` when that is missing.
Never say hours from before then count unless the program's FAQ says so.

## Step 5. Verify the draft, then send

For complex answers (several programs, a ranking, a price comparison, or
anything someone could spend weeks of work on), hand the draft to a checker
when you can delegate: send `agent-research` the question, the draft, and
each claim with the source you used, and ask it to recheck every claim
against `ysws_lookup`, the program site and the program's Slack channel, and
return each claim as confirmed, wrong (with the correct value and source) or
unverifiable. If you are that checker, do exactly this and do not delegate.

Either way, before sending, go through the draft line by line:

- Every program, number, date, rate and rule points to a tool result from
  this turn, a notes line, or a cited message. Cut anything that does not.
- Every recommended program passed step 3.
- Every number matches its source exactly. Never compute a dollar rate
  yourself; `usdPerHour` is the only computed rate you may quote, and never
  put a dollar value on a currency unless a source states it.
- Every hidden shop you could not check is named.
- The question was answered for the thing asked (a "phone grant" is a phone
  you earn, not accessories), and for the best option, not only the first.

If a check fails, fix the draft and check again. Say once what you could not
verify rather than guessing.

## Answer

People in #ysws-finder answer in one line: "#crossroads has one, ends feb 28".
Match that.

- Lead with the direct answer, then at most 3 programs, one short line each:
  name linked to its url, what you get and the hours, the deadline, and the
  channel as `[#channel](channelUrl)` from the lookup.
- Then one line for what you could not verify, if anything.
- Grants usually stack: two laptop grants buy a pricier laptop. Say so when
  one grant is smaller than the thing they want.
- If the country check says an item does not ship to them, say so.
  `verifiedOnly` items need a verified Hack Club account.
- Review times and payout dates are estimates: quote a source's figure with
  the source, never a schedule you inferred.
- A theme ("avengers ysws") is about what you build: match descriptions,
  and say so in one line if nothing fits.
- If the lookup fails, say the live list is unavailable. Never fall back to
  programs you remember.
- Under 500 characters unless they asked for a full list. Plain lines only:
  no headings, no tables, no closing offer, no em dashes. Reply in the
  language they wrote in.
