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
  `upcoming` when someone asks what is coming. Never recommend `ended`.
- `endDate` can be null, which means no deadline is published. Say that, do not
  guess one. Check each `endDate` against today's date yourself, and drop or flag
  anything ending in the next few days.
- If the fetch fails, say the live list is unavailable right now. Do not fall
  back to programs you remember.

## Match the request

- The list says little about prizes. For a specific grant or prize ("phone
  grant", "food", "3D printer", "$ per hour"), open the `url` of the few
  programs that could fit with `fetch_url` and check their page or shop. Only
  say a program gives something if a page you read this turn says so.
- Search the `#ysws` and program channels with `search_slack` when the site does
  not answer it, such as payout rates or review times people report.
- If nothing open fits, say so plainly and name the closest open option. Do not
  stretch an ended or unrelated program to fit.

## Answer

- Three to five programs at most, best fit first. For each: the name linked to
  its `url`, one line on what you build and get, the deadline (or "no deadline
  listed"), and `#slackChannel` when there is one.
- Say what you checked: "From hackclub.com's live program list, checked today."
- Keep it short. In a busy channel, one tight answer beats a long thread.
