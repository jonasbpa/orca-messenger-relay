# Paper Planes (connector template)

The smallest connector for orca-relay, to copy: messages are text files in a folder. Follow [the guide](https://github.com/jonasbpa/orca-messenger-relay/blob/main/docs/connectors.md).

| File | What to do with it |
| --- | --- |
| `orca-connector.json` | Name, icon, command and settings of your own |
| `src/hangar.js` | Replace it with your messenger |
| `src/connector.js` | Answer more of the protocol as you support it, and say so in `capabilities` |
| `src/fake.js` | Sample messages of your messenger |
| `src/protocol.js`, `src/main.js` | Keep them |

```sh
node --test test/*.test.js
orca-relay conformance --folder .
```
