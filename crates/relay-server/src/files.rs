//! Files over HTTP for relays on another machine: received media by `GET /v1/files/{id}`
//! (`id` names a file inside the inbox), and files the bot uploads with `/v1/send`.

use std::path::{Path, PathBuf};

use relay_core::mime::{inside, normalize};

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn unhex(s: &str) -> Option<Vec<u8>> {
    if !s.len().is_multiple_of(2) || s.is_empty() {
        return None;
    }
    (0..s.len()).step_by(2).map(|i| u8::from_str_radix(s.get(i..i + 2)?, 16).ok()).collect()
}

/// Id of a file inside `dir` (its relative path, hex-encoded); `None` outside the folder.
pub fn file_id(dir: &Path, path: &Path) -> Option<String> {
    if !inside(dir, path) {
        return None;
    }
    let rel = normalize(path).strip_prefix(normalize(dir)).ok()?.to_string_lossy().replace('\\', "/");
    Some(hex(rel.as_bytes()))
}

/// The file an id names, if it is a file inside `dir`.
pub fn resolve(dir: &Path, id: &str) -> Option<PathBuf> {
    let rel = String::from_utf8(unhex(id)?).ok()?;
    if rel.split('/').any(|part| part == ".." || part.is_empty()) {
        return None;
    }
    let path = dir.join(rel);
    (inside(dir, &path) && path.is_file()).then_some(path)
}

/// A safe file name for an upload (letters, digits, `.`, `-`, `_`).
pub fn safe_name(name: &str) -> String {
    let base = relay_core::mime::base_name(name);
    let cleaned: String = base
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') { c } else { '_' })
        .collect();
    let cleaned = cleaned.trim_start_matches('.').to_string();
    if cleaned.is_empty() { "upload.bin".into() } else { cleaned }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_round_trip_inside_the_folder_only() {
        let dir = std::env::temp_dir().join(format!("relay-files-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        let file = dir.join("sub").join("a.ogg");
        std::fs::write(&file, b"x").unwrap();
        let id = file_id(&dir, &file).unwrap();
        assert_eq!(resolve(&dir, &id), Some(dir.join("sub/a.ogg")));
        assert_eq!(file_id(&dir, &dir.join("..").join("x")), None);
        assert_eq!(resolve(&dir, &hex(b"../relay.db")), None);
        assert_eq!(resolve(&dir, "zz"), None);
        assert_eq!(safe_name("../../evil name.pdf"), "evil_name.pdf");
        assert_eq!(safe_name(".."), "upload.bin");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
