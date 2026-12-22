// For the conformance suite and the tests: a platform that is not there, and the messages it
// pretends to receive.
import { invalid, unsupported } from './protocol.js';

export class FakeHangar {
  sent = [];

  async start() {
    return 'fake hangar';
  }

  connected() {
    return true;
  }

  async send(chat, text) {
    this.sent.push({ chat, text });
    return `fake-${this.sent.length}`;
  }

  async stop() {}

  /** The suite asks for these by name (docs/connector-protocol.md, "Fixtures"). */
  fixture(name, owner) {
    const plane = { id: `fixture-${name}`, sender: owner, text: 'hello from the fixture', ts: 1765190400 };
    switch (name) {
      case 'text':
        return plane;
      case 'notAllowed':
        return { ...plane, sender: 'stowaway', text: 'let me in' };
      case 'group':
        return undefined; // nothing to forward: this platform has no groups
      case 'quote': case 'voice': case 'photo': case 'document': case 'unsupported': case 'sticker':
      case 'location': case 'contact': case 'edit': case 'delete': case 'buttonTap': case 'pollVote':
      case 'groupMention':
        throw unsupported(name);
      default:
        throw invalid(`unknown fixture ${name}`);
    }
  }
}
