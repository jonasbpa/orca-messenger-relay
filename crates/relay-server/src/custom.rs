//! Connectors of the owner's own: reading a connector folder, resolving what it would run, and
//! the approval that ties a connector to exactly that.
//!
//! Looking at a folder starts nothing: the manifest is read and programs are only looked up.
//! What the owner approves is a [`Review`]; its digest covers the manifest, the resolved
//! program and arguments, and the connector's own files the command starts with
//! ([`Watched`]). The digest is kept in `relay.toml` (`approved`) and computed again before
//! every start, so a change in any of them is never run without asking. Other code in the folder
//! and installed packages are not covered, and the review says so. The runtime (`node`) is pinned
//! by its path, not its content: updating it in place asks nothing.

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
    pub watched: Watched,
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
    if value.get(..5).is_some_and(|s| s.eq_ignore_ascii_case("file:")) {
        return Err(problem(
            "manifest",
            format!("{value}: name the file by its path in the folder, not as a URL"),
        ));
    }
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

/// What a file the command starts with may be called when an argument leaves out its extension.
const CODE: [&str; 20] = [
    "js", "mjs", "cjs", "ts", "mts", "cts", "json", "node", "wasm", "py", "pyw", "rb", "php", "lua", "sh",
    "ps1", "cmd", "bat", "exe", "jar",
];

/// The most of a `package.json` that is read for its `main`.
const MAX_PACKAGE_BYTES: u64 = 1024 * 1024;

/// The files an approval watches; see [`watched_files`].
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Watched {
    /// Relative to the folder it runs in, with `/`; a full path when it is elsewhere.
    pub files: Vec<String>,
    /// Whether one of them is code the command starts with. `false` for commands such as
    /// `npm start`, which say nowhere which file runs.
    pub entry: bool,
}

/// The parts of an argument that may name a file: all of it, what follows `=`, and what is
/// attached to a short option (`-r./entry.js`).
fn named(arg: &str) -> impl Iterator<Item = &str> {
    let whole = (!arg.starts_with('-')).then_some(arg);
    let value = arg.split_once('=').map(|(_, v)| v);
    let attached = (arg.starts_with('-') && !arg.starts_with("--")).then(|| arg.get(2..)).flatten();
    [whole, value, attached].into_iter().flatten().filter(|v| !v.is_empty())
}

/// The files a program would load for `path`, as runtimes look them up: the file itself, the file
/// without its extension, or the entry of a folder. `main` is off for what a `package.json` names,
/// so that one cannot lead to the next.
fn load(path: &Path, main: bool, out: &mut Vec<PathBuf>) {
    if path.is_file() {
        out.push(path.to_path_buf());
        return;
    }
    let add = |base: &Path, name: &str, out: &mut Vec<PathBuf>| {
        out.extend(CODE.iter().map(|ext| base.join(format!("{name}.{ext}"))).filter(|p| p.is_file()));
    };
    if let (Some(base), Some(name)) = (path.parent(), path.file_name().and_then(|n| n.to_str())) {
        add(base, name, out);
    }
    if !path.is_dir() {
        return;
    }
    for name in ["index", "__main__", "__init__"] {
        add(path, name, out);
    }
    let package = path.join("package.json");
    if main && package.is_file() {
        let mut bytes = Vec::new();
        let read =
            std::fs::File::open(&package).and_then(|f| f.take(MAX_PACKAGE_BYTES).read_to_end(&mut bytes));
        let json = read.ok().and_then(|_| serde_json::from_slice::<serde_json::Value>(&bytes).ok());
        if let Some(entry) = json.as_ref().and_then(|j| j["main"].as_str()).filter(|m| !m.is_empty()) {
            load(&path.join(entry), false, out);
        }
        out.push(package);
    }
}

