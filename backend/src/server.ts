import pg from 'pg';
import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { PgReadingStore } from './ingest/store.js';
import { startSubscriber } from './ingest/subscriber.js';

const cfg = loadConfig();
const app = buildApp();

if (cfg.MQTT_URL && cfg.DATABASE_URL) {
  const pool = new pg.Pool({ connectionString: cfg.DATABASE_URL });
  startSubscriber({
    url: cfg.MQTT_URL,
    username: cfg.MQTT_USERNAME,
    password: cfg.MQTT_PASSWORD,
    store: new PgReadingStore(pool),
    onResult: (topic, result) => {
      if (result !== 'stored' && result !== 'duplicate') console.warn(`ingest ${result}: ${topic}`);
    },
  });
} else {
  console.warn('MQTT_URL or DATABASE_URL not set: ingest disabled');
}

await app.listen({ port: cfg.PORT, host: cfg.HOST });
console.log(`siramin-backend listening on ${cfg.HOST}:${cfg.PORT}`);
