import { logger } from '../../lib/logger';
import { chat } from '../instance';
import { registerConnect, registerSettings } from './github';
import { registerCustomInstructions } from './instructions/actions';
import { registerMCPServers } from './mcp/actions';
import { registerScheduledTasks } from './scheduled-tasks/actions';
import { publishHome } from './view';

export function registerAppHome(): void {
  chat().onAppHomeOpened((event) =>
    publishHome(event.userId).catch((error: unknown) =>
      logger.error('[app-home] publishHome failed', { error })
    )
  );
  registerCustomInstructions();
  registerConnect();
  registerSettings();
  registerMCPServers();
  registerScheduledTasks();
}
