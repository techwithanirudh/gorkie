import { grantAllows } from '../../chat/state';
import { asksBefore, type ToolKind, type ToolPermission } from '../../types';

export const unlabelledServers = new Set<string>();

export const coverageKey = ({
  serverName,
  userId,
}: {
  serverName: string;
  userId: string;
}): string => `${userId}:${serverName}`;

export function approvalFor({
  permission,
  serverName,
}: {
  permission: ToolPermission;
  serverName: string;
}) {
  return async ({
    annotations,
    requestContext,
    toolName,
  }: {
    annotations?: { destructiveHint?: boolean; readOnlyHint?: boolean };
    requestContext?: Record<string, unknown>;
    toolName: string;
  }): Promise<boolean> => {
    let kind: ToolKind = 'write';
    if (
      annotations?.destructiveHint === true ||
      toolName.startsWith('delete_') ||
      toolName.startsWith('remove_')
    ) {
      kind = 'delete';
    } else if (annotations?.readOnlyHint === true) {
      kind = 'read';
    }
    if (!asksBefore({ kind, level: permission })) {
      return false;
    }
    // A '*' grant stops short of deletes and of servers set to ask before
    // everything; the person has to name those tools one by one.
    return !(await grantAllows({
      everything: kind !== 'delete' && permission !== 'all',
      requestContext,
      toolName: `${serverName}_${toolName}`,
    }));
  };
}
