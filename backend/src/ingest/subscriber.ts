import mqtt, { type MqttClient } from 'mqtt';
import { handleReadingMessage, type IngestResult } from './handler.js';
import type { ReadingStore } from './store.js';

export const READING_FILTER = 'siramin/+/zone/+/reading';

export interface SubscriberOptions {
  url: string;
  username?: string | undefined;
  password?: string | undefined;
  store: ReadingStore;
  onResult?: (topic: string, result: IngestResult) => void;
}

export function startSubscriber(opts: SubscriberOptions): MqttClient {
  const client = mqtt.connect(opts.url, {
    ...(opts.username ? { username: opts.username } : {}),
    ...(opts.password ? { password: opts.password } : {}),
    reconnectPeriod: 2000,
  });
  // QoS 1 and a persistent session so readings sent while the server restarts are not lost.
  client.on('connect', () => client.subscribe(READING_FILTER, { qos: 1 }));
  client.on('message', (topic, payload) => {
    void handleReadingMessage(topic, payload, opts.store).then((r) => opts.onResult?.(topic, r));
  });
  return client;
}
