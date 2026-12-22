//! Connectors of the owner's own: reading a connector folder, resolving what it would run, and
//! the approval that ties a connector to exactly that.
//!
//! Looking at a folder starts nothing: the manifest is read and programs are only looked up.
//! What the owner approves is a [`Review`]; its digest covers the manifest, the resolved
//! program and arguments, and the connector's own files that the command names. The digest is
//! kept in `relay.toml` (`approved`) and computed again before every start, so a changed
//! manifest, command or program is never run without asking. The runtime (`node`) is pinned by
//! its path, not its content: updating it in place asks nothing.

use std::collections::HashMap;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use relay_connector::Problem;
use relay_connector::manifest::{MANIFEST_FILE, MAX_MANIFEST_BYTES, Manifest};
use serde::Serialize;
use serde_json::json;
use sha2::{Digest, Sha256};

use crate::process::find_on_path;

/// What a connector runs, and the approval it needs first.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Launch {
    pub command: Vec<String>,
    /// The folder the program starts in.
    pub dir: PathBuf,
    /// The connector's folder, when it has a manifest.
    pub folder: Option<PathBuf>,
    /// The digest the owner approved; `None` for a command written into relay.toml by hand,
    /// which runs as before.
    pub approved: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Need {
    pub name: String,
    pub min: Option<String>,
    pub url: Option<String>,
    /// Where it was found; `None` when it is not installed.
    pub path: Option<PathBuf>,
    pub version_args: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallPlan {
    /// The exact program and arguments; the bare name when the program was not found.
    pub command: Vec<String>,
    pub found: bool,
    pub done: bool,
}

/// What adding (or approving again) a connector would run, as the owner reviews it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Review {
    pub digest: String,
    pub folder: Option<PathBuf>,
    pub dir: PathBuf,
    pub manifest: Option<Manifest>,
    pub command: Vec<String>,
    pub needs: Vec<Need>,
    pub install: Option<InstallPlan>,
}

fn problem(code: &str, message: impl Into<String>) -> Problem {
    Problem::new(code, message)
}

