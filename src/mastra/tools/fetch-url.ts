import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { exa as exaConfig } from '../config';
import { exa, withExaTimeout } from '../lib/exa';
import { assertWithinLimit } from '../lib/limits';
import { input, output } from '../types/tools/index';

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
  inputSchema: input({
    url: z.url().describe('The exact URL to fetch.'),
  }),
  outputSchema: output({
    url: z.url(),
    title: z.string(),
    text: z.string(),
  }),
  transform: {
    display: {
      input: ({ input }) => ({
        summary:
          input?.url && URL.canParse(input.url)
            ? `reading ${new URL(input.url).hostname}`
            : 'reading a page',
      }),
      output: ({ output }) => ({
        summary: output?.title ?? output?.url ?? 'URL fetched',
      }),
    },
  },
  execute: async ({ url }, { abortSignal, requestContext }) => {
    await assertWithinLimit({ kind: 'web', requestContext });
    const [result] = (
      await withExaTimeout({
        request: exa.getContents([url], {
          text: { maxCharacters: 8000 },
          livecrawl: 'preferred',
          livecrawlTimeout: exaConfig.livecrawlTimeoutMs,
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