/// The connector's own files the command starts with: the program, unless it is a runtime outside
/// the folder; the files its arguments name; and the folder's `package.json`, which decides how
/// they load. What those files import, and installed packages, are not among them.
fn watched_files(launch: &Launch) -> Result<Vec<PathBuf>, Problem> {
    let (program, args) =
        launch.command.split_first().ok_or_else(|| problem("manifest", "there is no command"))?;
    let mut found = Vec::new();
    let program = Path::new(program);
    // Without a manifest the owner chose the program itself; with one, a program outside the
    // folder is a runtime.
    if launch.folder.as_deref().is_none_or(|f| program.starts_with(f)) {
        found.push(program.to_path_buf());
    }
    if let Some(package) = launch.folder.as_ref().map(|f| f.join("package.json")).filter(|p| p.is_file()) {
        found.push(package);
    }
    for value in args.iter().flat_map(|a| named(a)) {
        load(&launch.dir.join(value), true, &mut found);
    }
    let mut files = Vec::new();
    for path in found {
        let real = canonical(&path)
            .map_err(|_| problem("missingProgram", format!("{} is no longer there", path.display())))?;
        if launch.folder.as_ref().is_some_and(|f| !real.starts_with(f)) {
            return Err(problem(
                "manifest",
                format!("{} leads out of the connector's folder", path.display()),
            ));
        }
        files.push(real);
    }
    files.sort();
    files.dedup();
    Ok(files)
}

