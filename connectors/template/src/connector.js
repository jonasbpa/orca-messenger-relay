// The protocol side: what the relay asks and what it is told. Nothing here knows how the
// platform works; that is hangar.js. The whole contract is docs/connector-protocol.md.
import { invalid, invalidRequest, log, methodNotFound, notConnected, unsupported } from './protocol.js';

export const VERSION = '0.4.1'; // x-release-please-version

export class Connector {
  constructor(relay, platforms) {
    this.relay = relay;
    this.platforms = platforms;
  }

  /** Every request and notification of the relay arrives here. */
  async handle(method, params) {
    switch (method) {
      case 'initialize':
        return this.initialize(params);
      case 'initialized':
        // Connect in the background: the relay is already told how through `status`.
        void this.connect();
        return {};
      case 'health':
        return { connected: this.platform.connected(), loggedIn: this.platform.connected() };
      case 'shutdown':
        await this.stop();
        return {};
      case 'send.text':
        return this.sendText(params);
      case 'test.simulateInbound':
        return this.simulate(params.fixture);
      // Known to the protocol but not to this platform: say so, never pretend it worked.
      case 'send.file': case 'send.sticker': case 'send.location': case 'send.contact': case 'send.poll':
      case 'edit': case 'delete': case 'react': case 'typing': case 'media.download': case 'group.leave':
        throw unsupported(method);
      default:
        throw methodNotFound(method);
    }
  }

  initialize({ protocol, settings = {}, stateDir, conformance }) {
    if (String(protocol).split('.')[0] !== '1') throw invalidRequest(`unsupported protocol ${protocol}`);
    // The relay sends who may talk to the bot and the settings the manifest declares.
    this.allowed = new Set(settings.allowed ?? []);
    this.conformance = conformance === true;
    // The conformance suite runs on a fake platform: no account, no network.
    this.platform = this.conformance ? this.platforms.fake() : this.platforms.real({ settings, stateDir });
    return {
      protocol: '1.3',
      connector: { kind: 'paper-planes', platform: 'paper-planes', version: VERSION },
      // Advertise only what works: the relay refuses the rest for you.
      capabilities: { text: { maxChunk: 4000, formatting: 'plain' }, strangers: true },
    };
  }

  async connect() {
    this.status('starting');
    try {
      const account = await this.platform.start((plane) => this.landed(plane));
      this.status('connected', undefined, account);
    } catch (err) {
      // Shown to the owner next to the connector. Never put a secret in it.
      this.status('error', err.message);
    }
  }

  status(state, detail, account) {
    this.relay.notify('status', { state, ...(detail && { detail }), ...(account && { account }) });
  }

  /**
   * A message arrived. Returns once the relay has it: only then may the platform forget it, so
   * nothing is lost when the relay stops halfway.
   */
  async landed({ id, sender, text, ts }) {
    if (!this.allowed.has(sender)) {
      // Not forwarded, but the owner sees a request and can allow them.
      const answer = await this.relay.call('stranger', { chat: sender, sender, preview: text.slice(0, 200) });
      if (answer.allowed && answer.reply) await this.platform.send(sender, answer.reply);
      return false;
    }
    const { accepted } = await this.relay.call('inbound', { id, chat: sender, sender, senderName: sender, ts, kind: 'text', text });
    if (!accepted) throw new Error('the relay did not take the message');
    return true;
  }

  async sendText({ chat, text, replyTo, buttons, forceReply }) {
    if (replyTo) throw unsupported('reply');
    if (buttons) throw unsupported('buttons');
    if (forceReply) throw unsupported('forceReply');
    if (!chat || !text?.trim()) throw invalid('chat and text are required');
    if (!this.platform.connected()) throw notConnected();
    return { messageId: await this.platform.send(chat, text) };
  }

  /** Conformance only: act as if the platform had delivered a message (see fake.js). */
  async simulate(name) {
    if (!this.conformance) throw unsupported('test.simulateInbound outside conformance');
    const plane = this.platform.fixture(name, [...this.allowed][0] ?? 'amelia');
    if (!plane) return { emitted: 0 };
    return { emitted: (await this.landed(plane)) ? 1 : 0 };
  }

  async stop() {
    await this.platform?.stop();
    log('info', 'stopped');
  }
}
