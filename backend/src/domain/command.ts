import { z } from 'zod';

// Contract with the firmware (firmware/lib/irrigation_core/command_codec.h).
export const MAX_COMMAND_DURATION_S = 86_400; // parsing ceiling; the real cap is configured per installation

// Server -> node on siramin/<deviceId>/cmd/zone/<zone>/pump
export const pumpCommandSchema = z.discriminatedUnion('action', [
  z.object({
    id: z.number().int().nonnegative(),
    action: z.literal('on'),
    durationS: z.number().int().min(1).max(MAX_COMMAND_DURATION_S),
  }),
  z.object({ id: z.number().int().nonnegative(), action: z.literal('off') }).strict(),
  // An operator clears a latched fault; the node accepts it only once the cause is gone.
  z.object({ id: z.number().int().nonnegative(), action: z.literal('clear-fault') }).strict(),
]);
export type PumpCommandPayload = z.infer<typeof pumpCommandSchema>;

// Node -> server on siramin/<deviceId>/zone/<zone>/ack
export const ackSchema = z.object({
  id: z.number().int().nonnegative(),
  status: z.enum(['accepted', 'rejected']),
  reason: z.string().max(32).optional(),
});
export type Ack = z.infer<typeof ackSchema>;

// Node -> server on siramin/<deviceId>/zone/<zone>/event (mirrors pump_event.kind)
export const eventSchema = z.object({
  ts: z.number().int().positive().optional(),
  kind: z.enum(['start', 'stop', 'fault', 'manual']),
  reason: z.string().max(32),
});
export type PumpEventPayload = z.infer<typeof eventSchema>;

export type PumpAction = 'on' | 'off' | 'clear-fault';

export interface CommandTarget {
  id: number;
  deviceId: string;
  zoneId: number;
  action: PumpAction;
  durationS?: number | undefined;
}

export function buildCommandMessage(c: CommandTarget): { topic: string; payload: string } {
  const body: PumpCommandPayload =
    c.action === 'on' ? { id: c.id, action: 'on', durationS: c.durationS ?? 0 } : { id: c.id, action: c.action };
  return {
    topic: `siramin/${c.deviceId}/cmd/zone/${c.zoneId}/pump`,
    payload: JSON.stringify(pumpCommandSchema.parse(body)),
  };
}
