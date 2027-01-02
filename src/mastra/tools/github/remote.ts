import { randomUUID } from 'node:crypto';
import { sandbox as config } from '../../config';
import { githubAccessToken } from '../../lib/github';
import { formatBytes } from '../../lib/media';
import { sh } from '../../lib/utils';
import type { SandboxVm, ThreadSandbox } from '../../types';
import { withCourier } from '../../workspace/daytona/courier';
import { E2BThreadSandbox } from '../../workspace/sandbox';
import { clonePath, git, serialize, withCredential } from './git';

interface Machine {
  vm: SandboxVm;
}

interface PushRemote {
  // Brings the branch as GitHub has it into the checkout, at origin/<branch>.
  fetchBranch: () => Promise<unknown>;
  // What `git ls-remote --symref <repository> HEAD` prints.
  head: () => Promise<string>;
  push: () => Promise<unknown>;
  // Completes the history a shallow checkout left out, so a push can include it.
  unshallow: () => Promise<unknown>;
}

const commitPattern = /^[0-9a-f]{40}$/;

export const githubUrl = (repository: string): string =>
  `https://github.com/${repository}.git`;

async function requireToken(userId: string): Promise<string> {
  const token = await githubAccessToken(userId);
  if (!token) {
    throw new Error('GitHub is not connected. Ask them to sign in again.');
  }
  return token;
}

async function transfer({
  from,
  path,
  to,
}: {
  from: Machine;
  path: string;
  to: Machine;
}): Promise<void> {
  const { size } = await from.vm.files.getInfo(path);
  if (size > config.daytona.maxTransferBytes) {
    throw new Error(
      `The git data is ${formatBytes(size)}, over the ${formatBytes(config.daytona.maxTransferBytes)} limit.`
    );
  }
  await to.vm.files.write(
    path,
    await from.vm.files.read(path, { format: 'stream' })
  );
  const arrived = await to.vm.files.getInfo(path);
  if (arrived.size !== size) {
    throw new Error(
      `The git data was cut short: ${arrived.size} of ${size} bytes arrived. Try again.`
    );
  }
}

// Gives the work a copy of the repository on the sandbox's own disk, holding
// the recent history of the default branch and of `branch` where it exists.
async function withMirror<T>({
  branch,
  courier,
  repository,
  sandbox,
  work,
}: {
  branch?: string;
  courier: Machine;
  repository: string;
  sandbox: Machine;
  work: (remote: string) => Promise<T>;
}): Promise<T> {
  const url = sh(githubUrl(repository));
  const dir = `/tmp/mirror-${randomUUID()}`;
  await git({
    command: `set -e
git init --quiet --bare ${dir}/repo.git
cd ${dir}/repo.git
default=$(git ls-remote --symref ${url} HEAD | awk '/^ref:/ { sub("refs/heads/", "", $2); print $2 }')
[ -n "$default" ]
git symbolic-ref HEAD "refs/heads/$default"
git fetch --quiet --depth 50 ${url} "+refs/heads/$default:refs/heads/$default"
${
  branch
    ? `b=${sh(branch)}
s=0
git ls-remote --exit-code ${url} "refs/heads/$b" >/dev/null || s=$?
if [ $s -eq 0 ]; then git fetch --quiet --depth 50 ${url} "+refs/heads/$b:refs/heads/$b"
elif [ $s -ne 2 ]; then exit $s; fi`
    : ''
}
tar cf ${dir}/repo.tar -C ${dir} repo.git`,
    sandbox: courier,
  });
  await transfer({ from: courier, path: `${dir}/repo.tar`, to: sandbox });
  try {
    await git({ command: `tar xf ${dir}/repo.tar -C ${dir}`, sandbox });
    return await work(`file://${dir}/repo.git`);
  } finally {
    await sandbox.vm.files.remove(dir);
  }
}

// Carries the branch to the courier as a bundle: plain commits and files. The
// checkout's own folder never goes, since its settings can run programs.
async function carryBranch({
  branch,
  checkout,
  courier,
  path,
  sandbox,
}: {
  branch: string;
  checkout: string;
  courier: Machine;
  path: string;
  sandbox: Machine;
}): Promise<{ repo: string }> {
  const dir = `/tmp/push-${randomUUID()}`;
  const bundle = `${dir}/branch.bundle`;
  const repo = `${dir}/repo.git`;
  const ref = sh(`refs/heads/${branch}`);
  // Commits that came from GitHub are named, not sent. Without this, a shallow
  // checkout makes a bundle whose history starts nowhere.
  const known = await git({
    command: `mkdir -p ${dir}
known=$( { git for-each-ref --format='%(objectname)' refs/remotes/origin; cat "$(git rev-parse --git-path shallow)" 2>/dev/null; } | sort -u)
if [ "$(git rev-list --count ${ref} --not $known)" = 0 ]; then git rev-parse ${ref}
else git bundle create --quiet ${bundle} ${ref} --not $known && sed -n '/^$/q; s/^-\\([0-9a-f]*\\).*/\\1/p' ${bundle}; fi`,
    cwd: path,
    sandbox,
  });
  const commits = known.split('\n').filter(Boolean);
  if (!commits.every((commit) => commitPattern.test(commit))) {
    throw new Error('The checkout named a commit that is not one.');
  }
  const sent = await sandbox.vm.files.getInfo(bundle).then(
    () => true,
    () => false
  );
  await git({
    command: `git init --quiet --bare ${repo}${
      commits.length > 0
        ? ` && git -C ${repo} fetch --quiet --depth 1 ${sh(githubUrl(checkout))} ${commits.map((commit) => `${commit}:refs/known/${commit}`).join(' ')}`
        : ''
    }`,
    sandbox: courier,
  });
  if (sent) {
    await transfer({ from: sandbox, path: bundle, to: courier });
    await sandbox.vm.files.remove(dir);
  }
  await git({
    command: sent
      ? `git -c fetch.fsckObjects=true fetch --quiet ${bundle} ${sh(`refs/heads/${branch}:refs/heads/${branch}`)}`
      : `git update-ref ${ref} ${commits[0]}`,
    cwd: repo,
    sandbox: courier,
  });
  return { repo };
}

