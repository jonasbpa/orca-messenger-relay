import { describe, expect, it } from 'vitest';
import { loadConfig } from './env.js';

const base = {
  RELAY_BRIDGE_TOKEN: 'x'.repeat(32),
  RELAY_ALLOWED_NUMBERS: '+1 (555) 123-4567, 15559876543',
};

describe('loadConfig', () => {
  it('normalizes numbers and applies defaults', () => {
    const config = loadConfig(base);
    expect(config.allowedNumbers).toEqual(['15551234567', '15559876543']);
    expect(config.port).toBe(7780);
    expect(config.botName).toBe('The bot');
    expect(config.telegram.allLabel).toBe('All recommended');
    expect(
      loadConfig({ ...base, RELAY_TELEGRAM_ALL_LABEL: 'Pick all suggested' }).telegram.allLabel,
    ).toBe('Pick all suggested');
    expect(loadConfig({ ...base, RELAY_BOT_NAME: ' Nova ' }).botName).toBe('Nova');
    expect(config.whatsappEnabled).toBe(true);
    expect(config.transcriptEcho).toBe(true);
    expect(loadConfig({ ...base, RELAY_TRANSCRIPT_ECHO: 'off' }).transcriptEcho).toBe(false);
    expect(config.debounce).toEqual({ quietMs: 8_000, maxWaitMs: 30_000 });
    expect(
      loadConfig({ ...base, RELAY_DEBOUNCE_MS: '0', RELAY_DEBOUNCE_MAX_WAIT_MS: '' }).debounce,
    ).toEqual({ quietMs: 0, maxWaitMs: 30_000 });
    // The cap never undercuts the quiet window.
    expect(
      loadConfig({ ...base, RELAY_DEBOUNCE_MS: '10000', RELAY_DEBOUNCE_MAX_WAIT_MS: '5000' })
        .debounce,
    ).toEqual({ quietMs: 10_000, maxWaitMs: 10_000 });
    expect(config.answerDebounce).toEqual({ quietMs: 3_000, maxWaitMs: 10_000 });
    expect(
      loadConfig({
        ...base,
        RELAY_ANSWER_DEBOUNCE_MS: '5000',
        RELAY_ANSWER_DEBOUNCE_MAX_WAIT_MS: '2000',
      }).answerDebounce,
    ).toEqual({ quietMs: 5_000, maxWaitMs: 5_000 });
    expect(config.relay).toEqual({
      webhookUrl: undefined,
      webhookToken: undefined,
      token: undefined,
    });
  });

  it('switches WhatsApp off', () => {
    expect(loadConfig({ ...base, RELAY_WHATSAPP_ENABLED: 'false' }).whatsappEnabled).toBe(false);
    expect(loadConfig({ ...base, RELAY_WHATSAPP_ENABLED: '0' }).whatsappEnabled).toBe(false);
    expect(loadConfig({ ...base, RELAY_WHATSAPP_ENABLED: 'true' }).whatsappEnabled).toBe(true);
    expect(loadConfig({ ...base, RELAY_WHATSAPP_ENABLED: '' }).whatsappEnabled).toBe(true);
    expect(() => loadConfig({ ...base, RELAY_WHATSAPP_ENABLED: 'maybe' })).toThrow(
      /RELAY_WHATSAPP_ENABLED/,
    );
  });

  it('reads the relay settings', () => {
    const config = loadConfig({
      ...base,
      RELAY_WEBHOOK_URL: 'http://127.0.0.1:9000/hooks/relay',
      RELAY_API_TOKEN: 'r'.repeat(32),
    });
    expect(config.relay.webhookUrl).toBe('http://127.0.0.1:9000/hooks/relay');
    expect(config.relay.token).toBe('r'.repeat(32));
    expect(loadConfig({ ...base, RELAY_WEBHOOK_URL: '' }).relay.webhookUrl).toBeUndefined();
    expect(() => loadConfig({ ...base, RELAY_WEBHOOK_URL: 'not a url' })).toThrow(
      /RELAY_WEBHOOK_URL/,
    );
    expect(() => loadConfig({ ...base, RELAY_API_TOKEN: 'short' })).toThrow(/RELAY_API_TOKEN/);
  });

  it('requires a long token and at least one number', () => {
    expect(() => loadConfig({ ...base, RELAY_BRIDGE_TOKEN: 'short' })).toThrow(
      /RELAY_BRIDGE_TOKEN/,
    );
    expect(() => loadConfig({ ...base, RELAY_ALLOWED_NUMBERS: ' , ' })).toThrow(
      /RELAY_ALLOWED_NUMBERS/,
    );
  });

  it('needs the WhatsApp settings only while WhatsApp is enabled', () => {
    expect(() => loadConfig({})).toThrow(/RELAY_BRIDGE_TOKEN[\s\S]*RELAY_ALLOWED_NUMBERS/);
    const telegramOnly = loadConfig({ RELAY_WHATSAPP_ENABLED: 'false' });
    expect(telegramOnly.bridgeToken).toBeUndefined();
    expect(telegramOnly.allowedNumbers).toEqual([]);
  });

  it('refuses to listen beyond loopback', () => {
    expect(() => loadConfig({ ...base, RELAY_HOST: '0.0.0.0' })).toThrow(/loopback/);
  });
});
