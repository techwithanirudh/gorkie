import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { exa, withExaTimeout } from '../lib/exa';
import { assertWithinLimit } from '../lib/limits';
import { display } from '../lib/tool';

export const fetchUrlTool = createTool({
  id: 'fetch_url',
  description: `Fetch a readable excerpt from a specific, known public URL (an article, doc page, README, or link someone shared). Not for search; use search_web to find URLs first.

This extracts readable article content, so it fails on anything that isn't a plain public page:
- GitHub source/directory pages (blob, tree, raw.githubusercontent.com); clone the repo or use the gh CLI instead.
- Authenticated or private services: Google Docs, Confluence, Jira, internal wikis, paywalled articles.
- Slack URLs; use Slack tools instead.
- Search result or directory listing pages.
- Raw/binary file downloads: PDFs, images, zips.

Each call uses one of the person's web lookups, the same limit as search_web.`,
  inputSchema: z.strictObject({
    url: z.url().describe('The exact URL to fetch.'),
  }),
  transform: display<{ url?: string }>((input) =>
    input?.url && URL.canParse(input.url)
      ? `reading ${new URL(input.url).hostname}`
      : 'reading a page'
  ),
  execute: async ({ url }, { abortSignal, requestContext }) => {
    await assertWithinLimit({ kind: 'web', requestContext });
    const [result] = (
      await withExaTimeout({
        request: exa.getContents([url], {
          text: { maxCharacters: 8000 },
          livecrawl: 'preferred',
          livecrawlTimeout: 15_000,
        }),
        signal: abortSignal,
      })
    ).results;
    if (!result?.text) {
      throw new Error(
        `Could not fetch content from ${url}. This says nothing about what the page contains: the extractor returns nothing for JSON APIs, raw files and many script-rendered pages. Get it with curl through execute_command in the sandbox instead (pipe JSON to jq), or use a browser for pages that need one.`
      );
    }
    return {
      url: result.url,
      title: result.title ?? result.url,
      text: result.text,
    };
  },
});