/// The digest of what `launch` runs now, and the files it covers.
fn fingerprint(launch: &Launch, manifest: Option<&[u8]>) -> Result<(String, Watched), Problem> {
    let mut hashes = Vec::new();
    let mut watched = Watched { files: Vec::new(), entry: false };
    if manifest.is_some() {
        watched.files.push(MANIFEST_FILE.into());
    }
    for path in watched_files(launch)? {
        let hash = sha(&path)
            .map_err(|_| problem("missingProgram", format!("{} could not be read", path.display())))?;
        // Data such as a JSON file does not say which code runs.
        watched.entry |= match path.extension().and_then(|e| e.to_str()).map(str::to_ascii_lowercase) {
            Some(ext) => ext == "dll" || (ext != "json" && CODE.contains(&ext.as_str())),
            None => true,
        } || launch.folder.is_none();
        let shown = path.strip_prefix(&launch.dir).unwrap_or(&path).to_string_lossy().replace('\\', "/");
        watched.files.push(shown);
        hashes.push((path, hash));
    }
    let body = json!({
        "v": 2,
        "manifest": manifest.map(|m| hex(&Sha256::digest(m))),
        "dir": launch.dir,
        "command": launch.command,
        "files": hashes,
    });
    Ok((format!("sha256:{}", hex(&Sha256::digest(body.to_string().as_bytes()))), watched))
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
    let (digest, watched) = fingerprint(&launch, None)?;
    Ok(Review {
        digest,
        watched,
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
    let (digest, watched) = fingerprint(&launch, Some(bytes))?;
    Ok(Review {
        digest,
        watched,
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
        let (now, _) = fingerprint(self, read.as_ref().map(|(_, b)| b.as_slice())).map_err(|_| changed())?;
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

    /// Reviews a folder whose command is a runtime outside it, as `node` is.
    fn with_runtime(f: &Folder, args: &[&str]) -> Review {
        let mut launch = review(&f.0, &[]).unwrap().launch();
        let runtime = std::env::current_exe().unwrap().to_string_lossy().into_owned();
        launch.command = std::iter::once(runtime).chain(args.iter().map(|a| a.to_string())).collect();
        let bytes = std::fs::read(f.0.join(MANIFEST_FILE)).unwrap();
        let (digest, watched) = fingerprint(&launch, Some(&bytes)).unwrap();
        Review { digest, watched, command: launch.command, ..review(&f.0, &[]).unwrap() }
    }

    #[test]
    fn the_files_a_command_starts_with_are_watched_however_it_names_them() {
        let cases: [(&[&str], &[&str]); 9] = [
            (&["src/main.js"], &["src/main.js"]),
            (&["entry"], &["entry.mjs"]),
            (&["--import=./entry.mjs", "src/main.js"], &["entry.mjs", "src/main.js"]),
            (&["--import", "./entry.mjs", "src/main"], &["entry.mjs", "src/main.js"]),
            (&["-r./entry.mjs", "src/main.js"], &["entry.mjs", "src/main.js"]),
            (&["."], &["lib/start.js"]),
            (&["pkg"], &["pkg/index.js", "pkg/package.json"]),
            (&["-m", "planes"], &["planes/__init__.py", "planes/__main__.py"]),
            (&["-mplanes"], &["planes/__init__.py", "planes/__main__.py"]),
        ];
        for (i, (args, expected)) in cases.into_iter().enumerate() {
            let f = Folder::new(&format!("watched {i}"), json!({}));
            for dir in ["lib", "pkg", "planes", "node_modules/dep"] {
                std::fs::create_dir_all(f.0.join(dir)).unwrap();
            }
            for (file, text) in [
                ("package.json", r#"{"main": "./lib/start"}"#),
                ("pkg/package.json", "{}"),
                ("entry.mjs", "1"),
                ("lib/start.js", "1"),
                ("pkg/index.js", "1"),
                ("planes/__init__.py", "1"),
                ("planes/__main__.py", "1"),
                ("src/other.js", "1"),
                ("node_modules/dep/index.js", "1"),
            ] {
                std::fs::write(f.0.join(file), text).unwrap();
            }
            let r = with_runtime(&f, args);
            let mut all = vec![MANIFEST_FILE, "package.json"];
            all.extend(expected);
            let mut files = r.watched.files.clone();
            all.sort_unstable();
            files.sort_unstable();
            assert_eq!(files, all, "{args:?}");
            assert!(r.watched.entry, "{args:?}");
            let launch = r.launch();
            launch.verify().unwrap();
            // Other code in the folder and installed packages do not ask again.
            std::fs::write(f.0.join("src/other.js"), "2").unwrap();
            std::fs::write(f.0.join("node_modules/dep/index.js"), "2").unwrap();
            launch.verify().unwrap();
            for file in &r.watched.files {
                let path = f.0.join(file);
                let before = std::fs::read(&path).unwrap();
                std::fs::write(&path, [before.as_slice(), b" "].concat()).unwrap();
                assert_eq!(launch.verify().unwrap_err().code, "needsReview", "{args:?}: {file}");
                std::fs::write(&path, before).unwrap();
                launch.verify().unwrap();
            }
        }
    }

    #[test]
    fn a_new_file_that_would_load_instead_asks_again() {
        let f = Folder::new("instead", json!({}));
        let launch = with_runtime(&f, &["src/main"]).launch();
        launch.verify().unwrap();
        std::fs::write(f.0.join("src/main.cjs"), "other").unwrap();
        assert_eq!(launch.verify().unwrap_err().code, "needsReview");
    }

    #[test]
    fn a_review_says_when_the_command_names_no_code() {
        let f = Folder::new("no entry", json!({}));
        std::fs::write(f.0.join("package.json"), r#"{"scripts": {"start": "node src/main.js"}}"#).unwrap();
        std::fs::write(f.0.join("config.json"), "{}").unwrap();
        assert!(!with_runtime(&f, &["start"]).watched.entry);
        assert!(!with_runtime(&f, &["start", "--config=config.json"]).watched.entry);
        // The program itself is code, in the folder or chosen alone.
        assert!(review(&f.0, &[]).unwrap().watched.entry);
        assert!(review(&f.0.join("tool.exe"), &["--flag".into()]).unwrap().watched.entry);
        let shown = serde_json::to_value(with_runtime(&f, &["start"])).unwrap();
        assert_eq!(shown["watched"], json!({"files": [MANIFEST_FILE, "package.json"], "entry": false}));
    }

    #[test]
    fn a_runtime_is_pinned_by_path_and_may_update_in_place() {
        let f = Folder::new("runtime", json!({}));
        let runtime = Folder::new("node", json!({}));
        let mut r = review(&f.0, &[]).unwrap().launch();
        r.command[0] = runtime.0.join("tool.exe").to_string_lossy().into_owned();
        let bytes = std::fs::read(f.0.join(MANIFEST_FILE)).unwrap();
        r.approved = Some(fingerprint(&r, Some(&bytes)).unwrap().0);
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
            json!(["./tool.exe", "--import=file:///etc/passwd"]),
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
        // Also when only its lookup leads there.
        let f = Folder::new("link-lookup", json!({"command": ["./tool.exe", "linked"]}));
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
