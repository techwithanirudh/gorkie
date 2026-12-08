import type { Mastra } from '@mastra/core/mastra';
import type { Chat } from 'chat';

// Set once at startup; modules that load earlier read them lazily.
function late<T>(name: string) {
  let value: T | undefined;
  return {
    get: (): T => {
      if (!value) {
        throw new Error(`${name} is not initialized yet.`);
      }
      return value;
    },
    set: (next: T): void => {
      value = next;
    },
  };
}

export const { get: chat, set: setChat } = late<Chat>('Chat SDK');
export const { get: getMastra, set: setMastra } = late<Mastra>('Mastra');
