/**
 * Converts the WhatsApp-style formatting the bot and its agents write (*bold*, _italic_,
 * `code`, ```blocks```) to Telegram HTML. Underscores and asterisks inside words, paths
 * and identifiers are left alone.
 */
export function toTelegramHtml(text: string): string {
  const slots: string[] = [];
  // Private-use characters mark already-converted code so later passes skip it.
  const keep = (html: string) => `${slots.push(html) - 1}`;
  const escape = (s: string) =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  let out = text
    .replace(/```(?:[a-z]*\n)?([\s\S]*?)```/g, (_m, code: string) =>
      keep(`<pre>${escape(code.replace(/\n$/, ''))}</pre>`),
    )
    .replace(/`([^`\n]+)`/g, (_m, code: string) => keep(`<code>${escape(code)}</code>`));

  out = escape(out)
    .replace(/(^|[\s(>])\*([^*\n]*[^*\s\n])\*(?=$|[\s).,!?:;<])/gm, '$1<b>$2</b>')
    .replace(/(^|[\s(>])_([^_\n]*[^_\s\n])_(?=$|[\s).,!?:;<])/gm, '$1<i>$2</i>')
    .replace(/(^|[\s(>])~([^~\n]*[^~\s\n])~(?=$|[\s).,!?:;<])/gm, '$1<s>$2</s>');

  return out.replace(/(\d+)/g, (_m, i: string) => slots[Number(i)] ?? '');
}
