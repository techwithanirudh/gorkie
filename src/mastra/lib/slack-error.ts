import { slackErrorSchema } from '../types';

export function slackError(error: unknown): string | undefined {
  return slackErrorSchema.safeParse(error).data?.data?.error;
}
