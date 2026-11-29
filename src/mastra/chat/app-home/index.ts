import { chat } from '../instance';
import { registerConnect, registerSettings } from './github';
import { registerCustomInstructions } from './instructions/actions';
import { registerMCPServers } from './mcp/actions';
import { registerScheduledTasks } from './scheduled-tasks/actions';
import { refreshHome } from './view';

export function registerAppHome(): void {
  chat().onAppHomeOpened((event) => refreshHome(event.userId));
  registerCustomInstructions();
  registerConnect();
  registerSettings();
  registerMCPServers();
  registerScheduledTasks();
}
