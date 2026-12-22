//! Work the owner starts while adding a connector: installing its dependencies and the quick
//! check. One at a time, with a time limit, and cancelled together with every process it
//! started. Both run only what the owner reviewed (see `custom.rs`).

use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use relay_conformance::{External, Report, Target};
use relay_connector::Problem;
use serde::Serialize;
use tokio::io::{AsyncBufReadExt, AsyncRead, BufReader};
use tokio::sync::watch;
use tracing::info;

use crate::custom::{Review, review_again};
use crate::process::{kill_tree, own_group, without_secrets};

const INSTALL_LIMIT: Duration = Duration::from_secs(10 * 60);
const CHECK_LIMIT: Duration = Duration::from_secs(3 * 60);
const VERSION_LIMIT: Duration = Duration::from_secs(20);
/// Lines of output kept.
const TAIL: usize = 60;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Kind {
    Install,
    Check,
}

/// A job as the API shows it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct View {
    pub id: String,
    pub kind: Kind,
    /// The digest of the review it belongs to.
    pub review: String,
    /// `running`, `done`, `failed` or `cancelled`.
    pub state: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub problem: Option<Problem>,
    /// The last lines the program wrote (untrusted).
    pub output: Vec<String>,
    /// The failed checks, and how many ran.
    pub failed: Vec<relay_conformance::Check>,
    pub checks: usize,
}

struct Job {
    view: Mutex<View>,
    cancel: watch::Sender<bool>,
}

impl Job {
    fn line(&self, line: &str) {
        let line: String = line.trim_end().chars().filter(|c| !c.is_control()).take(300).collect();
        if let (false, Ok(mut v)) = (line.is_empty(), self.view.lock()) {
            if v.output.len() >= TAIL {
                v.output.remove(0);
            }
            v.output.push(line);
        }
    }

    fn end(&self, result: Result<(), Problem>) {
        if let Ok(mut v) = self.view.lock() {
            match result {
                Ok(()) => v.state = "done",
                Err(p) => {
                    v.state = if p.code == "cancelled" { "cancelled" } else { "failed" };
                    v.problem = Some(p);
                }
            }
        }
    }
}

/// The current job (or the last one).
#[derive(Default)]
pub struct Jobs {
    current: Mutex<Option<Arc<Job>>>,
    count: AtomicU64,
}

fn view(job: &Job) -> Option<View> {
    job.view.lock().ok().map(|v| v.clone())
}

impl Jobs {
    /// Starts a job; `None` while another one runs.
    pub fn start(&self, kind: Kind, review: Review) -> Option<View> {
        let mut current = self.current.lock().ok()?;
        if current.as_ref().and_then(|j| view(j)).is_some_and(|v| v.state == "running") {
            return None;
        }
        let id = format!("job-{}", self.count.fetch_add(1, Ordering::SeqCst) + 1);
        let job = Arc::new(Job {
            view: Mutex::new(View {
                id,
                kind,
                review: review.digest.clone(),
                state: "running",
                problem: None,
                output: Vec::new(),
                failed: Vec::new(),
                checks: 0,
            }),
            cancel: watch::channel(false).0,
        });
        *current = Some(job.clone());
        let shown = view(&job);
        tokio::spawn(async move {
            let result = match kind {
                Kind::Install => install(&job, &review).await,
                Kind::Check => check(&job, &review).await,
            };
            info!("connector {kind:?}: {}", if result.is_ok() { "done" } else { "did not finish" });
            job.end(result);
        });
        shown
    }

    fn job(&self, id: &str) -> Option<Arc<Job>> {
        let job = self.current.lock().ok()?.clone()?;
        (view(&job)?.id == id).then_some(job)
    }

    pub fn get(&self, id: &str) -> Option<View> {
        view(&*self.job(id)?)
    }

    /// Asks a job to stop; it shows `cancelled` once its processes are gone.
    pub fn cancel(&self, id: &str) -> Option<View> {
        let job = self.job(id)?;
        job.cancel.send_replace(true);
        view(&job)
    }

