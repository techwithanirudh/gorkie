import { Modal, TextInput } from 'chat';
import {
  listMCPServers,
  removeMCPServer,
  setMCPServerError,
  setMCPServerPermission,
  upsertMCPServer,
} from '../../../db/queries/mcps';
import { logger } from '../../../lib/logger';
import { findMCPUrlError } from '../../../mcp/security';
import { findMCPConnectionError } from '../../../mcp/user-servers';
import { mcpServerSchema, toolPermissionSchema } from '../../../types';
import { chat } from '../../instance';
import { ignoringBannedUsers } from '../../moderation/gate';
import { publishHome } from '../view';
import { ids, MAX_SERVERS } from './ids';
import { configureModal } from './views';

async function addServer({
  userId,
  values,
}: {
  userId: string;
  values: Record<string, string | undefined>;
}): Promise<{ action: 'errors'; errors: Record<string, string> } | undefined> {
  const parsed = mcpServerSchema.safeParse({
    name: values.name?.trim(),
    url: values.url?.trim(),
    token: values.token?.trim() || undefined,
  });
  if (!parsed.success) {
    const errors: Record<string, string> = {};
    for (const issue of parsed.error.issues) {
      const [field] = issue.path;
      if (typeof field === 'string' && !errors[field]) {
        errors[field] = issue.message;
      }
    }
    return { action: 'errors', errors };
  }

  const isGitHub = new URL(parsed.data.url).host === 'api.githubcopilot.com';
  if (isGitHub || parsed.data.name.toLowerCase() === 'github') {
    const message =
      'GitHub has its own section above. Use Sign in with GitHub instead.';
    return {
      action: 'errors',
      errors: isGitHub ? { url: message } : { name: message },
    };
  }
  const urlError = await findMCPUrlError(parsed.data.url);
  if (urlError) {
    return { action: 'errors', errors: { url: urlError } };
  }
  const result = await upsertMCPServer({
    userId,
    server: parsed.data,
    maxServers: MAX_SERVERS,
  });
  if (result === 'limit-reached') {
    return {
      action: 'errors',
      errors: { name: `You can connect at most ${MAX_SERVERS} servers.` },
    };
  }
  await publishHome(userId);

  // Probe after storing: the connection check can outlast Slack's modal-submit
  // ack window. A failed probe lands as the row's lastError on the next publish.
  const server = parsed.data;
  findMCPConnectionError({ userId, server })
    .then(async (connectionError) => {
      await setMCPServerError({
        userId,
        name: server.name,
        error: connectionError ?? null,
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
}

export function registerMCPServers(): void {
  const bot = chat();

  bot.onAction(
    ids.add,
    ignoringBannedUsers(async (event) => {
      const servers = await listMCPServers(event.user.userId);
      if (servers.length >= MAX_SERVERS) {
        return;
      }
      await event.openModal(
        Modal({
          callbackId: ids.modal,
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
    ids.remove,
    ignoringBannedUsers(async (event) => {
      const name = event.value;
      if (!name) {
        return;
      }
      await removeMCPServer({ name, userId: event.user.userId });
      await publishHome(event.user.userId);
    })
  );

  bot.onAction(
    ids.configure,
    ignoringBannedUsers(async (event) => {
      const name = event.value;
      if (!name) {
        return;
      }
      const server = (await listMCPServers(event.user.userId)).find(
        (entry) => entry.name === name
      );
      if (server) {
        await event.openModal(
          configureModal({ server, userId: event.user.userId })
        );
      }
    })
  );

  bot.onModalSubmit(
    ids.configureModal,
    ignoringBannedUsers(async (event) => {
      const permission = toolPermissionSchema.safeParse(
        event.values.permission
      );
      if (event.privateMetadata && permission.success) {
        await setMCPServerPermission({
          name: event.privateMetadata,
          permission: permission.data,
          userId: event.user.userId,
        });
      }
      await publishHome(event.user.userId);
    })
  );

  bot.onModalSubmit(
    ids.modal,
    ignoringBannedUsers((event) =>
      addServer({
        userId: event.user.userId,
        values: event.values,
      })
    )
  );
}