/// A canonical path without Windows' `\\?\` prefix, which many programs do not take.
pub fn canonical(path: &Path) -> std::io::Result<PathBuf> {
    let real = std::fs::canonicalize(path)?;
    if cfg!(windows)
        && let Some(s) = real.to_str()
        && let Some(rest) = s.strip_prefix(r"\\?\")
    {
        return Ok(match rest.strip_prefix(r"UNC\") {
            Some(unc) => PathBuf::from(format!(r"\\{unc}")),
            None => PathBuf::from(rest),
        });
    }
    Ok(real)
}

/// A path a manifest names: relative, inside the folder once links are followed.
fn inside(folder: &Path, relative: &str) -> Result<PathBuf, Problem> {
    stays_inside(relative)?;
    let real = canonical(&folder.join(relative))
        .map_err(|_| problem("manifest", format!("{relative} is not in the connector's folder")))?;
    if real.starts_with(folder) {
        Ok(real)
    } else {
        Err(problem("manifest", format!("{relative} leads out of the connector's folder")))
    }
}

fn stays_inside(path: &str) -> Result<(), Problem> {
    let p = Path::new(path);
    let out = p.has_root()
        || p.components().any(|c| matches!(c, Component::ParentDir | Component::Prefix(_)))
        // The other system's way of writing the same thing.
        || path.split(['/', '\\']).any(|part| part == "..");
    if out {
        return Err(problem("manifest", format!("{path} leads out of the connector's folder")));
    }
    Ok(())
}

/// Checks an argument of a manifest command: a path in it (also after `--option=`) stays in the
/// folder, links included.
fn check_argument(folder: &Path, arg: &str) -> Result<(), Problem> {
    let value = if arg.starts_with('-') { arg.split_once('=').map(|(_, v)| v) } else { Some(arg) };
    let Some(value) = value.filter(|v| !v.is_empty()) else { return Ok(()) };
    stays_inside(value)?;
    if folder.join(value).symlink_metadata().is_ok() {
        inside(folder, value)?;
    }
    Ok(())
}

/// The program of a manifest command: a file of the folder, or a name found on PATH.
fn resolve(folder: &Path, program: &str) -> Result<PathBuf, Problem> {
    if program.contains(['/', '\\']) {
        stays_inside(program)?;
        let with_suffix = format!("{program}{}", std::env::consts::EXE_SUFFIX);
        for name in [program, &with_suffix] {
            if folder.join(name).is_file() {
                return inside(folder, name);
            }
        }
        return Err(problem("missingProgram", format!("{program} is not in the connector's folder")));
    }
    find_on_path(program)
        .filter(|p| p.is_absolute())
        .ok_or_else(|| problem("missingProgram", format!("{program} is not installed, or not on PATH")))
}

fn text(p: &Path) -> Result<String, Problem> {
    p.to_str().map(String::from).ok_or_else(|| problem("manifest", "the path has characters it cannot use"))
}

fn sha(path: &Path) -> std::io::Result<String> {
    let mut file = std::fs::File::open(path)?;
    let mut hash = Sha256::new();
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hash.update(&buf[..n]);
    }
    Ok(hex(&hash.finalize()))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn read_manifest(folder: &Path) -> Result<Option<(Manifest, Vec<u8>)>, Problem> {
    let path = folder.join(MANIFEST_FILE);
    if path.symlink_metadata().is_err() {
        return Ok(None);
    }
    let real = inside(folder, MANIFEST_FILE)?;
    let unreadable = |_| problem("manifest", format!("{MANIFEST_FILE} could not be read"));
    let mut bytes = Vec::new();
    std::fs::File::open(real)
        .and_then(|f| f.take(MAX_MANIFEST_BYTES + 1).read_to_end(&mut bytes))
        .map_err(unreadable)?;
    if bytes.len() as u64 > MAX_MANIFEST_BYTES {
        return Err(problem("manifest", format!("{MANIFEST_FILE} is larger than 64 KB")));
    }
    let m = Manifest::parse(&bytes).map_err(|e| problem("manifest", format!("{MANIFEST_FILE}: {e}")))?;
    Ok(Some((m, bytes)))
}

/// The digest of what `launch` runs now. The connector's own files that the command names are
/// part of it; a runtime outside the folder is not.
fn digest(launch: &Launch, manifest: Option<&[u8]>) -> Result<String, Problem> {
    let missing = |p: &str| problem("missingProgram", format!("{p} is no longer there"));
    let (program, args) =
        launch.command.split_first().ok_or_else(|| problem("manifest", "there is no command"))?;
    let mut files = Vec::new();
    let path = Path::new(program);
    // Without a manifest the owner chose the program itself; with one, a program outside the
    // folder is a runtime.
    if launch.folder.as_deref().is_none_or(|f| path.starts_with(f)) {
        files.push((program.clone(), sha(path).map_err(|_| missing(program))?));
    }
    for arg in args {
        let p = launch.dir.join(arg);
        if p.is_file() {
            files.push((arg.clone(), sha(&p).map_err(|_| missing(arg))?));
        }
    }
    let body = json!({
        "v": 1,
        "manifest": manifest.map(|m| hex(&Sha256::digest(m))),
        "dir": launch.dir,
        "command": launch.command,
        "files": files,
    });
    Ok(format!("sha256:{}", hex(&Sha256::digest(body.to_string().as_bytes()))))
}

/// Looks at a folder, or at a program chosen by itself, without starting anything.
pub fn review(path: &Path, args: &[String]) -> Result<Review, Problem> {
    if !path.is_absolute() {
        return Err(problem("manifest", "choose a folder or a program by its full path"));
    }
    let real = canonical(path).map_err(|_| problem("manifest", "there is nothing at that path"))?;
    if real.is_dir() {
        let (manifest, bytes) = read_manifest(&real)?.ok_or_else(|| {
            problem(
                "noManifest",
                format!("this folder has no {MANIFEST_FILE}: choose the connector's program instead"),
            )
        })?;
        return review_folder(real, manifest, &bytes);
    }
    let dir = real.parent().map(Path::to_path_buf).unwrap_or_default();
    // A program that comes with a manifest is reviewed as that connector.
    if args.is_empty()
        && let Some((manifest, bytes)) = read_manifest(&dir)?
        && let Ok(r) = review_folder(dir.clone(), manifest, &bytes)
        && r.command.first().is_some_and(|p| Path::new(p) == real)
    {
        return Ok(r);
    }
    if args.len() > 64 || args.iter().any(|a| a.len() > 4096 || a.chars().any(char::is_control)) {
        return Err(problem("manifest", "at most 64 arguments of 4096 characters, on one line"));
    }
    let command = std::iter::once(text(&real)?).chain(args.iter().cloned()).collect();
    let launch = Launch { command, dir: dir.clone(), folder: None, approved: None };
    Ok(Review {
        digest: digest(&launch, None)?,
        folder: None,
        dir,
        manifest: None,
        command: launch.command,
        needs: Vec::new(),
        install: None,
    })
}

/// The review as it is now; an error when it is no longer what the owner looked at.
pub async fn review_again(shown: &Review) -> Result<Review, Problem> {
    let (path, args) = match &shown.folder {
        Some(folder) => (folder.clone(), Vec::new()),
        None => (
            shown.command.first().map(PathBuf::from).unwrap_or_default(),
            shown.command.iter().skip(1).cloned().collect(),
        ),
    };
    let now = tokio::task::spawn_blocking(move || review(&path, &args))
        .await
        .map_err(|_| problem("manifest", "the connector could not be read"))??;
    if now.digest == shown.digest {
        Ok(now)
    } else {
        Err(problem("needsReview", "The connector changed since you looked at it. Review it again."))
    }
}

fn review_folder(folder: PathBuf, manifest: Manifest, bytes: &[u8]) -> Result<Review, Problem> {
    let (program, args) = manifest.command.split_first().expect("checked by the manifest");
    let needs: Vec<Need> = manifest
        .requires
        .iter()
        .map(|r| {
            for a in &r.version_args {
                check_argument(&folder, a)?;
            }
            Ok(Need {
                name: r.name.clone(),
                min: r.min.clone(),
                url: r.url.clone(),
                path: resolve(&folder, &r.command).ok(),
                version_args: r.version_args.clone(),
            })
        })
        .collect::<Result<_, Problem>>()?;
    for a in args {
        check_argument(&folder, a)?;
    }
    let resolved = resolve(&folder, program).map_err(|e| {
        // Name the runtime as its maker does, with where to get it.
        match manifest.requires.iter().find(|r| &r.command == program) {
            Some(r) if e.code == "missingProgram" => {
                let get = r.url.as_deref().map(|u| format!(" Get it from {u}.")).unwrap_or_default();
                problem("missingRuntime", format!("{} is not installed, or not on PATH.{get}", r.name))
            }
            _ => e,
        }
    })?;
    let command: Vec<String> = std::iter::once(text(&resolved)?).chain(args.iter().cloned()).collect();
    let install = manifest
        .install
        .as_ref()
        .map(|i| {
            stays_inside(&i.creates)?;
            let (program, args) = i.command.split_first().expect("checked by the manifest");
            for a in args {
                check_argument(&folder, a)?;
            }
            let found = resolve(&folder, program).ok();
            let program = found.as_deref().map(text).transpose()?.unwrap_or_else(|| program.clone());
            Ok::<_, Problem>(InstallPlan {
                command: std::iter::once(program).chain(args.iter().cloned()).collect(),
                found: found.is_some(),
                done: installed(&folder, &i.creates),
            })
        })
        .transpose()?;
    let launch = Launch { command, dir: folder.clone(), folder: Some(folder.clone()), approved: None };
    Ok(Review {
        digest: digest(&launch, Some(bytes))?,
        folder: Some(folder.clone()),
        dir: folder,
        manifest: Some(manifest),
        command: launch.command,
        needs,
        install,
    })
}

fn installed(folder: &Path, creates: &str) -> bool {
    inside(folder, creates).is_ok()
}

impl Review {
    /// How the conformance suite runs it: with invented settings, never the owner's.
    pub fn external(&self) -> relay_conformance::External {
        let settings = self.manifest.iter().flat_map(|m| m.settings.iter());
        relay_conformance::External {
            command: self.command.clone(),
            dir: self.dir.clone(),
            settings: settings
                .filter(|s| s.required || s.default.is_some())
                .map(|s| (s.key.clone(), s.sample()))
                .collect(),
            ..Default::default()
        }
    }

    /// The invented sender its fixtures use.
    pub fn check_sender(&self) -> Option<String> {
        self.manifest.as_ref()?.check.as_ref().map(|c| c.sender.clone())
    }

    pub fn launch(&self) -> Launch {
        Launch {
            command: self.command.clone(),
            dir: self.dir.clone(),
            folder: self.folder.clone(),
            approved: Some(self.digest.clone()),
        }
    }
}

impl Launch {
    /// Checks that what would run is what the owner approved, and that it can start. Runs
    /// before every start, restarts after a crash included. Returns the approved manifest.
    pub fn verify(&self) -> Result<Option<Manifest>, Problem> {
        let manifest = self.approved()?;
        if let (Some(folder), Some(i)) = (&self.folder, manifest.as_ref().and_then(|m| m.install.as_ref()))
            && !installed(folder, &i.creates)
        {
            return Err(problem("dependencies", "The connector's dependencies are not installed."));
        }
        Ok(manifest)
    }

    /// The manifest, when the approval still holds (`None` for a connector without one).
    pub fn approved(&self) -> Result<Option<Manifest>, Problem> {
        let Some(approved) = &self.approved else { return Ok(None) };
        let changed = || {
            problem(
                "needsReview",
                "The connector changed since you approved it. Review it before it runs again.",
            )
        };
        let read = match &self.folder {
            Some(folder) => {
                // The folder itself must still be the real one, not a link put in its place.
                let real = canonical(folder)
                    .map_err(|_| problem("missingFolder", "The connector's folder is no longer there."))?;
                if &real != folder {
                    return Err(changed());
                }
                Some(read_manifest(folder).map_err(|_| changed())?.ok_or_else(changed)?)
            }
            None => None,
        };
        let program = self.command.first().map(String::as_str).unwrap_or_default();
        if !Path::new(program).is_absolute() {
            return Err(changed());
        }
        if !Path::new(program).is_file() {
            return Err(problem(
                "missingProgram",
                "The program that runs this connector is no longer where it was. Review the connector to find it again.",
            ));
        }
        let now = digest(self, read.as_ref().map(|(_, b)| b.as_slice())).map_err(|_| changed())?;
        if &now != approved {
            return Err(changed());
        }
        Ok(read.map(|(m, _)| m))
    }
}

/// The reviews shown lately and the manifests of the connectors that run, so that a panel
/// asking every few seconds does not read their files each time.
#[derive(Default)]
pub(crate) struct Reviews {
    shown: Mutex<Vec<Review>>,
    manifests: Mutex<HashMap<String, (Launch, Instant, Approved)>>,
}

type Approved = Result<Option<Manifest>, Problem>;

const SHOWN: usize = 8;
const FRESH: Duration = Duration::from_secs(5);

impl Reviews {
    pub fn keep(&self, r: &Review) {
        if let Ok(mut l) = self.shown.lock() {
            l.retain(|k| k.digest != r.digest);
            l.push(r.clone());
            if l.len() > SHOWN {
                l.remove(0);
            }
        }
    }

    pub fn get(&self, digest: &str) -> Option<Review> {
        self.shown.lock().ok()?.iter().find(|r| r.digest == digest).cloned()
    }

    /// The manifest of a configured connector, while its approval holds.
    pub async fn manifest(&self, id: &str, launch: Launch) -> Approved {
        if let Ok(m) = self.manifests.lock()
            && let Some((l, at, found)) = m.get(id)
            && *l == launch
            && at.elapsed() < FRESH
        {
            return found.clone();
        }
        let read = launch.clone();
        let found = tokio::task::spawn_blocking(move || read.approved())
            .await
            .unwrap_or_else(|_| Err(problem("manifest", "the connector could not be read")));
        if let Ok(mut m) = self.manifests.lock() {
            m.insert(id.to_string(), (launch, Instant::now(), found.clone()));
        }
        found
    }

    /// Reads the manifests again at the next question.
    pub fn forget(&self) {
        if let Ok(mut m) = self.manifests.lock() {
            m.clear();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Folder(PathBuf);

    impl Folder {
        fn new(name: &str, manifest: serde_json::Value) -> Self {
            let dir = std::env::temp_dir().join(format!("relay custom {name} & co {}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(dir.join("src")).unwrap();
            std::fs::write(dir.join("src/main.js"), "1").unwrap();
            std::fs::write(dir.join("tool.exe"), "v1").unwrap();
            let f = Self(canonical(&dir).unwrap());
            f.manifest(manifest);
            f
        }
        fn manifest(&self, patch: serde_json::Value) {
            let mut m = json!({"manifestVersion": 1, "id": "x", "name": "X", "channel": "x",
                "command": ["./tool.exe", "src/main.js"]});
            for (k, v) in patch.as_object().unwrap() {
                m[k] = v.clone();
            }
            std::fs::write(self.0.join(MANIFEST_FILE), m.to_string()).unwrap();
        }
    }

    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn an_approval_holds_until_the_manifest_the_command_or_the_program_changes() {
        let f = Folder::new("approve", json!({}));
        let launch = review(&f.0, &[]).unwrap().launch();
        assert!(Path::new(&launch.command[0]).is_absolute());
        launch.verify().unwrap();
        // Another file of the folder is not part of the approval.
        std::fs::write(f.0.join("src/other.js"), "2").unwrap();
        launch.verify().unwrap();
        let refused = |l: &Launch| assert_eq!(l.verify().unwrap_err().code, "needsReview");
        std::fs::write(f.0.join("tool.exe"), "v2").unwrap();
        refused(&launch);
        std::fs::write(f.0.join("tool.exe"), "v1").unwrap();
        launch.verify().unwrap();
        std::fs::write(f.0.join("src/main.js"), "changed").unwrap();
        refused(&launch);
        std::fs::write(f.0.join("src/main.js"), "1").unwrap();
        f.manifest(json!({"name": "Y"}));
        refused(&launch);
        f.manifest(json!({}));
        let mut other = launch.clone();
        other.command.push("--extra".into());
        refused(&other);
        std::fs::remove_file(f.0.join("tool.exe")).unwrap();
        assert_eq!(launch.verify().unwrap_err().code, "missingProgram");
    }

    #[test]
    fn a_runtime_is_pinned_by_path_and_may_update_in_place() {
        let f = Folder::new("runtime", json!({}));
        let runtime = Folder::new("node", json!({}));
        let mut r = review(&f.0, &[]).unwrap().launch();
        r.command[0] = runtime.0.join("tool.exe").to_string_lossy().into_owned();
        let bytes = std::fs::read(f.0.join(MANIFEST_FILE)).unwrap();
        r.approved = Some(digest(&r, Some(&bytes)).unwrap());
        std::fs::write(runtime.0.join("tool.exe"), "a newer node").unwrap();
        r.verify().unwrap();
    }

    #[test]
    fn a_program_chosen_by_itself_is_part_of_the_approval() {
        let f = Folder::new("program", json!({}));
        let program = f.0.join("tool.exe");
        std::fs::remove_file(f.0.join(MANIFEST_FILE)).unwrap();
        assert_eq!(review(&f.0, &[]).unwrap_err().code, "noManifest");
        let r = review(&program, &["--flag".into(), "a b".into()]).unwrap();
        assert!(r.manifest.is_none());
        let launch = r.launch();
        launch.verify().unwrap();
        std::fs::write(&program, "replaced").unwrap();
        assert_eq!(launch.verify().unwrap_err().code, "needsReview");
    }

    #[test]
    fn nothing_leads_out_of_the_folder() {
        for command in [
            json!(["../tool.exe"]),
            json!(["./src/../../tool.exe"]),
            json!(["./tool.exe", "../secret.js"]),
            json!(["./tool.exe", "--config=../../x"]),
            json!(["./tool.exe", "..\\secret.js"]),
            json!(["./tool.exe", "/etc/passwd"]),
        ] {
            let f = Folder::new("escape", json!({ "command": command }));
            assert_eq!(review(&f.0, &[]).unwrap_err().code, "manifest", "{command}");
        }
        let f = Folder::new("creates", json!({"install": {"command": ["./tool.exe"], "creates": "../x"}}));
        assert_eq!(review(&f.0, &[]).unwrap_err().code, "manifest");
    }

    #[cfg(unix)]
    #[test]
    fn links_out_of_the_folder_are_refused() {
        let f = Folder::new("links", json!({"command": ["./tool.exe", "linked.js"]}));
        std::os::unix::fs::symlink("/etc/hosts", f.0.join("linked.js")).unwrap();
        assert_eq!(review(&f.0, &[]).unwrap_err().code, "manifest");
        let f = Folder::new("link-program", json!({"command": ["./sh"]}));
        std::os::unix::fs::symlink("/bin/sh", f.0.join("sh")).unwrap();
        assert_eq!(review(&f.0, &[]).unwrap_err().code, "manifest");
    }

    #[test]
    fn missing_dependencies_and_runtimes_have_their_own_reason() {
        let f = Folder::new(
            "deps",
            json!({"install": {"command": ["./tool.exe", "install"], "creates": "node_modules"}}),
        );
        let r = review(&f.0, &[]).unwrap();
        assert!(!r.install.as_ref().unwrap().done);
        assert_eq!(r.launch().verify().unwrap_err().code, "dependencies");
        std::fs::create_dir(f.0.join("node_modules")).unwrap();
        r.launch().verify().unwrap();
        f.manifest(json!({"command": ["no-such-runtime-x"],
            "requires": [{"name": "Runtime X", "command": "no-such-runtime-x", "url": "https://example.com"}]}));
        let e = review(&f.0, &[]).unwrap_err();
        assert_eq!(e.code, "missingRuntime");
        assert!(
            e.message.contains("Runtime X") && e.message.contains("https://example.com"),
            "{}",
            e.message
        );
    }
}
