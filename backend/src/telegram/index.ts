import type { Config } from '../config.js';
import { parseChatIds } from '../config.js';
import { handleBotCommand, type BotDeps } from './commands.js';
import { HttpTelegramClient, TelegramBot, TelegramNotifier } from './bot.js';

export type TelegramDeps = Pick<BotDeps, 'zones' | 'activeAlerts' | 'offlineDevices' | 'requestPump' | 'ackAlert' | 'clearFault'> & {
  onError: (err: unknown) => void;
};

// Returns null when Telegram is switched off, so the rest of the system runs without it.
export function createTelegram(cfg: Config, deps: TelegramDeps): { notifier: TelegramNotifier; bot: TelegramBot } | null {
  if (cfg.TELEGRAM_ENABLED !== 'true' || !cfg.TELEGRAM_BOT_TOKEN) return null;
  const viewers = new Set(parseChatIds(cfg.TELEGRAM_CHAT_IDS));
  const operators = new Set(parseChatIds(cfg.TELEGRAM_OPERATOR_CHAT_IDS));
  const client = new HttpTelegramClient(cfg.TELEGRAM_BOT_TOKEN, cfg.TELEGRAM_API_BASE);
  const botDeps: BotDeps = { viewers, operators, maxManualS: cfg.MAX_MANUAL_S, ...deps };
  return {
    notifier: new TelegramNotifier(client, [...new Set([...viewers, ...operators])], deps.onError),
    bot: new TelegramBot({ client, handle: (chat, text) => handleBotCommand(chat, text, botDeps), onError: deps.onError }),
  };
}
