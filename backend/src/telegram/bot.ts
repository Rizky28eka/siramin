export interface RawUpdate {
  update_id: number;
  message?: { chat?: { id?: number | string }; text?: string };
}

export interface TelegramClient {
  sendMessage(chatId: string, text: string): Promise<void>;
  getUpdates(offset: number | undefined, timeoutS: number): Promise<RawUpdate[]>;
}

const MAX_TEXT = 4096;

// Telegram Bot API over HTTP. The token lives only in the request path; it is never logged
// and never appears in an error message.
export class HttpTelegramClient implements TelegramClient {
  constructor(
    private readonly token: string,
    private readonly base = 'https://api.telegram.org',
  ) {}

  private async call<T>(method: string, body: unknown, timeoutMs: number): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${this.base}/bot${this.token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new Error(`Telegram ${method} failed: network error`);
    }
    let json: { ok?: boolean; result?: unknown; description?: string } = {};
    try {
      json = (await res.json()) as typeof json;
    } catch {
      // not JSON: fall through to the status check
    }
    if (!res.ok || json.ok === false) {
      const why = (json.description ?? '').split(this.token).join('***').slice(0, 120);
      throw new Error(`Telegram ${method} failed: HTTP ${res.status}${why ? ` ${why}` : ''}`);
    }
    return json.result as T;
  }

  async sendMessage(chatId: string, text: string): Promise<void> {
    await this.call('sendMessage', { chat_id: chatId, text: text.slice(0, MAX_TEXT) }, 10_000);
  }

  async getUpdates(offset: number | undefined, timeoutS: number): Promise<RawUpdate[]> {
    const r = await this.call<RawUpdate[]>('getUpdates', { offset, timeout: timeoutS, allowed_updates: ['message'] }, timeoutS * 1000 + 10_000);
    return Array.isArray(r) ? r : [];
  }
}

// Sends alerts to the configured chats. Never throws; returns how many chats got the message.
export class TelegramNotifier {
  constructor(
    private readonly client: TelegramClient,
    private readonly chatIds: readonly string[],
    private readonly onError: (err: unknown) => void = () => undefined,
  ) {}

  async notify(text: string): Promise<number> {
    let sent = 0;
    for (const id of this.chatIds) {
      try {
        await this.client.sendMessage(id, text);
        sent += 1;
      } catch (err) {
        this.onError(err);
      }
    }
    return sent;
  }
}

export interface BotOptions {
  client: TelegramClient;
  handle: (chatId: string, text: string) => Promise<string | null>;
  pollTimeoutS?: number;
  errorBackoffMs?: number;
  onError?: (err: unknown) => void;
}

// Long-polling loop. Each update is acknowledged (offset moves past it) whether or not
// handling it worked, so one bad message can never be replayed forever.
export class TelegramBot {
  private offset: number | undefined;
  private running = false;

  constructor(private readonly o: BotOptions) {}

  async pollOnce(): Promise<number> {
    const updates = await this.o.client.getUpdates(this.offset, this.o.pollTimeoutS ?? 25);
    for (const u of updates) {
      this.offset = u.update_id + 1;
      const chat = u.message?.chat?.id;
      const text = u.message?.text;
      if (chat === undefined || typeof text !== 'string') continue;
      try {
        const reply = await this.o.handle(String(chat), text);
        if (reply) await this.o.client.sendMessage(String(chat), reply);
      } catch (err) {
        this.o.onError?.(err);
      }
    }
    return updates.length;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    void (async () => {
      while (this.running) {
        try {
          await this.pollOnce();
        } catch (err) {
          this.o.onError?.(err);
          await new Promise((r) => setTimeout(r, this.o.errorBackoffMs ?? 5000));
        }
      }
    })();
  }

  stop(): void {
    this.running = false;
  }
}
