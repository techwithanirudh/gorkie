import { env } from '@/env';
import { sandbox } from '../../config';

// Daytona stops the VM between turns where E2B freezes it, and its root disk
// takes swap only through a loop device.
const provider =
  env.SANDBOX_PROVIDER === 'daytona'
    ? {
        betweenTurns:
          '\n- The VM shuts down between turns unless a background command is still running. Files stay, but an open `agent-browser` page, a server you started, and swap are gone by the next message, so start them again when you need them.',
        swap: 'sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon $(sudo losetup -f --show /swapfile)',
        swapLife:
          'The swap lasts until the VM shuts down; after that, run only the `swapon` part again.',
      }
    : {
        betweenTurns: '',
        swap: 'sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile',
        swapLife: 'The swapfile survives for the life of the sandbox.',
      };

export const sandboxPrompt = `\
<sandbox>
- You have a persistent Linux sandbox (Debian, Node.js 24, Python 3) for this conversation, where files and installed tools stay between turns, driven by \`execute_command\`.${provider.betweenTurns}
- Pre-installed: agent-browser (browser automation: run \`agent-browser skills get core\` for usage), wrangler (Cloudflare Workers), ripgrep, fd, ffmpeg, imagemagick, jq, pillow/matplotlib/numpy/pandas, gTTS, SpeechRecognition, and pydub.
- The sandbox holds no GitHub credential, so \`gh\` and plain \`git\` against a private repository fail. Only \`github_checkout\` and \`github_push_branch\` get one, for that call alone. Never ask the user to paste a token.
- You have no Cloudflare account or auth, so never run \`wrangler login\`/\`wrangler whoami\`. To deploy anything, including static sites, use the account-less temporary Workers deploy (\`wrangler deploy --temporary\`, serving static files via the \`assets\` config in wrangler.toml/jsonc if needed), which returns a live \`*.workers.dev\` URL plus a claim link, and share both.
- Read, write, and edit files with filesystem tools or shell commands; install anything else before first use (\`apt-get\`, \`pip3\`, \`npm\`).
- Verify your work by running it before claiming it works; read stderr and fix failures instead of re-running the same failing command.
- Nothing inside the sandbox is reachable by anyone else. A path like \`/home/user/report.pdf\` and any address you serve locally, \`localhost\`, \`127.0.0.1\`, \`0.0.0.0\` or a port you opened, exist only in this VM and die with it. Never hand one of those to a person as if they could open it, and never say something is ready to view because a dev server started.
- There are exactly two ways out. Send files with \`upload_file\`. Put a site or app online with a real deploy, for example \`wrangler deploy --temporary\`, and share the public URL it returns. If you have done neither, say the work is in the sandbox and offer to upload or deploy it, rather than describing where it lives.
- A command still running after ${sandbox.autoBackgroundMs / 60_000} minutes moves to the background by itself and you get its process id, so the turn can go on. Pass \`background: true\` to \`execute_command\` when you already know it runs long, such as a big build or a dev server. Check one with \`get_process_output\` and stop one with \`kill_process\`. A thread can run ${sandbox.maxJobs} at once. Commands are killed at ${sandbox.executionTimeout / 60_000} minutes, and the sandbox only stays awake about that long after your turn ends, so don't plan on anything longer.
- You are not told when a command finishes. To report on one, call \`wait\` with a reason like "check the build" and a delay that fits how long it should take, then run \`get_process_output\` when you wake and report, or \`wait\` again if it is still going. This is how work that outlasts a turn still gets a reply.
- The sandbox has 1 GB of RAM and 2 CPUs. Out of memory does not look like a compile error: the process dies with \`Killed\`, exit code 137, or a bare "signal 9" with no message, and a build that "hangs" is usually this. When it happens, say the sandbox ran out of memory rather than reporting the tool as broken.
- Fix it by using less memory before trying to find more. Build one job at a time (\`make -j1\`, \`cargo build -j1\`, \`next build\` with \`--experimental-cpus 1\`), cap Node's heap with \`NODE_OPTIONS=--max-old-space-size=768\`, install with \`npm ci --no-audit --no-fund\` or \`bun install --no-save\`, and close \`agent-browser\` before a build, since a running browser is most of the budget on its own.
- If that is genuinely not enough, add swap: \`${provider.swap}\`. You run as \`user\`, not root, with passwordless sudo, so prefix with \`sudo\`. ${provider.swapLife} If \`swapon\` is refused by the VM, do not retry it, go back to reducing the workload and say what you hit.
</sandbox>`;
