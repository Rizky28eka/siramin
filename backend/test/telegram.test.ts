import { createServer, type IncomingMessage, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig, parseChatIds } from '../src/config.js';
import { handleBotCommand, type BotDeps } from '../src/telegram/commands.js';
import { HttpTelegramClient, TelegramBot, TelegramNotifier } from '../src/telegram/bot.js';

// ---------- config ----------
describe('Telegram configuration', () => {
  it('parses chat ids (including negative group ids) and rejects junk', () => {
    expect(parseChatIds('123, -1001234567890')).toEqual(['123', '-1001234567890']);
    expect(parseChatIds('')).toEqual([]);
    expect(parseChatIds(undefined)).toEqual([]);
    expect(() => parseChatIds('123,abc')).toThrow();
  });
  it('requires a token and at least one chat id when enabled, and takes the token only from the environment', () => {
    expect(() => loadConfig({ TELEGRAM_ENABLED: 'true', TELEGRAM_BOT_TOKEN: 't' })).toThrow(/CHAT_IDS/);
    const c = loadConfig({ TELEGRAM_ENABLED: 'true', TELEGRAM_BOT_TOKEN: 't', TELEGRAM_CHAT_IDS: '1', TELEGRAM_OPERATOR_CHAT_IDS: '2' });
    expect(c.TELEGRAM_ENABLED).toBe('true');
    expect(loadConfig({}).TELEGRAM_ENABLED).toBe('false'); // off by default, no token needed
  });
});

// ---------- command handler ----------
function deps(over: Partial<BotDeps> = {}): BotDeps & { requested: unknown[] } {
  const requested: unknown[] = [];
  return {
    requested,
    viewers: new Set(['10']),
    operators: new Set(['20']),
    maxManualS: 300,
    zones: async () => [
      { id: 1, name: 'Kebun A', deviceId: 'node-1', moisturePct: 41.5, tempC: 24.2, humidityPct: 63, flowLpm: 0, lastReadingAt: 1_700_000_000_000, pump: 'idle' },
      { id: 2, name: 'Kebun B', deviceId: 'node-1', pump: 'running' },
    ],
    activeAlerts: () => [{ text: 'tank-empty node-1 zona 1' }],
    offlineDevices: async () => ['node-9'],
    requestPump: async (input, actor) => {
      requested.push({ input, actor });
      return { ok: true, id: 77 };
    },
    ...over,
  };
}

describe('handleBotCommand: who may talk to the bot', () => {
  it('ignores an unknown chat completely (no reply, nothing leaked)', async () => {
    expect(await handleBotCommand('999', '/status', deps())).toBeNull();
    expect(await handleBotCommand('999', '/pump 1 2', deps())).toBeNull();
  });
  it('lets a viewer read but not run the pump', async () => {
    const d = deps();
    expect(await handleBotCommand('10', '/zones', d)).toContain('Kebun A');
    const r = await handleBotCommand('10', '/pump 1 2', d);
    expect(r).toMatch(/tidak diizinkan|operator/i);
    expect(d.requested).toHaveLength(0);
  });
  it('lets an operator read as well', async () => {
    expect(await handleBotCommand('20', '/status', deps())).toContain('1');
  });
});

describe('handleBotCommand: /status and /zones', () => {
  it('summarises alerts, offline devices and zones', async () => {
    const s = (await handleBotCommand('10', '/status', deps()))!;
    expect(s).toContain('tank-empty');
    expect(s).toContain('node-9');
    const z = (await handleBotCommand('10', '/zones', deps()))!;
    expect(z).toContain('41.5');
    expect(z).toContain('Kebun B');
    expect(z).toMatch(/belum ada data/i); // zone with no reading yet
  });
  it('accepts the @botname suffix and upper case', async () => {
    expect(await handleBotCommand('10', '/ZONES@siramin_bot', deps())).toContain('Kebun A');
  });
  it('answers an unknown command with the list of commands', async () => {
    expect(await handleBotCommand('10', '/hapus semua', deps())).toContain('/status');
    expect(await handleBotCommand('10', 'halo', deps())).toBeNull(); // plain text is ignored
  });
});

