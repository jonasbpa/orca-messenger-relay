import { assert, test } from 'orca/testing'
import { parseToml } from './toml'
import { mayUseWebhook, webhookOfConfig } from './webhooks'

const ID = 'wh_A1b2C3d4E5f6G7h8'
const URL = `https://connector.orca.dev/hooks/${ID}/invented`
const OTHER = 'https://connector.orca.dev/hooks/wh_Z9y8X7w6V5u4T3s2/invented'

test('the webhook is read in every form TOML allows', () => {
  for (const toml of [
    `[webhook]\nurl = "${URL}"`,
    `[webhook]\r\nurl = '${URL}' # a comment\r\n`,
    `webhook = { url = "${URL}", token = "t" }`,
    `webhook = {\n  token = "a, }", # more\n  url = "${URL}",\n}`,
    `webhook.url = "${URL}"`,
    `"webhook" . 'url' = "${URL}"`,
    `[ "webhook" ]\n"url" = "${URL}"`,
    `[webhook]\nurl = """${URL}"""`,
    `[webhook]\nurl = """\n${URL.slice(0, 30)}\\\n    ${URL.slice(30)}"""`,
    `[webhook]\nurl = '''\n${URL}'''`,
    `[webhook]\nurl = "\\u0068ttps${URL.slice(5)}"`,
    `day = 2026-01-02 03:04:05Z\nlist = [1, [2.5, true], "]", # ]\n]\n[[connector]]\nid = "a"\n[connector.settings]\nurl = "${OTHER}"\n[[connector]]\n[webhook]\nurl = "${URL}"`,
    // A text value that looks like a section is not one.
    `note = """\n[webhook]\nurl = "${OTHER}"\n"""\n[webhook]\nurl = "${URL}"`
  ]) assert.deepEqual(webhookOfConfig(toml), { configured: true, orcaHookId: ID }, toml)
})

test('no webhook, one that is not Orca’s, and one that cannot be read are told apart', () => {
  assert.deepEqual(webhookOfConfig(`# url = "${URL}"\n[webhook]\n# url = "${URL}"\n[[connector]]\nurl = "${URL}"`), { configured: false, orcaHookId: null })
  assert.deepEqual(webhookOfConfig('[webhook]\nurl = "https://example.invalid/hook"'), { configured: true, orcaHookId: null })
  // Orca’s service chooses the host: only the end of the path says that it is one of Orca’s.
  assert.deepEqual(webhookOfConfig(`[webhook]\nurl = "https://example.invalid/hooks/${ID}/key"`), { configured: true, orcaHookId: ID })
  assert.deepEqual(webhookOfConfig(`[webhook]\nurl = "https://example.invalid/hooks/${ID}/key/more"`), { configured: true, orcaHookId: null })
  for (const broken of [`[webhook]\nurl = "${URL}`, `[webhook\nurl = "${URL}"`, '[webhook]\nurl = 5', `[webhook]\nurl = "${URL}"\nurl = "${OTHER}"`, `webhook = "${URL}"`]) {
    assert.equal(webhookOfConfig(broken), null, broken)
  }
})

test('a settings file of a format not known here cannot tell its webhook, and may use any', () => {
  for (const other of ['version = 2', '[[bot]]\nid = "b"', '[[connection]]\nid = "c"', `version = 2\n[webhook]\nurl = "${OTHER}"`, 'version = 2\nbroken = "']) {
    assert.equal(webhookOfConfig(other), null, other)
    assert.ok(mayUseWebhook(other, ID), other)
  }
  // The relay.toml of today, with the same words elsewhere.
  const today = `bot_name = "version"\n[webhook]\nurl = "${OTHER}"\n[[connectors]]\nversion = "1"`
  assert.equal(webhookOfConfig(today)?.orcaHookId, 'wh_Z9y8X7w6V5u4T3s2')
  assert.ok(!mayUseWebhook(today, ID))
  assert.ok(!mayUseWebhook('[webhook\nurl = "x"', ID))
})

test('an unreadable file is an error that does not repeat its text', () => {
  assert.throws(() => parseToml('a = 1\ntoken = "secret'), (err) => /line 2/.test(String(err)) && !String(err).includes('secret'))
  assert.equal(Object.keys(parseToml('__proto__ = "x"\nraw = "y"')).length, 2)
})
