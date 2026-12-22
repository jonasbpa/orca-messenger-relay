// The protocol side: every request of the relay arrives in `handle`. What it asks is in
// docs/connector-protocol.md. WhatsApp itself is behind `platform`: whatsapp.js for real, fake.js
// for tests. Read this file first, then inbound.js (WhatsApp → bot) and commands.js (bot →
// WhatsApp).
import { isCommand, run } from './commands.js';
import { digitsOnly, MAX_FILE_BYTES } from './content.js';
import { Authors, GroupSettings, listOf } from './groups.js';
import { Inbound } from './inbound.js';
import { invalid, invalidRequest, log, methodNotFound, notConnected, unsupported } from './protocol.js';

export const VERSION = '0.3.0'; // x-release-please-version

/** What this connector can do. The relay refuses everything else before it gets here. */
const capabilities = {
  text: { maxChunk: 3500, formatting: 'whatsapp' },
  files: { maxBytes: MAX_FILE_BYTES, photo: true, document: true },
  voiceIn: true,
  reply: true,
  reactions: true,
  typing: { mode: 'oneshot' },
  edit: { out: true, in: true },
  delete: { out: true, in: true },
  stickers: { out: true, in: true },
  location: { out: true, in: true },
  contacts: { out: true, in: true },
  pairing: ['qr', 'code'],
  readReceipts: true,
  strangers: true,
  groups: true,
  leaveGroups: true,
};

export class Connector {
  /**
   * @param {import('./protocol.js').Peer} relay
   * @param {{ real: (init: any) => any, fake: () => any }} platforms
   */
  constructor(relay, platforms) {
    this.relay = relay;
    this.platforms = platforms;
    this.platform = undefined;
    this.authors = new Authors();
    this.inbound = new Inbound(this);
    /** Messages go to the relay one at a time, in the order they came. */
    this.queue = Promise.resolve();
  }

  async handle(method, params) {
    switch (method) {
      case 'initialize':
        return this.initialize(params);
      case 'initialized':
        // Connecting takes as long as it takes; the relay follows it through `status`.
        void this.start();
        return {};
      case 'health':
        return { connected: Boolean(this.platform?.connected()), loggedIn: Boolean(this.platform?.loggedIn()) };
      case 'shutdown':
        await this.platform?.stop();
        return {};
    }
    if (!this.platform) throw invalid('initialize first');
    if (method === 'test.simulateInbound') return this.simulate(params.fixture);
    if (method === 'send.poll') throw unsupported('polls on baileys');
    if (method === 'media.download') throw unsupported('media.download (media arrives with its path)');
    if (!isCommand(method)) throw methodNotFound(method);
    if (!/^[^@\s]+@[^@\s]+$/.test(params.chat ?? '')) throw invalid('invalid chat');
    if (!this.platform.connected()) throw notConnected();
    return run(this, method, params);
  }

  /** The handshake: the owner's settings come in, what the connector can do goes out. */
  initialize(params) {
    if (String(params.protocol ?? '').split('.')[0] !== '1') {
      throw invalidRequest(`unsupported protocol ${params.protocol} (this connector speaks 1.x)`);
    }
    if (!params.stateDir || !params.inboxDir) throw invalid('stateDir and inboxDir are required');
    const settings = params.settings ?? {};
    const conformance = params.conformance === true || process.env.RELAY_CONFORMANCE === '1';
    this.init = { ...params, settings, conformance, botName: params.botName || 'The bot' };
    this.allowed = new Set(listOf(settings.allowed).map(digitsOnly).filter(Boolean));
    this.groups = new GroupSettings(settings);
    this.authors.open(params.stateDir);
    this.platform = conformance ? this.platforms.fake() : this.platforms.real(this.init);
    return { protocol: '1.3', connector: { kind: 'baileys', platform: 'whatsapp', version: VERSION }, capabilities };
  }

  async start() {
    if (!this.platform) return;
    if (!this.allowed.size) log('warn', 'settings.allowed is empty: every message is dropped');
    this.status('starting');
    try {
      await this.platform.start(this);
    } catch (err) {
      this.status('error', err.message);
      log('error', `start: ${err.message}`);
    }
  }

  /** Tells the relay (and so the panel) how the connection is doing. */
  status(state, detail, account) {
    this.relay.notify('status', { state, ...(detail && { detail }), ...(account && { account }) });
  }

  /** Hands the owner a QR code or a code to link the account with. */
  pairing(kind, value) {
    this.authors.forget(); // No login: the next account may be another one.
    this.status('pairing');
    this.relay.notify('pairing', { kind, value });
  }

  /** The platform calls this for each message it receives. */
  enqueue(wa) {
    this.queue = this.queue.then(() => this.inbound.forward(wa)).catch((err) => log('error', `forward: ${err.message}`));
    return this.queue;
  }

  /** Conformance only: act as if WhatsApp had delivered a message (see fake.js). */
  async simulate(name) {
    if (!this.init.conformance) throw unsupported('test.simulateInbound outside conformance mode');
    const { fixture } = await import('./fake.js');
    const wa = fixture(name, [...this.allowed][0] ?? '15550000001');
    return { emitted: (await this.inbound.forward(wa)) ? 1 : 0 };
  }
}
