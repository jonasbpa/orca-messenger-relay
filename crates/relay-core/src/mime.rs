//! File type guesses by extension, and where a file may come from.

use std::path::{Component, Path, PathBuf};

const MIME_BY_EXT: &[(&str, &str)] = &[
    ("jpg", "image/jpeg"),
    ("jpeg", "image/jpeg"),
    ("png", "image/png"),
    ("gif", "image/gif"),
    ("webp", "image/webp"),
    ("pdf", "application/pdf"),
    ("txt", "text/plain"),
    ("md", "text/markdown"),
    ("csv", "text/csv"),
    ("json", "application/json"),
    ("zip", "application/zip"),
    ("ogg", "audio/ogg"),
    ("mp3", "audio/mpeg"),
    ("m4a", "audio/mp4"),
    ("wav", "audio/wav"),
    ("mp4", "video/mp4"),
    ("tgs", "application/x-tgsticker"),
    ("webm", "video/webm"),
];

/// MIME type of a file from its extension (`application/octet-stream` when unknown).
pub fn mime_for(path: &str) -> &'static str {
    let ext = Path::new(path).extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    MIME_BY_EXT.iter().find(|(e, _)| *e == ext).map_or("application/octet-stream", |(_, m)| m)
}

/// Images the platforms show inline; everything else goes as a document.
pub fn is_photo(mime: &str) -> bool {
    matches!(mime, "image/jpeg" | "image/png" | "image/webp")
}

/// File name of a path (both separators, so Windows paths work everywhere).
pub fn base_name(path: &str) -> &str {
    path.rsplit(['/', '\\']).next().unwrap_or(path)
}

/// Lexically normalized absolute path (`..` and `.` resolved, nothing read from disk).
pub fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in path.components() {
        match c {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// Whether `path` lies inside `dir` (media paths come from connectors; trust only the inbox).
/// Links are followed: a path that exists must still lie inside `dir` once symlinks and
/// junctions are resolved.
pub fn inside(dir: &Path, path: &Path) -> bool {
    if !path.is_absolute() {
        return false;
    }
    let lexical = {
        let dir = normalize(dir);
        let path = normalize(path);
        path != dir && path.starts_with(&dir)
    };
    if !lexical {
        return false;
    }
    match (std::fs::canonicalize(dir), std::fs::canonicalize(path)) {
        (Ok(dir), Ok(path)) => path != dir && path.starts_with(&dir),
        // Not on disk (yet): the lexical check is all there is.
        _ => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn guesses_from_the_extension() {
        assert_eq!(mime_for("C:\\x\\shot.PNG"), "image/png");
        assert_eq!(mime_for("/x/report.pdf"), "application/pdf");
        assert_eq!(mime_for("/x/blob"), "application/octet-stream");
        assert!(is_photo("image/png"));
        assert!(!is_photo("image/gif"));
        assert_eq!(base_name("C:\\a\\b.txt"), "b.txt");
        assert_eq!(base_name("/a/b.txt"), "b.txt");
    }

    #[test]
    fn accepts_files_in_the_folder_and_rejects_escapes() {
        let inbox = std::env::temp_dir().join("relay-test-inbox");
        assert!(inside(&inbox, &inbox.join("a.ogg")));
        assert!(!inside(&inbox, &inbox.join("..").join("relay.db")));
        assert!(!inside(&inbox, &inbox));
        assert!(!inside(&inbox, Path::new("a.ogg")));
    }

    #[cfg(unix)]
    #[test]
    fn a_link_inside_the_folder_to_a_file_outside_is_outside() {
        let root = std::env::temp_dir().join(format!("relay-mime-link-{}", std::process::id()));
        let inbox = root.join("inbox");
        std::fs::create_dir_all(&inbox).unwrap();
        std::fs::write(root.join("secret.txt"), b"x").unwrap();
        std::os::unix::fs::symlink(root.join("secret.txt"), inbox.join("link.txt")).unwrap();
        std::fs::write(inbox.join("real.txt"), b"x").unwrap();
        assert!(!inside(&inbox, &inbox.join("link.txt")));
        assert!(inside(&inbox, &inbox.join("real.txt")));
        let _ = std::fs::remove_dir_all(&root);
    }
}
