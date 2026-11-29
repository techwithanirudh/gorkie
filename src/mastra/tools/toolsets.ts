import { agentmailTools } from './agentmail';
import { canvasTools } from './canvas';
import { workspaceCodeMode } from './code-mode/slack';
import { submitFeedbackTool } from './feedback';
import { fetchUrlTool } from './fetch-url';
import { generateImageTool } from './generate-image';
import { killSandboxTool } from './kill-sandbox';
import { scheduledTaskTools } from './scheduled-tasks';
import { searchEmojisTool } from './search-emojis';
import { searchWebTool } from './search-web';
import { skipTool } from './skip';
import { slackTools } from './slack';
import { statusUpdateTool } from './status-update';
import { uploadEmojiTool } from './upload-emoji';
import { viewImageTool } from './view-image';
import { waitTool } from './wait';

export async function orchestratorTools() {
  return {
    slack: (await workspaceCodeMode()).tool,
    react: slackTools.react,
    search_emojis: searchEmojisTool,
    search_slack: slackTools.search_slack,
    read_conversation_history: slackTools.read_conversation_history,
    get_user: slackTools.get_user,
    get_permalink: slackTools.get_permalink,
    join_thread: slackTools.join_thread,
    leave_thread: slackTools.leave_thread,
    summarize_thread: slackTools.summarize_thread,
    ...agentmailTools,
    search_web: searchWebTool,
    fetch_url: fetchUrlTool,
    get_slack_file: slackTools.get_slack_file,
    view_image: viewImageTool,
    upload_file: slackTools.upload_file,
    post_message: slackTools.post_message,
    status_update: statusUpdateTool,
    skip: skipTool,
    wait: waitTool,
    kill_sandbox: killSandboxTool,
  };
}

export const deferredTools = {
  ...scheduledTaskTools,
  call_slack_api: slackTools.call_slack_api,
  get_channel_info: slackTools.get_channel_info,
  list_threads: slackTools.list_threads,
  generate_image: generateImageTool,
  upload_emoji: uploadEmojiTool,
  submit_feedback: submitFeedbackTool,
  ...canvasTools,
};
