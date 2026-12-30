import { z } from 'zod';
import type { ApprovalLevel } from './approval';

const TOOL_PERMISSIONS = [
  'all',
  'write',
  'delete',
] as const satisfies readonly ApprovalLevel[];

export type ToolPermission = (typeof TOOL_PERMISSIONS)[number];

export const toolPermissionSchema = z.enum(TOOL_PERMISSIONS).catch('write');

export const mcpServerSchema = z.object({
  name: z
    .string()
    .min(1)
    .max(60)
    .regex(
      /^[a-zA-Z0-9_-]+$/,
      'Letters, numbers, dashes, and underscores only.'
    ),
  url: z.url(),
  token: z
    .string()
    .min(1)
    .max(2000)
    // Sent as a header, which only carries Latin-1 and no line breaks.
    .regex(
      /^[\x20-\x7e\xa0-\xff]+$/,
      'This token has a character that cannot be sent. Paste it again.'
    )
    .optional(),
  permission: toolPermissionSchema.default('write'),
});

export type MCPServerConfig = z.infer<typeof mcpServerSchema>;

export type StoredMCPServer = MCPServerConfig & {
  lastError?: string;
  // The stored token did not decrypt, so the server cannot be connected.
  tokenUnreadable: boolean;
};

export const errorBodySchema = z.object({
  error: z
    .union([
      z.string(),
      z.object({ message: z.string(), code: z.number().optional() }),
    ])
    .optional(),
  error_description: z.string().optional(),
  message: z.union([z.string(), z.array(z.string())]).optional(),
  messages: z.array(z.string()).optional(),
});

export const annotatedTool = z.object({
  mcp: z
    .object({
      annotations: z
        .object({ readOnlyHint: z.boolean().optional() })
        .optional(),
    })
    .optional(),
  mcpMetadata: z.object({ serverName: z.string() }).optional(),
});
