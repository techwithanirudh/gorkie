import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ImageBuilder } from '@daytona/sdk/v2';
import { agentmail, sandbox as config } from '../../config';
import { daytona } from './client';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');

// The same base system, Python and tools as the E2B template. cloakbrowser
// 0.6.5 imports a playwright module that playwright 1.66 removed, so both are
// pinned to the pair the live template was built with.
const builder = ImageBuilder.fromRegistry('python:3.11-bookworm')
  .runCommands(
    'useradd --create-home --shell /bin/bash user',
    'apt-get update && apt-get install -y --no-install-recommends build-essential curl ca-certificates git fd-find ripgrep imagemagick ffmpeg expect zip unzip jq sudo procps && rm -rf /var/lib/apt/lists/*',
    "echo 'user ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/user && chmod 0440 /etc/sudoers.d/user",
    'mkdir -p /etc/git/disabled-hooks && git config --system core.hooksPath /etc/git/disabled-hooks',
    'ln -sf "$(command -v fdfind)" /usr/local/bin/fd',
    'curl -fsSL https://deb.nodesource.com/setup_24.x | bash - && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /usr/share/keyrings/githubcli-archive-keyring.gpg && chmod go+r /usr/share/keyrings/githubcli-archive-keyring.gpg && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list && apt-get update && apt-get install -y nodejs gh && rm -rf /var/lib/apt/lists/*',
    'npm config --global set prefix /usr/local',
    'python3 -m pip install --no-cache-dir --upgrade pip && python3 -m pip install --no-cache-dir pillow matplotlib numpy pandas requests gTTS SpeechRecognition pydub playwright==1.62.0 cloakbrowser==0.5.7'
  )
  .env('HOME', config.workdir)
  .runCommands(
    'npm install -g agent-browser wrangler && npm cache clean --force',
    'yes | agent-browser install --with-deps && rm -rf /var/lib/apt/lists/*',
    'mv /usr/local/bin/agent-browser /usr/local/bin/agent-browser-real',
    'python3 -c "from cloakbrowser.download import ensure_binary; ensure_binary()"'
  )
  .addLocalFile(
    resolve(root, 'workspace/stealth-browser.sh'),
    '/usr/local/bin/agent-browser'
  )
  .runCommands(
    'chmod 0755 /usr/local/bin/agent-browser',
    `git config --global user.name gorkie-agent && git config --global user.email ${agentmail.inbox}`,
    `chown -R user:user ${config.workdir}`
  )
  .user('user')
  .workdir(config.workdir);

async function main(): Promise<void> {
  console.log(`[sandbox] building daytona image: ${config.daytona.image}`);
  const client = daytona();
  // Submitting returns at once; the build runs on Daytona's side.
  const { id } = await client.images.build(builder, {
    name: config.daytona.image,
  });
  await client.images.followBuildLogs(id, {
    onLogs: (chunk) => {
      process.stdout.write(chunk);
    },
  });
  const image = await client.images.get(id);
  await client.close();
  if (image.status !== 'ready') {
    throw new Error(
      `The image build ended as ${image.status}. ${image.error ?? ''}`
    );
  }
  console.log(`[sandbox] built daytona image: ${id}`);
}

main().catch((error: unknown) => {
  console.error('[sandbox] failed to build daytona image', error);
  process.exit(1);
});
