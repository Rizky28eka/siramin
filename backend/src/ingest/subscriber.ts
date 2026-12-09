import { readFileSync } from 'node:fs';
import mqtt, { type MqttClient } from 'mqtt';

export const NODE_FILTERS = ['siramin/+/zone/+/reading', 'siramin/+/zone/+/ack', 'siramin/+/zone/+/event'];

export interface SubscriberOptions {
  url: string;
  username?: string | undefined;
  password?: string | undefined;
  clientId?: string | undefined;
  caFile?: string | undefined; // PEM; needed for a broker with a private CA
  onMessage: (topic: string, payload: Buffer) => Promise<unknown> | unknown;
}

export function startSubscriber(opts: SubscriberOptions): MqttClient {
  const client = mqtt.connect(opts.url, {
    ...(opts.username ? { username: opts.username } : {}),
    ...(opts.password ? { password: opts.password } : {}),
    // A fixed client id and a persistent session, so QoS 1 messages sent while the server
    // restarts are delivered afterwards. Only one backend instance may use this id.
    clientId: opts.clientId ?? 'siramin-backend',
    clean: false,
    reconnectPeriod: 2000,
    ...(opts.caFile ? { ca: readFileSync(opts.caFile) } : {}),
  });
  client.on('connect', () => client.subscribe(NODE_FILTERS, { qos: 1 }));
  client.on('message', (topic, payload) => {
    void Promise.resolve(opts.onMessage(topic, payload)).catch(() => undefined);
  });
  return client;
}
