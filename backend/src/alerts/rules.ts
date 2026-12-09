import type { PumpAction } from '../domain/command.js';
import type { Reading } from '../domain/reading.js';
import type { AlertKey, AlertType } from '../domain/alerts.js';

// Turns what the system observes into raise/resolve actions. Pure.
export type AlertAction =
  | { op: 'raise'; key: AlertKey; message: string }
  | { op: 'resolve'; key: AlertKey };

const FAULTS: Record<string, { type: AlertType; message: string }> = {
  'tank-empty': { type: 'tank-empty', message: 'Tangki kosong, pompa dihentikan' },
  'no-flow': { type: 'no-flow', message: 'Tidak ada aliran saat pompa jalan, pompa dihentikan' },
  'max-run': { type: 'pump-too-long', message: 'Pompa berjalan melebihi batas maksimum, dihentikan' },
  'sensor-invalid': { type: 'sensor-invalid', message: 'Sensor kelembapan tidak valid saat pompa jalan, pompa dihentikan' },
};

export function actionsFromPumpEvent(deviceId: string, zoneId: number, ev: { kind: string; reason: string }): AlertAction[] {
  if (ev.kind === 'fault') {
    const f = FAULTS[ev.reason];
    return f ? [{ op: 'raise', key: { type: f.type, deviceId, zoneId }, message: f.message }] : [];
  }
  // Sent by the node when an operator clears a latched fault (task 2.7).
  if (ev.kind === 'manual' && ev.reason === 'fault-cleared') {
    return Object.values(FAULTS).map((f) => ({ op: 'resolve', key: { type: f.type, deviceId, zoneId } }));
  }
  return [];
}

const MOISTURE_CLEAR_MARGIN = 5; // percentage points above the threshold before it clears

export function actionsFromReading(deviceId: string, zoneId: number, r: Reading, cfg: { criticalMoisturePct: number }): AlertAction[] {
  const moisture: AlertKey = { type: 'critical-moisture', deviceId, zoneId };
  const out: AlertAction[] = [{ op: 'resolve', key: { type: 'device-offline', deviceId, zoneId: null } }]; // it is talking again
  if (r.moisturePct <= cfg.criticalMoisturePct) {
    out.push({ op: 'raise', key: moisture, message: `Tanah sangat kering (${r.moisturePct.toFixed(1)}%)` });
  } else if (r.moisturePct >= cfg.criticalMoisturePct + MOISTURE_CLEAR_MARGIN) {
    out.push({ op: 'resolve', key: moisture });
  }
  return out;
}

export function actionForExpiredCommand(c: { id: number; deviceId: string; zoneId: number; action: PumpAction }): AlertAction {
  return {
    op: 'raise',
    key: { type: 'command-unacknowledged', deviceId: c.deviceId, zoneId: c.zoneId },
    message: `Perintah pompa "${c.action}" (id ${c.id}) tidak dikonfirmasi node; keadaan pompa tidak pasti`,
  };
}

export function actionsFromAck(deviceId: string, zoneId: number, state: string): AlertAction[] {
  if (state !== 'acknowledged' && state !== 'rejected') return [];
  return [{ op: 'resolve', key: { type: 'command-unacknowledged', deviceId, zoneId } }];
}

export function actionsFromOfflineSweep(offlineIds: readonly string[], knownIds: readonly string[]): AlertAction[] {
  return knownIds.map((id): AlertAction => {
    const key: AlertKey = { type: 'device-offline', deviceId: id, zoneId: null };
    return offlineIds.includes(id)
      ? { op: 'raise', key, message: 'Perangkat tidak mengirim data (offline)' }
      : { op: 'resolve', key };
  });
}
