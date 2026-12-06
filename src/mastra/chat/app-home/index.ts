import { CardText, Modal, RadioSelect, TextInput } from 'chat';
import {
  listMCPServers,
  removeMCPServer,
  updateMCPServer,
  upsertMCPServer,
} from '../../db/queries/mcps';
import { getInstructions, setInstructions } from '../../db/queries/settings';
import { chatChannelId } from '../../lib/ids';
import { logger } from '../../lib/logger';
import { findMCPUrlError } from '../../mcp/security';
import {
  coverageKey,
  findMCPConnectionError,
  unlabelledServers,
} from '../../mcp/user-servers';
import { ownedSchedule } from '../../tools/scheduled-tasks/queries';
import {
  type MCPServerConfig,
  mcpServerSchema,
  toolPermissionSchema,
} from '../../types/mcp';
import { chat, getMastra } from '../instance';
import { guarded } from '../moderation/gate';
import { registerGitHub } from './github';
import { ids, PRESETS, publishHome, refreshHome } from './view';

const MAX_SERVERS = 10;

async function addServer({
  userId,
  values,
}: {
  userId: string;
  values: Record<string, string | undefined>;
}): Promise<{ action: 'errors'; errors: Record<string, string> } | undefined> {
  const { name, token, url } = values;
  const parsed = mcpServerSchema.safeParse({
    name: name?.trim(),
    url: url?.trim(),
    token: token?.trim() || undefined,
  });
  if (!parsed.success) {
    const errors: Record<string, string> = {};
    for (const { message, path } of parsed.error.issues) {
      const [field] = path;
      if (typeof field === 'string') {
        errors[field] ??= message;
      }
    }
    return { action: 'errors', errors };
  }
  const server = parsed.data;

  const isGitHub = new URL(server.url).host === 'api.githubcopilot.com';
  if (isGitHub || server.name.toLowerCase() === 'github') {
    const message =
      'GitHub has its own section above. Use its Connect button instead.';
    return {
      action: 'errors',
      errors: isGitHub ? { url: message } : { name: message },
    };
  }
  const urlError = await findMCPUrlError(server.url);
  if (urlError) {
    return { action: 'errors', errors: { url: urlError } };
  }
  const stored = await upsertMCPServer({
    userId,
    server,
    maxServers: MAX_SERVERS,
  });
  if (stored === 'limit-reached') {
    return {
      action: 'errors',
      errors: { name: `You can connect at most ${MAX_SERVERS} servers.` },
    };
  }
  // Probe after storing: the connection check can outlast Slack's modal-submit
  // ack window. A failed probe lands as the row's lastError on the next publish.
  findMCPConnectionError({ userId, server })
    .then(async (connectionError) => {
      await updateMCPServer({
        userId,
        name: server.name,
        set: { lastError: connectionError ?? null },
      });
      await publishHome(userId);
    })
    .catch((error: unknown) => {
      logger.debug('[mcp] background connection probe failed', {
        error,
        name: server.name,
        userId,
      });
    });
  refreshHome(userId);
}

function configureModal({
  server,
  userId,
}: {
  server: MCPServerConfig;
  userId: string;
}) {
  return Modal({
    callbackId: ids.mcp.configureModal,
    title: `Configure ${server.name}`.slice(0, 24),
    submitLabel: 'Save',
    privateMetadata: server.name,
    children: [
      RadioSelect({
        id: 'permission',
        label: 'When should Gorkie stop and ask?',
        initialOption: server.permission,
        options: (['all', 'write', 'delete'] as const).map((value) => ({
          label: PRESETS[value].label,
          description: PRESETS[value].description,
          value,
        })),
      }),
      ...(unlabelledServers.has(
        coverageKey({ serverName: server.name, userId })
      )
        ? [
            CardText(
              ':warning: This server does not say which of its tools only read, so Gorkie treats them all as writes. Asking before writing will stop on every call here, and asking only before deleting will let real writes through.'
            ),
          ]
        : []),
    ],
  });
}