describe('handleBotCommand: /pump', () => {
  it('turns minutes into a timed command attributed to the chat', async () => {
    const d = deps();
    const r = (await handleBotCommand('20', '/pump 1 3', d))!;
    expect(d.requested).toEqual([{ input: { deviceId: 'node-1', zoneId: 1, action: 'on', durationS: 180 }, actor: 'telegram:20' }]);
    expect(r).toContain('77');
    expect(r).toMatch(/menunggu/i); // not claimed as running before the node confirms
  });
  it.each(['/pump', '/pump 1', '/pump a 3', '/pump 1 x', '/pump 1 0', '/pump 1 -2', '/pump 1 1.5', '/pump 1 2 3'])(
    'rejects malformed input %s with usage text and sends nothing',
    async (text) => {
      const d = deps();
      expect(await handleBotCommand('20', text, d)).toMatch(/\/pump <zona> <menit>/);
      expect(d.requested).toHaveLength(0);
    },
  );
  it('refuses minutes above the manual cap', async () => {
    const d = deps();
    expect(await handleBotCommand('20', '/pump 1 6', d)).toMatch(/maksimal 5 menit/i);
    expect(d.requested).toHaveLength(0);
    expect(await handleBotCommand('20', '/pump 1 5', d)).toContain('77');
  });
  it('refuses an unknown zone and reports a refused command (for example the daily cap)', async () => {
    const d = deps();
    expect(await handleBotCommand('20', '/pump 9 2', d)).toMatch(/tidak dikenal/i);
    const refused = deps({ requestPump: async () => ({ ok: false, error: 'daily water cap reached' }) });
    expect(await handleBotCommand('20', '/pump 1 2', refused)).toContain('daily water cap reached');
  });
});

// ---------- HTTP client, bot and notifier against a fake Telegram server ----------
interface Call { path: string; body: Record<string, unknown> }

