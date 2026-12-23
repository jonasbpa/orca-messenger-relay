//! Local speech-to-text: ffmpeg converts the voice note to 16 kHz mono WAV, whisper.cpp
//! transcribes it. Both run as child processes without the relay's secrets.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use tokio::process::Command;
use tracing::{info, warn};

use crate::config::TranscriptionConfig;
use crate::process::{PickedBin, find_on_path, pick_bin, without_secrets};

const CONVERT_TIMEOUT: Duration = Duration::from_secs(60);
const WHISPER_TIMEOUT: Duration = Duration::from_secs(5 * 60);
#[cfg(target_os = "linux")]
const MEMORY_RESERVE: u64 = 512 * 1024 * 1024;

#[cfg(target_os = "linux")]
fn usable_memory() -> Option<u64> {
    let info = std::fs::read_to_string("/proc/meminfo").ok()?;
    let kb: u64 = info
        .lines()
        .find_map(|line| line.strip_prefix("MemAvailable:"))?
        .split_whitespace()
        .next()?
        .parse()
        .ok()?;
    let mut bytes = kb.saturating_mul(1024);
    // Cgroup v2 limits may be inherited. The process can be in a nested service or container.
    if let Ok(groups) = std::fs::read_to_string("/proc/self/cgroup")
        && let Some(relative) = groups.lines().find_map(|line| line.strip_prefix("0::/"))
    {
        let root = Path::new("/sys/fs/cgroup");
        let directory = root.join(relative);
        for dir in directory.ancestors().take_while(|dir| dir.starts_with(root)) {
            let amount = |file| std::fs::read_to_string(dir.join(file)).ok()?.trim().parse::<u64>().ok();
            if let (Some(limit), Some(used)) = (amount("memory.max"), amount("memory.current")) {
                bytes = bytes.min(limit.saturating_sub(used));
            }
        }
    }
    Some(bytes.saturating_sub(MEMORY_RESERVE))
}

#[cfg(not(target_os = "linux"))]
fn usable_memory() -> Option<u64> {
    None
}

/// Whisper.cpp GGML files use this little-endian magic. Never load the whole model to check it.
pub(crate) fn validate_model(path: &Path) -> Result<(), String> {
    use std::io::Read as _;
    let mut file = std::fs::File::open(path).map_err(|_| "The Whisper model could not be opened")?;
    let mut header = [0; 4];
    file.read_exact(&mut header).map_err(|_| "The Whisper model header could not be read")?;
    if header != 0x6767_6d6c_u32.to_le_bytes() {
        return Err("Choose a Whisper.cpp GGML model file".into());
    }
    Ok(())
}

#[derive(Debug, Default)]
struct Tools {
    ffmpeg: Option<PathBuf>,
    whisper: Option<PathBuf>,
    /// Why transcription cannot run, when it cannot.
    problem: Option<String>,
    notes: Vec<String>,
}

pub struct Transcriber {
    config: TranscriptionConfig,
    work_dir: PathBuf,
    inference: tokio::sync::Semaphore,
    /// Shared with the other bots of the relay, when there are any.
    turns: Option<Arc<tokio::sync::Semaphore>>,
}

/// Outcome of one transcription.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Transcript {
    pub text: Option<String>,
    pub error: Option<String>,
}

struct ConvertedAudio(PathBuf);

impl Drop for ConvertedAudio {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

impl Transcriber {
    pub fn new(config: TranscriptionConfig, work_dir: PathBuf) -> Self {
        Self { config, work_dir, inference: tokio::sync::Semaphore::new(1), turns: None }
    }

    /// Runs one transcription at a time together with whoever holds the same `turns`.
    pub(crate) fn taking_turns(mut self, turns: Option<Arc<tokio::sync::Semaphore>>) -> Self {
        self.turns = turns;
        self
    }

    /// Logs whether transcription is usable (at start).
    pub fn report(&self) {
        if !self.config.enabled() {
            info!("transcription is off");
            return;
        }
        let tools = self.tools();
        for note in &tools.notes {
            warn!("{note}");
        }
        match (&tools.problem, &tools.ffmpeg, &tools.whisper) {
            (Some(p), _, _) => warn!(
                "voice notes will NOT be transcribed: {p} (they are forwarded with the audio file and mediaError)"
            ),
            (None, Some(f), Some(w)) => {
                info!("transcription ready (ffmpeg: {}, whisper: {})", f.display(), w.display())
            }
            _ => {}
        }
    }

