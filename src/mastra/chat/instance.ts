import type { Mastra } from '@mastra/core/mastra';
import type { Chat } from 'chat';

let chatInstance: Chat | undefined;

export function setChat(bot: Chat): void {
  chatInstance = bot;
}

export function chat(): Chat {
  if (!chatInstance) {
    throw new Error('Chat SDK is not initialized yet.');
  }
  return chatInstance;
}

let mastraInstance: Mastra | undefined;

export function setMastra(mastra: Mastra): void {
  mastraInstance = mastra;
}

export function getMastra(): Mastra {
  if (!mastraInstance) {
    throw new Error('Mastra is not initialized yet.');
  }
  return mastraInstance;
}