    /// Cancels what runs and waits until its processes are gone (the relay stops).
    pub async fn stop(&self) {
        let job = self.current.lock().ok().and_then(|j| j.clone());
        let Some(job) = job else { return };
        job.cancel.send_replace(true);
        for _ in 0..120 {
            if view(&job).is_none_or(|v| v.state != "running") {
                return;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }
}

/// How a wait ended early.
fn ended(cancelled: bool, limit: Duration) -> Problem {
    if cancelled {
        Problem::new("cancelled", "Cancelled.")
    } else {
        Problem::new("timeout", format!("Stopped after {} seconds.", limit.as_secs()))
    }
}

async fn cancelled(job: &Job) {
    let mut rx = job.cancel.subscribe();
    let _ = rx.wait_for(|c| *c).await;
}

async fn copy_lines(from: impl AsyncRead + Unpin, job: Arc<Job>) {
    let mut lines = BufReader::new(from).split(b'\n');
    while let Ok(Some(line)) = lines.next_segment().await {
        job.line(&String::from_utf8_lossy(&line));
    }
}

/// Runs a program to its end; its output goes to the job. Whatever it started ends with it when
/// it is cancelled or takes too long.
async fn run(
    job: &Arc<Job>,
    command: &[String],
    dir: &std::path::Path,
    limit: Duration,
) -> Result<std::process::ExitStatus, Problem> {
    let (program, args) = command.split_first().ok_or_else(|| Problem::new("manifest", "no command"))?;
    let mut cmd = tokio::process::Command::new(program);
    cmd.args(args)
        .current_dir(dir)
        .env("CI", "1")
        .env("NO_COLOR", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    without_secrets(&mut cmd);
    own_group(&mut cmd);
    let mut child =
        cmd.spawn().map_err(|e| Problem::new("missingProgram", format!("Could not start it: {e}")))?;
    let mut readers = Vec::new();
    if let Some(out) = child.stdout.take() {
        readers.push(tokio::spawn(copy_lines(out, job.clone())));
    }
    if let Some(err) = child.stderr.take() {
        readers.push(tokio::spawn(copy_lines(err, job.clone())));
    }
    let early = tokio::select! {
        status = child.wait() => {
            // A program left behind in the background may hold the pipes open.
            for r in readers {
                let _ = tokio::time::timeout(Duration::from_secs(2), r).await;
            }
            return status.map_err(|e| Problem::new("crashed", e.to_string()));
        }
        () = cancelled(job) => true,
        () = tokio::time::sleep(limit) => false,
    };
    if let Some(pid) = child.id() {
        kill_tree(pid).await;
    }
    let _ = child.kill().await;
    Err(ended(early, limit))
}

async fn install(job: &Arc<Job>, review: &Review) -> Result<(), Problem> {
    let plan = review
        .install
        .as_ref()
        .ok_or_else(|| Problem::new("manifest", "This connector has nothing to install."))?;
    if !plan.found {
        let name = plan.command.first().map(String::as_str).unwrap_or_default();
        return Err(Problem::new("missingRuntime", format!("{name} is not installed, or not on PATH.")));
    }
    let status = run(job, &plan.command, &review.dir, INSTALL_LIMIT).await?;
    if !status.success() {
        let code = status.code().map(|c| format!(" (exit code {c})")).unwrap_or_default();
        return Err(Problem::new("install", format!("The install did not finish{code}.")));
    }
    match review_again(review).await?.install {
        Some(i) if !i.done => {
            Err(Problem::new("install", "The install finished but did not make what the connector needs."))
        }
        _ => Ok(()),
    }
}

/// `v24.20.0` as numbers; the first number run in the text.
fn version_of(text: &str) -> Option<Vec<u32>> {
    let start = text.find(|c: char| c.is_ascii_digit())?;
    let v: String = text[start..].chars().take_while(|c| c.is_ascii_digit() || *c == '.').collect();
    v.split('.').filter(|p| !p.is_empty()).map(|p| p.parse().ok()).collect()
}

fn older(found: &[u32], min: &str) -> bool {
    let min: Vec<u32> = min.split('.').filter_map(|p| p.parse().ok()).collect();
    for (i, want) in min.iter().enumerate() {
        let have = found.get(i).copied().unwrap_or(0);
        if have != *want {
            return have < *want;
        }
    }
    false
}

async fn check(job: &Arc<Job>, review: &Review) -> Result<(), Problem> {
    let review = review_again(review).await?;
    for need in &review.needs {
        let get = need.url.as_deref().map(|u| format!(" Get it from {u}.")).unwrap_or_default();
        let Some(path) = &need.path else {
            return Err(Problem::new(
                "missingRuntime",
                format!("{} is not installed, or not on PATH.{get}", need.name),
            ));
        };
        let Some(min) = need.min.as_deref().filter(|_| !need.version_args.is_empty()) else { continue };
        let command: Vec<String> = std::iter::once(path.to_string_lossy().into_owned())
            .chain(need.version_args.iter().cloned())
            .collect();
        run(job, &command, &review.dir, VERSION_LIMIT).await?;
        let said = view(job).and_then(|v| v.output.last().cloned()).unwrap_or_default();
        if let Some(found) = version_of(&said).filter(|v| older(v, min)) {
            let found: Vec<String> = found.iter().map(u32::to_string).collect();
            return Err(Problem::new(
                "oldRuntime",
                format!("{} {min} or newer is needed; {} is installed.{get}", need.name, found.join(".")),
            ));
        }
    }
    if review.install.as_ref().is_some_and(|i| !i.done) {
        return Err(Problem::new("dependencies", "Install the connector's dependencies first."));
    }
    let external = review.external();
    let suite = relay_conformance::run(
        Target::External(external.clone()),
        review.check_sender().into_iter().collect(),
    );
    let early = tokio::select! {
        report = suite => {
            return verdict(job, &external, report);
        }
        () = cancelled(job) => true,
        () = tokio::time::sleep(CHECK_LIMIT) => false,
    };
    // The suite was dropped: its connector is told to end with it, and what that started too.
    let pid = external.process.lock().ok().and_then(|p| *p);
    if let Some(pid) = pid {
        kill_tree(pid).await;
    }
    Err(ended(early, CHECK_LIMIT))
}

fn verdict(job: &Job, external: &External, report: Report) -> Result<(), Problem> {
    let log = external.log.lock().map(|l| l.clone()).unwrap_or_default();
    for line in &log {
        job.line(line);
    }
    let failed: Vec<_> = report.checks.iter().filter(|c| !c.passed).cloned().collect();
    if let Ok(mut v) = job.view.lock() {
        v.checks = report.checks.len();
        v.failed = failed.iter().take(20).cloned().collect();
    }
    if failed.is_empty() {
        return Ok(());
    }
    // One that never got through the handshake did not fail a check: it did not run.
    if report.connector.is_none() {
        let mut p = Problem::new("crashed", "The connector stopped while starting.");
        p.detail = log.into_iter().fold(None, |kept, l| Some(crate::stdio::telling_line(kept, l)));
        return Err(p);
    }
    // Nothing else counts when the two speak different versions, and it could not connect.
    if failed.iter().any(|c| c.name == relay_conformance::NEGOTIATES) {
        return Err(Problem::new(
            "protocol",
            format!(
                "The connector speaks another version of the protocol. This relay speaks {}.",
                relay_connector::PROTOCOL_VERSION
            ),
        ));
    }
    let n = failed.len();
    Err(Problem::new(
        "conformance",
        format!("{n} of {} checks failed, so messages may get lost.", report.checks.len()),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versions_compare_by_number() {
        assert_eq!(version_of("v24.20.0"), Some(vec![24, 20, 0]));
        assert_eq!(version_of("Python 3.9"), Some(vec![3, 9]));
        assert_eq!(version_of("none"), None);
        assert!(older(&[22, 9], "24"));
        assert!(older(&[24, 0, 9], "24.1"));
        assert!(!older(&[24, 10], "24.9"));
        assert!(!older(&[24], "24"));
    }
}