    /// Why transcription cannot run right now, if it cannot.
    pub fn unavailable(&self) -> Option<String> {
        if !self.config.enabled() {
            return Some("transcription is off".into());
        }
        self.tools().problem
    }

    /// Paths are returned only to the local panel. Remote clients see component availability.
    pub fn settings(&self, local: bool) -> serde_json::Value {
        let tools = self.tools();
        let mut view = serde_json::json!({
            "enabled": self.config.enabled,
            "ready": self.config.enabled() && tools.problem.is_none(),
            "ffmpegFound": tools.ffmpeg.is_some(),
            "whisperFound": tools.whisper.is_some(),
            "modelFound": self.config.model.as_ref().is_some_and(|m| Path::new(m).is_file()),
            "language": self.config.language,
            "cpuThreads": std::thread::available_parallelism().ok().map(usize::from),
            "usableMemoryBytes": usable_memory(),
        });
        if local {
            view["ffmpeg"] = serde_json::json!(tools.ffmpeg);
            view["whisper"] = serde_json::json!(tools.whisper);
            view["model"] = serde_json::json!(self.config.model);
            // What the settings say, and why a configured path is not the one used: a panel can
            // tell "configured path X: not found" from "not installed".
            view["ffmpegConfigured"] = serde_json::json!(self.config.ffmpeg);
            view["whisperConfigured"] = serde_json::json!(self.config.whisper);
            view["problem"] = serde_json::json!(tools.problem);
            view["notes"] = serde_json::json!(tools.notes);
        }
        view
    }

    fn tools(&self) -> Tools {
        let c = &self.config;
        let exists = |p: &Path| p.is_file();
        let ffmpeg: PickedBin = pick_bin("ffmpeg", Some(c.ffmpeg.as_str()), "ffmpeg", exists, find_on_path);
        let whisper = pick_bin("whisper.cpp", c.whisper.as_deref(), "whisper-cli", exists, find_on_path);
        let notes =
            [&ffmpeg, &whisper].iter().filter(|p| p.bin.is_some()).filter_map(|p| p.note.clone()).collect();
        let problem = if ffmpeg.bin.is_none() {
            ffmpeg.note.clone()
        } else if whisper.bin.is_none() {
            whisper.note.clone()
        } else {
            match &c.model {
                None => Some("RELAY_WHISPER_MODEL is not set".into()),
                Some(m) if !Path::new(m).is_file() => Some(format!("whisper model not found at {m}")),
                Some(_) => None,
            }
        };
        Tools { ffmpeg: ffmpeg.bin, whisper: whisper.bin, problem, notes }
    }

    /// Transcribes an audio file. Tools are resolved on every call: an upgrade can move them
    /// while the relay runs.
    pub async fn transcribe(&self, audio: &Path) -> Transcript {
        if !self.config.enabled() {
            return Transcript::default();
        }
        let _permit =
            if self.config.enabled == Some(true) { self.inference.acquire().await.ok() } else { None };
        let _turn = match &self.turns {
            Some(turns) => turns.acquire().await.ok(),
            None => None,
        };
        match self.run(audio).await {
            Ok(text) if text.is_empty() => Transcript::default(),
            Ok(text) => Transcript { text: Some(text), error: None },
            Err(e) => {
                warn!("transcription failed: {e}");
                Transcript { text: None, error: Some(e) }
            }
        }
    }

