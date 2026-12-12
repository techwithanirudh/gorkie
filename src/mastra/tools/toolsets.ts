import { agentmailTools } from './agentmail';
import { canvasTools } from './canvas';
import { codeMode } from './code-mode/slack';
import { submitFeedbackTool } from './feedback';
import { fetchUrlTool } from './fetch-url';
import { generateImageTool } from './generate-image';
import { killSandboxTool } from './kill-sandbox';
import { removeEmojiTool } from './remove-emoji';
import { scheduledTaskTools } from './scheduled-tasks';
import { searchEmojisTool } from './search-emojis';
import { searchWebTool } from './search-web';
import { skipTool } from './skip';
import { slackTools } from './slack';
import { statusUpdateTool } from './status-update';
import { uploadEmojiTool } from './upload-emoji';
import { viewImageTool } from './view-image';
import { waitTool } from './wait';
import { yswsLookupTool } from './ysws';

export async function orchestratorTools() {
  return {
    slack: (await codeMode({ files: true })).tool,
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
    ysws_lookup: yswsLookupTool,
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
  remove_emoji: removeEmojiTool,
  submit_feedback: submitFeedbackTool,
  ...canvasTools,
};

export async function researchTools() {
  return {
    slack: (await codeMode({ files: false })).tool,
    ysws_lookup: yswsLookupTool,
    search_web: searchWebTool,
    fetch_url: fetchUrlTool,
    search_slack: slackTools.search_slack,
    read_conversation_history: slackTools.read_conversation_history,
    call_slack_api: slackTools.call_slack_api,
    get_user: slackTools.get_user,
    get_channel_info: slackTools.get_channel_info,
    get_permalink: slackTools.get_permalink,
    summarize_thread: slackTools.summarize_thread,
  };
}

export const exploreTools = {
  ysws_lookup: yswsLookupTool,
  search_web: searchWebTool,
  fetch_url: fetchUrlTool,
};

// Slack code mode calls these next to the MCP tools. Only read tools belong
// here, and nothing checks that, so check before adding one.
export const codeTools = {
  search_slack: slackTools.search_slack,
  read_conversation_history: slackTools.read_conversation_history,
  list_threads: slackTools.list_threads,
  call_slack_api: slackTools.call_slack_api,
  get_user: slackTools.get_user,
  get_channel_info: slackTools.get_channel_info,
  get_permalink: slackTools.get_permalink,
  get_slack_file: slackTools.get_slack_file,
  summarize_thread: slackTools.summarize_thread,
  list_canvases: canvasTools.list_canvases,
  read_canvas: canvasTools.read_canvas,
  lookup_canvas_sections: canvasTools.lookup_canvas_sections,
};
