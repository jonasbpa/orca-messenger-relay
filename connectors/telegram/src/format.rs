//! Converts the WhatsApp-style formatting the bot writes (`*bold*`, `_italic_`, `~strike~`,
//! `` `code` ``, ```` ```blocks``` ````) to Telegram HTML. Underscores and asterisks inside
//! words, paths and identifiers are left alone. Same rules as the TypeScript relay's regexes.

const OPEN: char = '\u{E000}';
const CLOSE: char = '\u{E001}';

fn escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

/// Replaces code blocks and inline code with numbered placeholders, so later passes skip them.
fn stash_code(text: &str, slots: &mut Vec<String>) -> String {
    let keep = |html: String, slots: &mut Vec<String>| {
        slots.push(html);
        format!("{OPEN}{}{CLOSE}", slots.len() - 1)
    };
    // ```lang\ncode``` blocks.
    let mut out = String::new();
    let mut rest = text;
    while let Some(start) = rest.find("```") {
        let after = &rest[start + 3..];
        let Some(end) = after.find("```") else { break };
        let mut inner = &after[..end];
        let lang = inner.bytes().take_while(u8::is_ascii_lowercase).count();
        if inner[lang..].starts_with('\n') {
            inner = &inner[lang + 1..];
        }
        let code = inner.strip_suffix('\n').unwrap_or(inner);
        out.push_str(&rest[..start]);
        out.push_str(&keep(format!("<pre>{}</pre>", escape(code)), slots));
        rest = &after[end + 3..];
    }
    out.push_str(rest);

    // `inline` code.
    let text = out;
    let mut out = String::new();
    let mut rest = text.as_str();
    while let Some(start) = rest.find('`') {
        let after = &rest[start + 1..];
        let end = after.find(['`', '\n']);
        match end {
            Some(e) if e > 0 && after[e..].starts_with('`') => {
                out.push_str(&rest[..start]);
                out.push_str(&keep(format!("<code>{}</code>", escape(&after[..e])), slots));
                rest = &after[e + 1..];
            }
            _ => {
                out.push_str(&rest[..=start]);
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out
}

/// `(^|[\s(>])M([^M\n]*[^M\s\n])M(?=$|[\s).,!?:;<])` → `$1<tag>$2</tag>`, multiline.
fn wrap(text: &str, marker: char, tag: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    // End of the last match: the char before an opening marker is consumed by the match, so it
    // cannot have been part of the previous one.
    let mut last_end = 0;
    let boundary_before = |i: usize, last_end: usize| {
        i == 0
            || chars[i - 1] == '\n'
            || (i > last_end && (chars[i - 1].is_whitespace() || matches!(chars[i - 1], '(' | '>')))
    };
    let boundary_after = |j: usize| {
        j >= chars.len()
            || chars[j] == '\n'
            || chars[j].is_whitespace()
            || matches!(chars[j], ')' | '.' | ',' | '!' | '?' | ':' | ';' | '<')
    };
    while i < chars.len() {
        if chars[i] == marker && boundary_before(i, last_end) {
            let close = (i + 1..chars.len()).find(|&k| chars[k] == marker || chars[k] == '\n');
            if let Some(k) = close.filter(|&k| chars[k] == marker && k > i + 1) {
                let last = chars[k - 1];
                if !last.is_whitespace() && boundary_after(k + 1) {
                    out.push_str(&format!("<{tag}>"));
                    out.extend(&chars[i + 1..k]);
                    out.push_str(&format!("</{tag}>"));
                    i = k + 1;
                    last_end = i;
                    continue;
                }
            }
        }
        out.push(chars[i]);
        i += 1;
    }
    out
}

fn restore(text: &str, slots: &[String]) -> String {
    let mut out = String::new();
    let mut rest = text;
    while let Some(start) = rest.find(OPEN) {
        let after = &rest[start + OPEN.len_utf8()..];
        let digits = after.bytes().take_while(u8::is_ascii_digit).count();
        if digits > 0 && after[digits..].starts_with(CLOSE) {
            out.push_str(&rest[..start]);
            let n: usize = after[..digits].parse().unwrap_or(usize::MAX);
            out.push_str(slots.get(n).map_or("", String::as_str));
            rest = &after[digits + CLOSE.len_utf8()..];
        } else {
            out.push_str(&rest[..start + OPEN.len_utf8()]);
            rest = after;
        }
    }
    out.push_str(rest);
    out
}

pub fn to_telegram_html(text: &str) -> String {
    let mut slots = Vec::new();
    let stashed = stash_code(text, &mut slots);
    let escaped = escape(&stashed);
    let out = wrap(&escaped, '*', "b");
    let out = wrap(&out, '_', "i");
    let out = wrap(&out, '~', "s");
    restore(&out, &slots)
}

#[cfg(test)]
mod tests {
    use super::to_telegram_html as html;

    #[test]
    fn converts_whatsapp_markup() {
        assert_eq!(html("*bold* and _italic_ and ~gone~"), "<b>bold</b> and <i>italic</i> and <s>gone</s>");
        assert_eq!(html("a *b c* d"), "a <b>b c</b> d");
        assert_eq!(html("(*x*)"), "(<b>x</b>)");
        assert_eq!(html("*x*, ok"), "<b>x</b>, ok");
        assert_eq!(html("line\n*x*\n_y_"), "line\n<b>x</b>\n<i>y</i>");
    }

    #[test]
    fn leaves_identifiers_and_paths_alone() {
        assert_eq!(html("snake_case_name"), "snake_case_name");
        assert_eq!(html("C:\\data_dir\\file_name.txt"), "C:\\data_dir\\file_name.txt");
        assert_eq!(html("2*3*4"), "2*3*4");
        assert_eq!(html("* not bold *"), "* not bold *");
        assert_eq!(html("*a*b"), "*a*b");
    }

    #[test]
    fn escapes_html_and_keeps_code_verbatim() {
        assert_eq!(html("a < b & c > d"), "a &lt; b &amp; c &gt; d");
        assert_eq!(html("use `*args* <T>` here"), "use <code>*args* &lt;T&gt;</code> here");
        assert_eq!(html("```rust\nlet x = *y*;\n```"), "<pre>let x = *y*;</pre>");
        assert_eq!(html("```a b\nc```"), "<pre>a b\nc</pre>");
        assert_eq!(html("an ` alone"), "an ` alone");
    }

    #[test]
    fn adjacent_matches_need_their_own_boundary() {
        assert_eq!(html("*a* *b*"), "<b>a</b> <b>b</b>");
        assert_eq!(html("_a_ _b_"), "<i>a</i> <i>b</i>");
    }
}