    async fn run(&self, audio: &Path) -> Result<String, String> {
        let tools = self.tools();
        if let Some(p) = tools.problem {
            return Err(p);
        }
        let (Some(ffmpeg), Some(whisper), Some(model)) =
            (tools.ffmpeg, tools.whisper, self.config.model.clone())
        else {
            return Err("transcription unavailable".into());
        };
        let converted = ConvertedAudio(PathBuf::from(format!("{}.16k.wav", audio.display())));
        let wav = &converted.0;
        async {
            let convert = run(
                &ffmpeg,
                &[
                    "-loglevel".as_ref(),
                    "error".as_ref(),
                    "-y".as_ref(),
                    "-i".as_ref(),
                    audio.as_os_str(),
                    "-ar".as_ref(),
                    "16000".as_ref(),
                    "-ac".as_ref(),
                    "1".as_ref(),
                    "-c:a".as_ref(),
                    "pcm_s16le".as_ref(),
                    wav.as_os_str(),
                ],
                &self.work_dir,
                CONVERT_TIMEOUT,
            )
            .await?;
            if convert.0 != Some(0) {
                return Err(format!("ffmpeg failed (exit {})", code(convert.0)));
            }
            let lang = self.config.language.as_str();
            let out = run(
                &whisper,
                &[
                    "-m".as_ref(),
                    model.as_ref(),
                    "-f".as_ref(),
                    wav.as_os_str(),
                    "-l".as_ref(),
                    lang.as_ref(),
                    "-nt".as_ref(),
                    "-np".as_ref(),
                ],
                &self.work_dir,
                WHISPER_TIMEOUT,
            )
            .await?;
            if out.0 != Some(0) {
                return Err(format!("whisper failed (exit {})", code(out.0)));
            }
            Ok(out.1.split_whitespace().collect::<Vec<_>>().join(" "))
        }
        .await
    }
}

fn code(c: Option<i32>) -> String {
    c.map_or("killed".into(), |c| c.to_string())
}

/// Runs a program to completion (killed after `timeout`): exit code and stdout.
async fn run(
    bin: &Path,
    args: &[&std::ffi::OsStr],
    cwd: &Path,
    timeout: Duration,
) -> Result<(Option<i32>, String), String> {
    let _ = std::fs::create_dir_all(cwd);
    let mut cmd = Command::new(bin);
    cmd.args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    without_secrets(&mut cmd);
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    let child = cmd.spawn().map_err(|e| format!("{} could not start: {e}", bin.display()))?;
    match tokio::time::timeout(timeout, child.wait_with_output()).await {
        Ok(Ok(out)) => Ok((out.status.code(), String::from_utf8_lossy(&out.stdout).into_owned())),
        Ok(Err(e)) => Err(format!("{} failed: {e}", bin.display())),
        Err(_) => Err(format!("{} timed out", bin.file_name().unwrap_or_default().to_string_lossy())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config(whisper: Option<String>, model: Option<String>) -> TranscriptionConfig {
        TranscriptionConfig {
            enabled: Some(true),
            ffmpeg: "ffmpeg".into(),
            whisper,
            model,
            language: "auto".into(),
            echo: false,
        }
    }

    #[test]
    fn the_local_view_names_a_configured_path_that_is_not_used() {
        let dir = std::env::temp_dir().join(format!("relay-transcriber-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let missing = dir.join("missing").join(if cfg!(windows) { "whisper-cli.exe" } else { "whisper-cli" });
        let missing = missing.to_string_lossy().into_owned();
        let ffmpeg = dir.join(if cfg!(windows) { "ffmpeg.exe" } else { "ffmpeg" });
        std::fs::write(&ffmpeg, b"").unwrap();
        let ffmpeg = ffmpeg.to_string_lossy().into_owned();
        let mut c = config(Some(missing.clone()), None);
        c.ffmpeg = ffmpeg.clone();
        let t = Transcriber::new(c, dir.clone());
        let local = t.settings(true);
        assert_eq!(local["whisperConfigured"], serde_json::json!(missing));
        assert_eq!(local["ffmpegConfigured"], serde_json::json!(ffmpeg));
        assert_eq!(local["ffmpegFound"], serde_json::json!(true));
        // Not installed and moved away read differently: the configured path is named either way.
        let said = format!("{} {}", local["problem"].as_str().unwrap_or(""), local["notes"]);
        assert!(said.contains(&format!("not found at {missing}")), "{said}");
        // Remote admins never see paths or the reasons that name them.
        let remote = t.settings(false);
        for key in ["whisperConfigured", "ffmpegConfigured", "problem", "notes", "whisper", "model"] {
            assert!(remote.get(key).is_none(), "{key} leaked");
        }

        let model = dir.join("ggml-base.bin");
        std::fs::write(&model, b"lmgg").unwrap();
        let found =
            Transcriber::new(config(Some(missing), Some(model.to_string_lossy().into_owned())), dir.clone());
        assert_eq!(found.settings(true)["modelFound"], serde_json::json!(true));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
