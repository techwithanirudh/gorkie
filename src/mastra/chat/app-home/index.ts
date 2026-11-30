import { chat } from '../instance';
import { registerConnect, registerSettings } from './github';
import { registerCustomInstructions } from './instructions';
import { registerMCPServers } from './mcp';
import { registerScheduledTasks } from './scheduled-tasks';
import { refreshHome } from './view';

export function registerAppHome(): void {
  // Under agentView the adapter also delivers the Messages tab opening.
  chat().onAppHomeOpened((event) => {
    if (event.tab !== 'messages') {
      refreshHome(event.userId);
    }
  });
  registerCustomInstructions();
  registerConnect();
  registerSettings();
  registerMCPServers();
  registerScheduledTasks();
}
