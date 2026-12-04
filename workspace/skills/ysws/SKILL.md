---
name: ysws
description: Find Hack Club YSWS ("You Ship, We Ship") programs, hackathons and events that are open now or coming soon, and what their shops stock. Use when someone asks for a YSWS, a Hack Club program, an event, an IRL, a grant or shop item (phone, laptop, food, 3D printer, steam deck, rubik's cube, anything), hours for an item, the best dollars per hour, what is launching soon, or whether a program has ended. Never answer these from memory.
---

# YSWS finder

Programs open and close every week and shops change daily, so anything you
remember is out of date. In past answers the common mistakes were: saying
"nothing has X" when X sat in a shop gorkie could not see, recommending a
program that had closed because its shop was still up, and quoting old
deadlines and rates. Every fact in an answer comes from a source below,
fetched this turn.

## 1. Which programs are open: the events API

The only source for open or closed. Not the YSWS catalog, not
hackclub.com/programs, not a shop page, not a spend ledger. Run it in the
sandbox with `execute_command` (`fetch_url` returns an excerpt, not JSON):

```bash
curl -s 'https://hackclub.com/api/v1/events?status=ongoing&limit=100' \
  | jq -c '.data[] | {slug, name, url, endDate, slackChannel, slackUrl, description, projectTypes, format, inPerson}'
curl -s 'https://hackclub.com/api/v1/events?status=upcoming&limit=100' \
  | jq -c '.data[] | {slug, name, url, startDate, endDate, slackChannel, description}'
```

- Recommend only `ongoing`, and `upcoming` when someone asks what is coming.
  A program missing from both lists is closed, even if its site and shop are
  still up (Crescent, Alchemize, Scraps and Pixl all were). Nobody can earn
  there, so never suggest it for a prize.
- `endDate` null means no deadline is published: say that, never guess one.
  Copy each date from that program's own row. Within 7 days, say so.
- `inPerson.start`/`end` in the past means that event already happened.
- If the program's own page says it has ended, it has ended, whatever the
  list says (FuseRing's did).
- If the fetch fails, say the live list is unavailable. Never fall back to
  programs you remember.

## 2. What the shops stock

Run this for any question about an item, a grant, hours or value. It prints
`program, item, hours` for every public shop of an open program:

```bash
curl -s 'https://hackclub.com/api/v1/events?status=ongoing&limit=100' | jq -r '.data[].slug' > /tmp/open.txt
open() { grep -qx "$1" /tmp/open.txt; }
{
open phantom && curl -s https://phantom.hackclub.com/api/shop \
  | jq -r '.products[]|select(.available)|"phantom\t\(.name)\t\(.priceHours)h"'
open taiyaki && curl -s https://taiyaki.hackclub.com/api/shop/items \
  | jq -r '.[]|select(.isActive and (.isDraft|not))|"taiyaki\t\(.name)\t\(.cost)h"'
if open crossroads; then
  f=$(curl -s https://api.github.com/repos/hackclub/crossroads/contents/planning \
    | jq -r '[.[].name|select(test("^shop-price-per-hour.*csv$"))]|sort|last')
  curl -s "https://raw.githubusercontent.com/hackclub/crossroads/main/planning/$f" \
    | awk -F, 'NR>1{printf "crossroads\t%s\t%sh%s\n",$1,$6,($11==""?"":"\tnot in: "$11)}'
fi
} 2>/dev/null > /tmp/shops.tsv
grep -i 'ITEM' /tmp/shops.tsv   # replace ITEM; try a few spellings
```

- The hours are what the item costs in hours of building. Crossroads rows
  also say which countries cannot get it.
- That covers three shops. Most others need a login: Embassy, Shredder,
  Tickets, Fallen, Mipmap, Battletown, Bashed, Torque, Half Life and more.
  Some list rewards on a public page: Expedition (`/rewards`, tiers in hours),
  Haggle (`/shop/`, 1 coin per hour), Embassy's homepage (10 stamps per hour,
  a few sample items). Open those with `fetch_url` when they fit.
- For an item, also run `search_slack` for its name over the last 30 days.
  People post what shops stock ("embassy has a 3x3 cube in shop"). Keep only
  hits about an open program, and cite the message.

## 3. Rates, review times and rules

- Only from a page you opened this turn or a Slack message you cite, and only
  for the program it belongs to. No numbers from memory, and never work out a
  dollar rate yourself from totals or ledgers.
- Dollars per hour: the Crossroads CSV has a `US $/hour` column per item.
  Other programs only when a page or message states the rate.
- From Slack, use the newest message, say its date, and prefer the program's
  bulletin or help channel. A newer bulletin that extends a deadline beats
  the list's `endDate`: "extended to dec 10 per #crescent".

## 4. Read the question right

- "Grant" means something you earn by building: a shop item or a stipend. A
  "food grant" is food you earn, not a food-themed program; a "phone grant"
  is a phone you earn, not phone accessories.
- A theme ("avengers ysws", "music ysws") is about what you build. Match it
  against the list's descriptions.

## 5. Answer

People in #ysws-finder answer in one line: "#crossroads has one, ends feb 28".
Match that.

- Lead with the direct answer, then at most 3 programs, one short line each:
  name linked to its `url`, what you get and the hours (only if verified),
  the deadline, and the channel as `[#slackChannel](slackUrl)` from the
  list row (no lookup needed).
- Not finding an item proves nothing, because most shops are hidden. Never
  say "nothing has X" or "nothing open". Say what you found, then name the
  open programs whose shops you could not see: "couldn't see the #embassy or
  #shredder shops, ask there".
- For a theme with no fit, say so in one line and name the closest open
  option. Never stretch an ended or unrelated program to fit.
- Under 500 characters unless they asked for a full list. No headings, no
  tables, no closing offer, no em dashes.
