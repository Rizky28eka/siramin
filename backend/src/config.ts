import { z } from 'zod';

// All settings come from the environment; see .env.example. No secret has a default.
const schema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  HOST: z.string().default('127.0.0.1'),
  DATABASE_URL: z.string().optional(),
  MQTT_URL: z.string().optional(),
  MQTT_USERNAME: z.string().optional(),
  MQTT_PASSWORD: z.string().optional(),
  MAX_MANUAL_S: z.coerce.number().int().min(1).max(3600).default(300), // cap for one manual run
  TELEGRAM_ENABLED: z.enum(['true', 'false']).default('false'),
  TELEGRAM_BOT_TOKEN: z.string().optional(),
  TELEGRAM_CHAT_IDS: z.string().optional(), // may read /status, /zones and receive alerts
  TELEGRAM_OPERATOR_CHAT_IDS: z.string().optional(), // may also run /pump
  TELEGRAM_API_BASE: z.url().default('https://api.telegram.org'),
  SAMPLE_INTERVAL_S: z.coerce.number().int().min(1).default(60), // node sampling interval, for offline detection
});

// Comma-separated Telegram chat ids; group ids are negative.
export function parseChatIds(raw: string | undefined): string[] {
  const ids = (raw ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  for (const id of ids) {
    if (!/^-?\d+$/.test(id)) throw new Error(`invalid Telegram chat id: ${id}`);
  }
  return ids;
}

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const cfg = schema.parse(env);
  if (cfg.TELEGRAM_ENABLED === 'true' && !cfg.TELEGRAM_BOT_TOKEN) {
    throw new Error('TELEGRAM_BOT_TOKEN is required when TELEGRAM_ENABLED=true');
  }
  if (cfg.TELEGRAM_ENABLED === 'true') {
    const ids = [...parseChatIds(cfg.TELEGRAM_CHAT_IDS), ...parseChatIds(cfg.TELEGRAM_OPERATOR_CHAT_IDS)];
    if (ids.length === 0) throw new Error('TELEGRAM_CHAT_IDS or TELEGRAM_OPERATOR_CHAT_IDS is required when TELEGRAM_ENABLED=true');
  }
  return cfg;
}
