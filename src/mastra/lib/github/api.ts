import { request } from '@octokit/request';
import { z } from 'zod';
import type { RepoPush } from '../../types';
import { logger } from '../logger';

async function githubApi({
  path,
  token,
}: {
  path: string;
  token: string;
}): Promise<{ data: unknown } | { error: string }> {
  try {
    const response = await request(`GET ${path}`, {
      headers: { authorization: `Bearer ${token}`, 'user-agent': 'gorkie' },
      request: { signal: AbortSignal.timeout(10_000) },
    });
    return { data: response.data };
  } catch (error) {
    // Octokit gives a network failure or timeout status 500 too, so only a
    // `response` means that GitHub answered.
    const status = z
      .object({ response: z.object({ status: z.number() }) })
      .safeParse(error).data?.response.status;
    const reason = status
      ? `GitHub returned ${status}.`
      : "Couldn't reach GitHub.";
    logger.warn('[github] request failed', { path, reason });
    return { error: reason };
  }
}

export async function githubUser(
  token: string
): Promise<{ login: string } | { error: string }> {
  const body = await githubApi({ path: '/user', token });
  if ('error' in body) {
    return body;
  }
  const login = z.object({ login: z.string().min(1) }).safeParse(body.data)
    .data?.login;
  return login
    ? { login }
    : { error: "GitHub didn't return an account for that token." };
}

export async function countInstallations(
  token: string
): Promise<number | undefined> {
  const body = await githubApi({ path: '/user/installations', token });
  if ('error' in body) {
    return;
  }
  return z.object({ total_count: z.number() }).safeParse(body.data).data
    ?.total_count;
}

// A user token from a GitHub App writes only where the App is installed, while
// `permissions.push` on the repo reflects the user alone. An installation
// covers only its own account's repositories, so only that one is checked.
async function installationCovers({
  repository,
  token,
}: {
  repository: string;
  token: string;
}): Promise<boolean> {
  const [owner = '', name = ''] = repository.toLowerCase().split('/');
  const installations = await githubApi({
    path: '/user/installations?per_page=100',
    token,
  });
  if ('error' in installations) {
    return false;
  }
  const installation = z
    .object({
      installations: z.array(
        z.object({
          id: z.number(),
          account: z.object({ login: z.string() }).nullable(),
          repository_selection: z.enum(['all', 'selected']),
        })
      ),
    })
    .safeParse(installations.data)
    .data?.installations.find(
      (entry) => entry.account?.login.toLowerCase() === owner
    );
  if (!installation) {
    return false;
  }
  if (installation.repository_selection === 'all') {
    return true;
  }
  for (let page = 1; ; page++) {
    // biome-ignore lint/performance/noAwaitInLoops: pages are sequential
    const body = await githubApi({
      path: `/user/installations/${installation.id}/repositories?per_page=100&page=${page}`,
      token,
    });
    const repositories =
      'error' in body
        ? undefined
        : z
            .object({ repositories: z.array(z.object({ name: z.string() })) })
            .safeParse(body.data).data?.repositories;
    if (!repositories?.length) {
      return false;
    }
    if (repositories.some((entry) => entry.name.toLowerCase() === name)) {
      return true;
    }
    if (repositories.length < 100) {
      return false;
    }
  }
}

export async function repoAccess({
  repository,
  token,
}: {
  repository: string;
  token: string;
}): Promise<{ private: boolean; push: RepoPush } | { error: string }> {
  const body = await githubApi({ path: `/repos/${repository}`, token });
  if ('error' in body) {
    return body;
  }
  const parsed = z
    .object({
      private: z.boolean().optional(),
      permissions: z.object({ push: z.boolean() }).optional(),
    })
    .safeParse(body.data).data;
  let push: RepoPush = 'denied';
  if (parsed?.permissions?.push === true) {
    push = (await installationCovers({ repository, token }))
      ? 'allowed'
      : 'not-installed';
  }
  return { private: parsed?.private !== false, push };
}
