import type { RawUpdate, TelegramClient } from './bot.js';

// In-memory Telegram adapter for tests and the sandbox demo. No network, no token.
// It keeps the exact contract of the real client: updates are handed out by offset, and every
// sent message is recorded in order.
export class MockTelegramClient implements TelegramClient {
  readonly sent: Array<{ chatId: string; text: string }> = [];
  failNextPoll = false;
  private nextId = 1;
  private queue: RawUpdate[] = [];

  constructor(initial: Array<{ chat: number | string; text: string }> = []) {
    for (const m of initial) this.push(m.chat, m.text);
  }

  push(chat: number | string, text: string): void {
    this.queue.push({ update_id: this.nextId++, message: { chat: { id: chat }, text } });
  }

  async sendMessage(chatId: string, text: string): Promise<void> {
    this.sent.push({ chatId, text: text.slice(0, 4096) });
  }

  async getUpdates(offset: number | undefined): Promise<RawUpdate[]> {
    if (this.failNextPoll) {
      this.failNextPoll = false;
      throw new Error('mock outage: Telegram unreachable');
    }
    const out = this.queue.filter((u) => offset === undefined || u.update_id >= offset);
    this.queue = this.queue.filter((u) => !out.includes(u));
    return out;
  }
}
