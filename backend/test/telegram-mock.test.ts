import { describe, expect, it } from 'vitest';
import { handleBotCommand, type BotDeps } from '../src/telegram/commands.js';
import { MockTelegramClient } from '../src/telegram/mock.js';
import { TelegramBot } from '../src/telegram/bot.js';

// A full bot conversation through the mock adapter: no network, no Telegram account.
function world() {
  const published: string[] = [];
  const acks: Array<{ id: number; by: string }> = [];
  const clears: Array<{ zone: number; by: string }> = [];
  const deps: BotDeps = {
    viewers: new Set(['100']),
    operators: new Set(['200']),
    maxManualS: 300,
    zones: async () => [{ id: 1, name: 'Kebun A', deviceId: 'node-1', moisturePct: 22, lastReadingAt: Date.now(), pump: 'idle', enabled: true }],
    activeAlerts: () => [{ text: 'no-flow node-1 zona 1: Tidak ada aliran' }],
    offlineDevices: async () => [],
    requestPump: async (input, actor) => { published.push(`${actor} on zone ${input.zoneId} ${input.durationS}s`); return { ok: true, id: 501 }; },
    ackAlert: (id, by) => { acks.push({ id, by }); return id === 7; },
    clearFault: async (zone, by) => { clears.push({ zone, by }); return zone === 1 ? { ok: true, id: 502 } : { ok: false, error: 'no such zone' }; },
  };
  return { deps, published, acks, clears };
}

describe('Telegram bot over the mock adapter', () => {
  it('a viewer reads the status and zones, and is refused everything else', async () => {
    const w = world();
    const bot = new TelegramBot({ client: new MockTelegramClient([{ chat: 100, text: '/status' }, { chat: 100, text: '/zones' }, { chat: 100, text: '/pump 1 2' }, { chat: 100, text: '/ack 7' }, { chat: 100, text: '/clearfault 1' }]), handle: (c, t) => handleBotCommand(c, t, w.deps), pollTimeoutS: 0 });
    const client = (bot as unknown as { o: { client: MockTelegramClient } }).o.client;
    await bot.pollOnce();
    const replies = client.sent.map((m) => m.text);
    expect(replies[0]).toContain('no-flow');
    expect(replies[1]).toContain('Kebun A');
    expect(replies.slice(2).every((t) => /hanya (untuk )?operator|tidak diizinkan/i.test(t))).toBe(true);
    expect(w.published).toEqual([]);
    expect(w.acks).toEqual([]);
    expect(w.clears).toEqual([]);
  });

  it('an operator runs a pump command, acknowledges an alert and clears a fault; each is attributed to the chat', async () => {
    const w = world();
    const client = new MockTelegramClient([{ chat: 200, text: '/pump 1 2' }, { chat: 200, text: '/ack 7' }, { chat: 200, text: '/clearfault 1' }]);
    const bot = new TelegramBot({ client, handle: (c, t) => handleBotCommand(c, t, w.deps), pollTimeoutS: 0 });
    await bot.pollOnce();
    expect(w.published).toEqual(['telegram:200 on zone 1 120s']);
    expect(w.acks).toEqual([{ id: 7, by: 'telegram:200' }]);
    expect(w.clears).toEqual([{ zone: 1, by: 'telegram:200' }]);
    expect(client.sent.at(-1)!.text).toMatch(/Perintah 502|dibersihkan/);
  });

  it('a chat outside both lists is never answered (the bot does not reveal itself)', async () => {
    const w = world();
    const client = new MockTelegramClient([{ chat: 999, text: '/status' }, { chat: 999, text: '/pump 1 1' }]);
    const bot = new TelegramBot({ client, handle: (c, t) => handleBotCommand(c, t, w.deps), pollTimeoutS: 0 });
    expect(await bot.pollOnce()).toBe(2);
    expect(client.sent).toEqual([]);
    expect(w.published).toEqual([]);
  });

  it('an operator acknowledging an unknown alert gets a clear answer, not a crash', async () => {
    const w = world();
    const client = new MockTelegramClient([{ chat: 200, text: '/ack 999' }]);
    const bot = new TelegramBot({ client, handle: (c, t) => handleBotCommand(c, t, w.deps), pollTimeoutS: 0 });
    await bot.pollOnce();
    expect(client.sent[0]!.text).toMatch(/tidak ditemukan|tidak ada/i);
  });

  it('a malformed /ack is refused with usage text and changes nothing', async () => {
    const w = world();
    const client = new MockTelegramClient([{ chat: 200, text: '/ack abc' }, { chat: 200, text: '/clearfault' }]);
    const bot = new TelegramBot({ client, handle: (c, t) => handleBotCommand(c, t, w.deps), pollTimeoutS: 0 });
    await bot.pollOnce();
    expect(w.acks).toEqual([]);
    expect(w.clears).toEqual([]);
    expect(client.sent.every((m) => /pemakaian/i.test(m.text))).toBe(true);
  });

  it('a Telegram outage does not stop the bot: the poll loop keeps the offset and recovers', async () => {
    const w = world();
    const client = new MockTelegramClient([{ chat: 200, text: '/status' }]);
    client.failNextPoll = true;
    const errors: unknown[] = [];
    const bot = new TelegramBot({ client, handle: (c, t) => handleBotCommand(c, t, w.deps), pollTimeoutS: 0, onError: (e) => errors.push(e) });
    await expect(bot.pollOnce()).rejects.toThrow(/mock outage/);
    await bot.pollOnce();
    expect(client.sent).toHaveLength(1);
  });
});
