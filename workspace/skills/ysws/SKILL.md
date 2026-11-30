---
name: ysws
description: Find Hack Club YSWS ("You Ship, We Ship") programs, hackathons and events that are open now or coming soon. Use when someone asks for a YSWS, a Hack Club program, an event, an IRL, a grant (phone, laptop, food, 3D printer, hardware, domain, plushie, anything), the best dollars per hour, what is launching soon, or whether a program has ended. Never answer these from memory.
---

# YSWS finder

Programs open and close every week, so anything you remember is probably out of
date. Recommending a program that has ended is the most common way to get this
wrong. Every answer comes from the live list below, fetched this turn.

## Get the live list

Hack Club's own programs page reads this API. Fetch it in the sandbox with
`execute_command`, not with `fetch_url`, which returns a page excerpt instead of
the JSON:

```bash
curl -s 'https://hackclub.com/api/v1/events?status=ongoing' \
  | jq -c '.data[] | {name, url, endDate, description, projectTypes, slackChannel, inPerson, format}'
curl -s 'https://hackclub.com/api/v1/events?status=upcoming' \
  | jq -c '.data[] | {name, url, startDate, endDate, description, slackChannel}'
```

- `status` is `ongoing`, `upcoming` or `ended`. Only recommend `ongoing`, and
  `upcoming` when someone asks what is coming. Never recommend `ended`, and
  never present a program that is not in the ongoing or upcoming list as open.
  If the person names one that is missing, say it is not listed as open.
- `endDate` can be null, which means no deadline is published. Say that, do not
  guess one. Copy each date from that program's own row. Anything ending within
  7 days of today, say so ("ends tomorrow").
- `inPerson.start`/`end` in the past means that event already happened.
- If the fetch fails, say the live list is unavailable right now. Do not fall
  back to programs you remember.

## Match the request

- Read the list first and pick the 2 or 3 programs whose description fits.
  For a specific prize ("phone", "3D printer", "$ per hour"), open at most 3
  of those programs' `url` with `fetch_url`, then answer. Many shops need a
  login, so a page often says nothing about prizes; do not keep opening more
  pages to find one.
- Only state a prize, hour count, rate, city or rule if the list row or a page
  you opened this turn says it, and only for the program that page belongs to.
  Otherwise say "check the shop" or "ask in #channel". No numbers from memory.
- When the pages do not answer it (payout rates, review times, what a grant
  covers), search the program's channel with `search_slack` and cite the message.
- If nothing open fits, say so in one line and name the closest open option.
  Do not stretch an ended or unrelated program to fit.

## Answer

People in #ysws-finder answer in one line: "#crossroads has one, ends feb 28".
Match that.

- Lead with the direct answer. Then at most 3 programs, one short line each:
  name linked to its `url`, what you get (only if verified), the deadline, and
  `#slackChannel`.
- Under 500 characters unless they asked for a full list. No headings, no
  tables, no closing offer, no em dashes.
- End with "(live list, checked today)".
