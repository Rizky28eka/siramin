import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

describe('loadConfig', () => {
  it('uses safe defaults and keeps Telegram off', () => {
    const c = loadConfig({});
    expect(c.PORT).toBe(3000);
    expect(c.HOST).toBe('127.0.0.1');
    expect(c.TELEGRAM_ENABLED).toBe('false');
  });
  it('refuses Telegram on without a token', () => {
    expect(() => loadConfig({ TELEGRAM_ENABLED: 'true' })).toThrow();
  });
  it('rejects a bad port', () => {
    expect(() => loadConfig({ PORT: '99999' })).toThrow();
  });
});
