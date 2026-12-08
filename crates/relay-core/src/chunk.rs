/// Splits a reply into messages of at most `max` characters, preferring paragraph breaks, then
/// line breaks, then spaces (each only past half the window).
pub fn chunk_text(text: &str, max: usize) -> Vec<String> {
    let max = max.max(1);
    let mut chunks = Vec::new();
    let mut rest: Vec<char> = text.trim().chars().collect();
    let last_index = |window: &[char], pat: &[char]| -> Option<usize> {
        (0..=window.len().checked_sub(pat.len())?).rev().find(|&i| window[i..].starts_with(pat))
    };
    while rest.len() > max {
        let window = &rest[..max];
        let find = |pat: &[char]| last_index(window, pat).map_or(-1, |i| i as i64);
        let short = |cut: i64| cut * 2 < max as i64;
        let mut cut = find(&['\n', '\n']);
        if short(cut) {
            cut = find(&['\n']);
        }
        if short(cut) {
            cut = find(&[' ']);
        }
        let cut = if cut <= 0 { max } else { cut as usize };
        let chunk: String = rest[..cut].iter().collect();
        chunks.push(chunk.trim_end().to_string());
        let remaining: String = rest[cut..].iter().collect();
        rest = remaining.trim_start().chars().collect();
    }
    if !rest.is_empty() {
        chunks.push(rest.into_iter().collect());
    }
    chunks
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_short_text_whole() {
        assert_eq!(chunk_text("  hello  ", 3500), vec!["hello"]);
        assert!(chunk_text("   ", 3500).is_empty());
    }

    #[test]
    fn prefers_paragraph_then_line_then_space() {
        let text = format!("{}\n\n{}", "a".repeat(60), "b".repeat(60));
        assert_eq!(chunk_text(&text, 100), vec!["a".repeat(60), "b".repeat(60)]);
        let text = format!("{}\n{}", "a".repeat(60), "b".repeat(60));
        assert_eq!(chunk_text(&text, 100), vec!["a".repeat(60), "b".repeat(60)]);
        let text = format!("{} {}", "a".repeat(60), "b".repeat(60));
        assert_eq!(chunk_text(&text, 100), vec!["a".repeat(60), "b".repeat(60)]);
    }

    #[test]
    fn hard_cuts_without_breaks_and_ignores_early_breaks() {
        let text = "x".repeat(250);
        assert_eq!(chunk_text(&text, 100).iter().map(String::len).collect::<Vec<_>>(), vec![100, 100, 50]);
        let text = format!("ab\n\n{}", "c".repeat(200));
        let chunks = chunk_text(&text, 100);
        assert_eq!(chunks[0].chars().count(), 100);
        // An early space is still used, as the TypeScript relay did.
        let text = format!("ab {}", "c".repeat(200));
        assert_eq!(chunk_text(&text, 100)[0], "ab");
    }

    #[test]
    fn counts_characters_not_bytes() {
        let text = "é".repeat(150);
        assert_eq!(
            chunk_text(&text, 100).iter().map(|c| c.chars().count()).collect::<Vec<_>>(),
            vec![100, 50]
        );
    }
}
