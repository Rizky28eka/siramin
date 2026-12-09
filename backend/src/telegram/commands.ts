// Bot commands, kept free of network code so every rule is testable. Chats that are not on
// the configured lists get no answer at all: the bot does not reveal that it exists.
export interface ZoneStatus {
  id: number;
  name: string;
  deviceId: string;
  moisturePct?: number | undefined;
  tempC?: number | undefined;
  humidityPct?: number | undefined;
  flowLpm?: number | undefined;
  lastReadingAt?: number | undefined; // ms
  pump?: 'idle' | 'running' | 'fault' | undefined; // from the last pump event
  enabled?: boolean | undefined;
}

export interface PumpRequest {
  deviceId: string;
  zoneId: number;
  action: 'on';
  durationS: number;
}

export interface BotDeps {
  viewers: ReadonlySet<string>; // may read /status and /zones
  operators: ReadonlySet<string>; // may also run /pump (operators can read as well)
  maxManualS: number;
  zones: () => Promise<ZoneStatus[]>;
  activeAlerts: () => { text: string }[];
  offlineDevices: () => Promise<string[]>;
  requestPump: (input: PumpRequest, actor: string) => Promise<{ ok: true; id: number } | { ok: false; error: string }>;
  // operators only: acknowledge an open alert, and clear a latched fault once its cause is gone
  ackAlert?: (id: number, by: string) => boolean;
  clearFault?: (zoneId: number, by: string) => Promise<{ ok: true; id: number } | { ok: false; error: string }>;
}

const HELP = 'Perintah: /status, /zones, /pump <zona> <menit>, /ack <peringatan>, /clearfault <zona>';
const PUMP_USAGE = 'Pemakaian: /pump <zona> <menit>, contoh: /pump 1 3';

export async function handleBotCommand(chatId: string, text: string, d: BotDeps): Promise<string | null> {
  const isOperator = d.operators.has(chatId);
  if (!isOperator && !d.viewers.has(chatId)) return null;
  const trimmed = text.trim();
  if (!trimmed.startsWith('/')) return null;
  const [head = '', ...args] = trimmed.split(/\s+/);
  const cmd = head.split('@')[0]!.toLowerCase();

  switch (cmd) {
    case '/status':
      return status(d);
    case '/zones':
      return zones(d);
    case '/pump':
      return pump(chatId, isOperator, args, d);
    case '/ack':
      return ack(chatId, isOperator, args, d);
    case '/clearfault':
      return clearFault(chatId, isOperator, args, d);
    default:
      return HELP;
  }
}

async function status(d: BotDeps): Promise<string> {
  const [zs, offline] = await Promise.all([d.zones(), d.offlineDevices()]);
  const alerts = d.activeAlerts();
  const lines = ['Status Siramin', `Zona: ${zs.length}`, `Peringatan aktif: ${alerts.length}`];
  for (const a of alerts) lines.push(`- ${a.text}`);
  lines.push(offline.length ? `Perangkat offline: ${offline.join(', ')}` : 'Perangkat offline: tidak ada');
  return lines.join('\n');
}

async function zones(d: BotDeps): Promise<string> {
  const zs = await d.zones();
  if (zs.length === 0) return 'Belum ada zona.';
  return zs
    .map((z) => {
      const pump = (z.pump ? `, pompa ${z.pump === 'running' ? 'menyala' : z.pump === 'fault' ? 'FAULT' : 'mati'}` : '') + (z.enabled === false ? ' (perawatan)' : '');
      if (z.lastReadingAt === undefined) return `${z.id}. ${z.name}: belum ada data${pump}`;
      const v = [
        z.moisturePct !== undefined ? `tanah ${z.moisturePct}%` : null,
        z.tempC !== undefined ? `${z.tempC} C` : null,
        z.humidityPct !== undefined ? `lembap ${z.humidityPct}%` : null,
        z.flowLpm !== undefined ? `debit ${z.flowLpm} L/mnt` : null,
      ].filter(Boolean);
      return `${z.id}. ${z.name}: ${v.join(', ')}${pump}`;
    })
    .join('\n');
}

async function pump(chatId: string, isOperator: boolean, args: string[], d: BotDeps): Promise<string> {
  if (!isOperator) return 'Perintah /pump tidak diizinkan untuk obrolan ini (hanya operator).';
  if (args.length !== 2 || !/^\d+$/.test(args[0]!) || !/^\d+$/.test(args[1]!)) return PUMP_USAGE;
  const zoneId = Number(args[0]);
  const minutes = Number(args[1]);
  if (minutes < 1) return PUMP_USAGE;
  const maxMin = Math.floor(d.maxManualS / 60);
  if (minutes > maxMin) return `Terlalu lama: maksimal ${maxMin} menit per perintah manual.`;
  const zone = (await d.zones()).find((z) => z.id === zoneId);
  if (!zone) return `Zona ${zoneId} tidak dikenal.`;
  const res = await d.requestPump({ deviceId: zone.deviceId, zoneId, action: 'on', durationS: minutes * 60 }, `telegram:${chatId}`);
  if (!res.ok) return `Ditolak: ${res.error}`;
  return `Perintah ${res.id} dikirim: pompa zona ${zoneId} (${zone.name}) selama ${minutes} menit. Menunggu konfirmasi dari node; cek /zones.`;
}

async function ack(chatId: string, isOperator: boolean, args: string[], d: BotDeps): Promise<string> {
  if (!isOperator) return 'Perintah /ack hanya untuk operator.';
  if (args.length !== 1 || !/^\d+$/.test(args[0]!) || !d.ackAlert) return 'Pemakaian: /ack <nomor peringatan>';
  return d.ackAlert(Number(args[0]), `telegram:${chatId}`)
    ? `Peringatan ${args[0]} diakui.`
    : `Peringatan ${args[0]} tidak ditemukan atau sudah selesai.`;
}

async function clearFault(chatId: string, isOperator: boolean, args: string[], d: BotDeps): Promise<string> {
  if (!isOperator) return 'Perintah /clearfault hanya untuk operator.';
  if (args.length !== 1 || !/^\d+$/.test(args[0]!) || !d.clearFault) return 'Pemakaian: /clearfault <zona>';
  const res = await d.clearFault(Number(args[0]), `telegram:${chatId}`);
  return res.ok
    ? `Perintah ${res.id} dikirim: fault zona ${args[0]} dibersihkan bila penyebabnya sudah hilang. Cek /zones.`
    : `Ditolak: ${res.error}`;
}
