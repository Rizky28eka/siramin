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