function registerMCPServers(): void {
  const bot = chat();

  bot.onAction(
    ids.mcp.add,
    guarded(async (event) => {
      await event.openModal(
        Modal({
          callbackId: ids.mcp.modal,
          title: 'Add MCP Server',
          submitLabel: 'Add',
          children: [
            TextInput({
              id: 'name',
              label: 'Name',
              placeholder: 'notion',
              maxLength: 60,
            }),
            TextInput({
              id: 'url',
              label: 'Server URL',
              placeholder: 'https://mcp.example.com/mcp',
              maxLength: 500,
            }),
            TextInput({
              id: 'token',
              label: 'Access token',
              optional: true,
              maxLength: 2000,
            }),
          ],
        })
      );
    })
  );

  bot.onAction(
    ids.mcp.remove,
    guarded(async (event) => {
      if (!event.value) {
        return;
      }
      await removeMCPServer({ name: event.value, userId: event.user.userId });
      await publishHome(event.user.userId);
    })
  );

  bot.onAction(
    ids.mcp.configure,
    guarded(async (event) => {
      const { userId } = event.user;
      const name = event.value;
      const server =
        name &&
        (await listMCPServers(userId)).find((entry) => entry.name === name);
      if (!server) {
        return;
      }
      await event.openModal(configureModal({ server, userId }));
    })
  );

  bot.onModalSubmit(
    ids.mcp.configureModal,
    guarded(async (event) => {
      const permission = toolPermissionSchema.safeParse(
        event.values['permission']
      );
      if (event.privateMetadata && permission.success) {
        await updateMCPServer({
          name: event.privateMetadata,
          set: { permission: permission.data },
          userId: event.user.userId,
        });
      }
      refreshHome(event.user.userId);
    })
  );

  bot.onModalSubmit(
    ids.mcp.modal,
    guarded((event) =>
      addServer({ userId: event.user.userId, values: event.values })
    )
  );
}

function registerInstructions(): void {
  const bot = chat();

  bot.onAction(
    ids.instructions.edit,
    guarded(async (event) => {
      await event.openModal(
        Modal({
          callbackId: ids.instructions.modal,
          title: 'Custom Instructions',
          submitLabel: 'Save',
          children: [
            TextInput({
              id: 'instructions',
              label: 'How should Gorkie act for you?',
              placeholder:
                'e.g. keep replies short, always show code diffs, address me as vro',
              multiline: true,
              initialValue: await getInstructions(event.user.userId),
              maxLength: 2000,
            }),
          ],
        })
      );
    })
  );

  bot.onAction(
    ids.instructions.clear,
    guarded(async (event) => {
      await setInstructions({
        userId: event.user.userId,
        instructions: undefined,
      });
      await publishHome(event.user.userId);
    })
  );

  bot.onModalSubmit(
    ids.instructions.modal,
    guarded(async (event) => {
      await setInstructions({
        userId: event.user.userId,
        instructions: event.values['instructions']?.trim() || undefined,
      });
      refreshHome(event.user.userId);
    })
  );
}

export function registerAppHome(): void {
  const bot = chat();
  // Under agentView the adapter also delivers the Messages tab opening.
  bot.onAppHomeOpened((event) => {
    if (event.tab !== 'messages') {
      refreshHome(event.userId);
    }
  });
  registerInstructions();
  registerGitHub();
  registerMCPServers();

  bot.onAction(
    ids.cancelTask,
    guarded(async (event) => {
      if (!event.value) {
        return;
      }
      const mastra = getMastra();
      const schedule = await ownedSchedule({
        schedules: mastra.schedules,
        id: event.value,
        resourceId: chatChannelId(event.user.userId),
      });
      if (!schedule) {
        return;
      }
      await mastra.schedules.delete(event.value);
      await publishHome(event.user.userId);
    })
  );
}
