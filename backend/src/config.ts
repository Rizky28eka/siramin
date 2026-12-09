import { z } from 'zod';
import type { AlertConfig } from './domain/alerts.js';

// All settings come from the environment; see .env.example. No secret has a default.
const schema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  HOST: z.string().default('127.0.0.1'),
  DATABASE_URL: z.string().optional(),
  MQTT_URL: z.string().optional(),
  MQTT_USERNAME: z.string().optional(),
  MQTT_PASSWORD: z.string().optional(),
  MQTT_CA_FILE: z.string().optional(), // CA that signed the broker certificate (mqtts://)
  MAX_MANUAL_S: z.coerce.number().int().min(1).max(3600).default(300), // cap for one manual run
  // DEMO values (see domain/demo-config.ts): change per installation after calibration
  GAP_CAP_S: z.coerce.number().int().min(1).max(86_400).default(300),
  ANOMALY_STUCK_WINDOW: z.coerce.number().int().min(2).default(12),
  ANOMALY_JUMP_POINTS: z.coerce.number().min(1).max(100).default(30),
  ANOMALY_LEAK_LPM: z.coerce.number().min(0).default(0.5),
  ANOMALY_LEAK_CONSECUTIVE: z.coerce.number().int().min(1).default(3),
  ANOMALY_RESPONSE_MIN: z.coerce.number().int().min(1).default(30),
  ANOMALY_MIN_RISE_POINTS: z.coerce.number().min(0).default(3),
  DRYING_MIN_SAMPLES: z.coerce.number().int().min(3).default(12),
  DRYING_RISE_POINTS: z.coerce.number().min(0.1).default(2),
  CRITICAL_MOISTURE_PCT: z.coerce.number().min(0).max(100).default(15), // EXAMPLE: calibrate with the real sensor
  ALERT_REPEAT_MIN: z.coerce.number().int().min(1).default(30),
  QUIET_START_HOUR: blankToUndefined(z.coerce.number().int().min(0).max(23).optional()),
  QUIET_END_HOUR: blankToUndefined(z.coerce.number().int().min(0).max(23).optional()),
  UTC_OFFSET_MIN: z.coerce.number().int().min(-720).max(840).default(0), // local time zone for quiet hours and the summary
  SUMMARY_HOUR: blankToUndefined(z.coerce.number().int().min(0).max(23).optional()),
  RAW_RETENTION_DAYS: z.coerce.number().int().min(0).max(3650).default(90), // raw readings kept this long once summarised; 0 = keep all
  TELEGRAM_ENABLED: z.enum(['true', 'false']).default('false'),
  TELEGRAM_BOT_TOKEN: z.string().optional(),
  TELEGRAM_CHAT_IDS: z.string().optional(), // may read /status, /zones and receive alerts
  TELEGRAM_OPERATOR_CHAT_IDS: z.string().optional(), // may also run /pump
  TELEGRAM_API_BASE: z.url().default('https://api.telegram.org'),
  SAMPLE_INTERVAL_S: z.coerce.number().int().min(1).default(60), // node sampling interval, for offline detection
});

// A blank line in an .env file ("SUMMARY_HOUR=") must mean "not set", not zero.
function blankToUndefined<T extends z.ZodType>(schema: T) {
  return z.preprocess((v) => (v === '' ? undefined : v), schema);
}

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
  if ((cfg.QUIET_START_HOUR === undefined) !== (cfg.QUIET_END_HOUR === undefined)) {
    throw new Error('QUIET_START_HOUR and QUIET_END_HOUR must be set together');
  }
  if (cfg.TELEGRAM_ENABLED === 'true' && !cfg.TELEGRAM_BOT_TOKEN) {
    throw new Error('TELEGRAM_BOT_TOKEN is required when TELEGRAM_ENABLED=true');
  }
  if (cfg.TELEGRAM_ENABLED === 'true') {
    const ids = [...parseChatIds(cfg.TELEGRAM_CHAT_IDS), ...parseChatIds(cfg.TELEGRAM_OPERATOR_CHAT_IDS)];
    if (ids.length === 0) throw new Error('TELEGRAM_CHAT_IDS or TELEGRAM_OPERATOR_CHAT_IDS is required when TELEGRAM_ENABLED=true');
  }
  return cfg;
}

export function alertConfigFrom(cfg: Config): AlertConfig {
  return {
    repeatIntervalMs: cfg.ALERT_REPEAT_MIN * 60_000,
    utcOffsetMin: cfg.UTC_OFFSET_MIN,
    quietHours:
      cfg.QUIET_START_HOUR !== undefined && cfg.QUIET_END_HOUR !== undefined
        ? { startHour: cfg.QUIET_START_HOUR, endHour: cfg.QUIET_END_HOUR }
        : undefined,
    summaryHour: cfg.SUMMARY_HOUR ?? null,
  };
}