async function fakeTelegram(handler: (c: Call) => { status?: number; json: unknown }) {
  const calls: Call[] = [];
  const server: Server = createServer((req: IncomingMessage, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const call = { path: req.url ?? '', body: raw ? JSON.parse(raw) : {} };
      calls.push(call);
      const r = handler(call);
      res.writeHead(r.status ?? 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(r.json));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { calls, base, close: () => new Promise<void>((r) => server.close(() => r())) };
}

const TOKEN = '123456:SECRET-TOKEN-VALUE';
let closer: (() => Promise<void>) | undefined;
afterEach(async () => {
  await closer?.();
  closer = undefined;
});

describe('HttpTelegramClient and TelegramNotifier', () => {
  it('sends a message to every recipient and keeps going if one chat fails', async () => {
    const f = await fakeTelegram((c) => (c.body.chat_id === '2' ? { status: 400, json: { ok: false, description: 'chat not found' } } : { json: { ok: true, result: {} } }));
    closer = f.close;
    const n = new TelegramNotifier(new HttpTelegramClient(TOKEN, f.base), ['1', '2', '3']);
    expect(await n.notify('halo')).toBe(2);
    expect(f.calls.map((c) => c.body.chat_id)).toEqual(['1', '2', '3']);
    expect(f.calls[0]!.path).toBe(`/bot${TOKEN}/sendMessage`);
    expect(f.calls[0]!.body.text).toBe('halo');
  });

  it('never puts the token into an error message', async () => {
    const f = await fakeTelegram(() => ({ status: 401, json: { ok: false, description: 'Unauthorized' } }));
    closer = f.close;
    const client = new HttpTelegramClient(TOKEN, f.base);
    const err = await client.sendMessage('1', 'x').catch((e: unknown) => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toContain('SECRET-TOKEN-VALUE');
    expect((err as Error).message).toContain('401');
  });

  it('survives an unreachable server without throwing from the notifier', async () => {
    const n = new TelegramNotifier(new HttpTelegramClient(TOKEN, 'http://127.0.0.1:1'), ['1']);
    expect(await n.notify('x')).toBe(0);
  });

  it('truncates a message above the Telegram limit', async () => {
    const f = await fakeTelegram(() => ({ json: { ok: true, result: {} } }));
    closer = f.close;
    await new HttpTelegramClient(TOKEN, f.base).sendMessage('1', 'a'.repeat(5000));
    expect((f.calls[0]!.body.text as string).length).toBeLessThanOrEqual(4096);
  });
});

describe('TelegramBot polling', () => {
  const upd = (id: number, chat: number | string, text: string) => ({ update_id: id, message: { chat: { id: chat }, text } });

  it('answers commands, acknowledges updates by offset, and never answers a stranger', async () => {
    let served = false;
    const f = await fakeTelegram((c) => {
      if (c.path.endsWith('/getUpdates')) {
        if (served) return { json: { ok: true, result: [] } };
        served = true;
        return { json: { ok: true, result: [upd(5, 10, '/zones'), upd(6, 999, '/status'), upd(7, 20, '/pump 1 2')] } };
      }
      return { json: { ok: true, result: {} } };
    });
    closer = f.close;
    const d = deps();
    const bot = new TelegramBot({ client: new HttpTelegramClient(TOKEN, f.base), handle: (chat, text) => handleBotCommand(chat, text, d), pollTimeoutS: 0 });
    expect(await bot.pollOnce()).toBe(3);
    const sends = f.calls.filter((c) => c.path.endsWith('/sendMessage'));
    expect(sends.map((c) => c.body.chat_id)).toEqual(['10', '20']); // nothing sent to 999
    expect(d.requested).toHaveLength(1);
    await bot.pollOnce();
    const polls = f.calls.filter((c) => c.path.endsWith('/getUpdates'));
    expect(polls[0]!.body.offset).toBeUndefined();
    expect(polls[1]!.body.offset).toBe(8); // last update id + 1: nothing is handled twice
  });

  it('skips a poisonous update instead of looping on it forever', async () => {
    let first = true;
    const f = await fakeTelegram((c) => {
      if (c.path.endsWith('/getUpdates')) {
        const r = first ? [upd(1, 10, '/zones'), upd(2, 10, '/status')] : [];
        first = false;
        return { json: { ok: true, result: r } };
      }
      return { json: { ok: true, result: {} } };
    });
    closer = f.close;
    let n = 0;
    const bot = new TelegramBot({
      client: new HttpTelegramClient(TOKEN, f.base),
      handle: async () => {
        if (n++ === 0) throw new Error('boom');
        return 'ok';
      },
      pollTimeoutS: 0,
    });
    expect(await bot.pollOnce()).toBe(2);
    expect(f.calls.filter((c) => c.path.endsWith('/sendMessage'))).toHaveLength(1);
    await bot.pollOnce();
    expect(f.calls.filter((c) => c.path.endsWith('/getUpdates')).at(-1)!.body.offset).toBe(3);
  });

  it('ignores updates that are not text messages', async () => {
    let first = true;
    const f = await fakeTelegram((c) => {
      if (c.path.endsWith('/getUpdates')) {
        const r = first ? [{ update_id: 1, edited_message: { chat: { id: 10 }, text: '/zones' } }, { update_id: 2, message: { chat: { id: 10 } } }] : [];
        first = false;
        return { json: { ok: true, result: r } };
      }
      return { json: { ok: true, result: {} } };
    });
    closer = f.close;
    const bot = new TelegramBot({ client: new HttpTelegramClient(TOKEN, f.base), handle: async () => 'x', pollTimeoutS: 0 });
    await bot.pollOnce();
    expect(f.calls.filter((c) => c.path.endsWith('/sendMessage'))).toHaveLength(0);
  });
});
