import { chat } from '../instance';
import { registerConnect, registerSettings } from './github';
import { registerCustomInstructions } from './instructions';
import { registerMCPServers } from './mcp';
import { registerScheduledTasks } from './scheduled-tasks';
import { refreshHome } from './view';

export function registerAppHome(): void {
  chat().onAppHomeOpened((event) => refreshHome(event.userId));
  registerCustomInstructions();
  registerConnect();
  registerSettings();
  registerMCPServers();
  registerScheduledTasks();
}
