// Topic a sensor node publishes readings to: siramin/<deviceId>/zone/<zone>/reading
const TOPIC = /^siramin\/([A-Za-z0-9_-]{1,64})\/zone\/(\d{1,6})\/reading$/;

export interface ReadingTopic {
  deviceId: string;
  zoneId: number;
}

export function parseReadingTopic(topic: string): ReadingTopic | null {
  const m = TOPIC.exec(topic);
  if (!m) return null;
  return { deviceId: m[1]!, zoneId: Number(m[2]) };
}

// Any topic a node publishes under: siramin/<deviceId>/zone/<zone>/(reading|ack|event)
const NODE_TOPIC = /^siramin\/([A-Za-z0-9_-]{1,64})\/zone\/(\d{1,6})\/(reading|ack|event)$/;

export interface NodeTopic extends ReadingTopic {
  kind: 'reading' | 'ack' | 'event';
}

export function parseNodeTopic(topic: string): NodeTopic | null {
  const m = NODE_TOPIC.exec(topic);
  if (!m) return null;
  return { deviceId: m[1]!, zoneId: Number(m[2]), kind: m[3] as NodeTopic['kind'] };
}