function courierRemote({
  branch,
  checkout,
  courier,
  path,
  repository,
  sandbox,
}: {
  branch: string;
  checkout: string;
  courier: Machine;
  path: string;
  repository: string;
  sandbox: Machine;
}): PushRemote {
  const url = sh(githubUrl(repository));
  const refspec = sh(`refs/heads/${branch}:refs/heads/${branch}`);
  let carried: Promise<{ repo: string }> | undefined;
  const carry = () => {
    carried ??= carryBranch({ branch, checkout, courier, path, sandbox });
    return carried;
  };
  return {
    fetchBranch: () =>
      withMirror({
        branch,
        courier,
        repository,
        sandbox,
        work: (remote) =>
          git({
            command: `git fetch --update-shallow ${sh(remote)} ${sh(`+refs/heads/${branch}:refs/remotes/origin/${branch}`)}`,
            cwd: path,
            sandbox,
          }),
      }),
    head: () =>
      git({ command: `git ls-remote --symref ${url} HEAD`, sandbox: courier }),
    push: async () =>
      git({
        command: `git push ${url} ${refspec}`,
        cwd: (await carry()).repo,
        sandbox: courier,
      }),
    unshallow: async () =>
      git({
        command: `git fetch --quiet --unshallow ${sh(githubUrl(checkout))} '+refs/heads/*:refs/known/heads/*'`,
        cwd: (await carry()).repo,
        sandbox: courier,
      }),
  };
}

function firewallRemote({
  branch,
  path,
  repository,
  sandbox,
}: {
  branch: string;
  path: string;
  repository: string;
  sandbox: Machine;
}): PushRemote {
  const url = sh(githubUrl(repository));
  return {
    fetchBranch: () =>
      git({
        command: `git fetch ${url} ${sh(`+refs/heads/${branch}:refs/remotes/origin/${branch}`)}`,
        cwd: path,
        sandbox,
      }),
    head: () => git({ command: `git ls-remote --symref ${url} HEAD`, sandbox }),
    push: () =>
      git({
        command: `git push ${url} ${sh(`refs/heads/${branch}:refs/heads/${branch}`)}`,
        cwd: path,
        sandbox,
      }),
    unshallow: () =>
      git({ command: 'git fetch --unshallow', cwd: path, sandbox }),
  };
}

export async function withPushRemote<T>({
  branch,
  checkout,
  operation,
  repository,
  sandbox,
  userId,
}: {
  branch: string;
  checkout: string;
  operation: (remote: PushRemote) => Promise<T>;
  repository: string;
  sandbox: ThreadSandbox;
  userId: string;
}): Promise<T> {
  const target = { branch, path: clonePath(checkout), repository };
  if (sandbox instanceof E2BThreadSandbox) {
    return await withCredential({
      operation: () => operation(firewallRemote({ ...target, sandbox })),
      sandbox,
      userId,
    });
  }
  const token = await requireToken(userId);
  return await serialize({
    key: sandbox.id,
    work: () =>
      withCourier({
        token,
        work: (courier) =>
          operation(courierRemote({ ...target, checkout, courier, sandbox })),
      }),
  });
}

export async function withCloneRemote<T>({
  branch,
  operation,
  repository,
  sandbox,
  userId,
}: {
  branch?: string;
  operation: (remote: string) => Promise<T>;
  repository: string;
  sandbox: ThreadSandbox;
  userId: string;
}): Promise<T> {
  if (sandbox instanceof E2BThreadSandbox) {
    return await withCredential({
      operation: () => operation(githubUrl(repository)),
      sandbox,
      userId,
    });
  }
  const token = await requireToken(userId);
  return await serialize({
    key: sandbox.id,
    work: () =>
      withCourier({
        token,
        work: (courier) =>
          withMirror({
            branch,
            courier,
            repository,
            sandbox,
            work: async (remote) => {
              const result = await operation(remote);
              await git({
                command: `git remote set-url origin ${sh(githubUrl(repository))}`,
                cwd: clonePath(repository),
                sandbox,
              });
              return result;
            },
          }),
      }),
  });
}
