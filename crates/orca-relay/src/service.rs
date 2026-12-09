//! `orca-relay service install|uninstall|status`: start the relay at logon, per user (received
//! files must be readable by the user's Orca, and no admin rights are needed).
//!
//! - Windows: a Task Scheduler task at logon (1 minute delay, restart on failure), run hidden.
//! - Linux: a `systemd --user` unit (`Restart=on-failure`); `loginctl enable-linger` starts it at
//!   boot without a login.
//! - macOS: a LaunchAgent with `RunAtLoad` and `KeepAlive`.

use std::path::{Path, PathBuf};
use std::process::Command;

use clap::Subcommand;

use crate::Global;
use crate::setup;
use relay_server::process::without_secrets_std;

pub const TASK_NAME: &str = "Orca Messenger Relay";
pub const UNIT_NAME: &str = "orca-relay.service";
pub const AGENT_LABEL: &str = "io.github.jonasbpa.orca-relay";

#[derive(Subcommand)]
pub enum ServiceCmd {
    /// Register the relay to start at logon.
    Install {
        /// Print what would be written and run, without doing it.
        #[arg(long)]
        dry_run: bool,
    },
    /// Remove the registration.
    Uninstall {
        #[arg(long)]
        dry_run: bool,
    },
    /// Show whether it is registered and running.
    Status,
}

/// What the service runs.
pub struct Launch {
    pub exe: PathBuf,
    pub config: Option<PathBuf>,
    /// The `.env` the foreground relay read (explicit or the working folder's), so the service
    /// gets the same variables.
    pub env_file: Option<PathBuf>,
    pub workdir: PathBuf,
    pub log: PathBuf,
}

impl Launch {
    fn args(&self) -> Vec<String> {
        let mut args = Vec::new();
        if let Some(c) = &self.config {
            args.push("--config".into());
            args.push(c.display().to_string());
        }
        // The foreground's choice, explicitly: the service starts in another folder, whose own
        // `.env` must not take the place of none.
        match &self.env_file {
            Some(e) => {
                args.push("--env-file".into());
                args.push(e.display().to_string());
            }
            None => args.push("--no-env-file".into()),
        }
        args.push("run".into());
        args.push("--log-file".into());
        args.push(self.log.display().to_string());
        args
    }
}

/// `path` made absolute against `cwd`, otherwise as spelled: links are not resolved (unlike
/// canonicalize) and `..` stays, since after a linked folder it names the link target's parent,
/// as it does for the foreground. Only `.` is dropped.
fn spelled(path: &Path, cwd: &Path) -> PathBuf {
    use std::path::Component;
    cwd.join(path).components().filter(|c| !matches!(c, Component::CurDir)).collect()
}

fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

fn windows_quote(s: &str) -> String {
    if s.contains([' ', '\t', '"']) { format!("\"{}\"", s.replace('"', "\\\"")) } else { s.to_string() }
}

/// Task Scheduler XML: at logon after 1 minute, restart 5 times a minute apart, no time limit,
/// one instance. `conhost --headless` keeps the console window hidden.
pub fn windows_task_xml(l: &Launch, user: &str) -> String {
    let inner = std::iter::once(windows_quote(&l.exe.display().to_string()))
        .chain(l.args().iter().map(|a| windows_quote(a)))
        .collect::<Vec<_>>()
        .join(" ");
    format!(
        r#"<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Starts orca-relay (WhatsApp/Telegram gateway for an Orca bot) at logon.</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>{user}</UserId>
      <Delay>PT1M</Delay>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>{user}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>5</Count>
    </RestartOnFailure>
    <StartWhenAvailable>true</StartWhenAvailable>
    <Hidden>true</Hidden>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>conhost.exe</Command>
      <Arguments>--headless {args}</Arguments>
      <WorkingDirectory>{workdir}</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
"#,
        user = xml_escape(user),
        args = xml_escape(&inner),
        workdir = xml_escape(&l.workdir.display().to_string()),
    )
}

fn shell_quote(s: &str) -> String {
    if s.chars().all(|c| c.is_ascii_alphanumeric() || "/._-:=@".contains(c)) {
        s.to_string()
    } else {
        format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\""))
    }
}

pub fn systemd_unit(l: &Launch) -> String {
    let exec = std::iter::once(shell_quote(&l.exe.display().to_string()))
        .chain(l.args().iter().map(|a| shell_quote(a)))
        .collect::<Vec<_>>()
        .join(" ");
    format!(
        "[Unit]\nDescription=orca-relay (WhatsApp/Telegram gateway for an Orca bot)\nAfter=network-online.target\nWants=network-online.target\n\n\
[Service]\nType=simple\nWorkingDirectory={}\nExecStart={exec}\nRestart=on-failure\nRestartSec=5\n\n\
[Install]\nWantedBy=default.target\n",
        shell_quote(&l.workdir.display().to_string())
    )
}

pub fn launch_agent(l: &Launch) -> String {
    let args = std::iter::once(l.exe.display().to_string())
        .chain(l.args())
        .map(|a| format!("    <string>{}</string>\n", xml_escape(&a)))
        .collect::<String>();
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>{AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
{args}  </array>
  <key>WorkingDirectory</key>
  <string>{workdir}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>10</integer>
</dict>
</plist>
"#,
        workdir = xml_escape(&l.workdir.display().to_string()),
    )
}

fn home() -> anyhow::Result<PathBuf> {
    directories::BaseDirs::new()
        .map(|d| d.home_dir().to_path_buf())
        .ok_or_else(|| anyhow::anyhow!("no home folder"))
}

fn run(cmd: &mut Command, dry_run: bool) -> anyhow::Result<bool> {
    without_secrets_std(cmd);
    let shown = format!("{:?}", cmd).replace('"', "");
    if dry_run {
        println!("would run: {shown}");
        return Ok(true);
    }
    let status = cmd.status().map_err(|e| anyhow::anyhow!("{shown}: {e}"))?;
    if !status.success() {
        eprintln!("{shown} failed ({status})");
    }
    Ok(status.success())
}

fn launch(global: &Global) -> anyhow::Result<Launch> {
    let loaded = setup::load(global).map_err(|e| anyhow::anyhow!(e))?;
    let cwd = std::env::current_dir()?;
    // Absolute but as spelled, links not followed: a config reached through a link keeps the
    // link's folder as the base of its relative paths, as in the foreground.
    let config = loaded.file.map(|f| spelled(&f, &cwd));
    // The folder relative paths (connector commands included) resolve against, the same in the
    // foreground and as a service.
    let workdir = loaded.config.base_dir.clone();
    let env_file = setup::env_file_choice(global, &cwd).map(|f| spelled(&f, &cwd));
    Ok(Launch {
        exe: std::env::current_exe()?,
        config,
        env_file,
        workdir,
        log: loaded.config.state_dir.join("logs").join("relay.log"),
    })
}

pub fn service(global: &Global, cmd: ServiceCmd) -> anyhow::Result<bool> {
    match cmd {
        ServiceCmd::Install { dry_run } => install(global, dry_run),
        ServiceCmd::Uninstall { dry_run } => uninstall(dry_run),
        ServiceCmd::Status => status(),
    }
}

fn install(global: &Global, dry_run: bool) -> anyhow::Result<bool> {
    let l = launch(global)?;
    if l.config.is_none() {
        println!(
            "note: no relay.toml found; the service will use RELAY_* variables of its own environment only"
        );
    }
    if cfg!(windows) {
        let user = std::env::var("USERDOMAIN").map(|d| format!("{d}\\")).unwrap_or_default()
            + &std::env::var("USERNAME").unwrap_or_default();
        let xml = windows_task_xml(&l, &user);
        let file = std::env::temp_dir().join("orca-relay-task.xml");
        if dry_run {
            println!("{xml}");
        } else {
            // Task Scheduler wants UTF-16 for an XML declared as such.
            let mut bytes = vec![0xFF, 0xFE];
            bytes.extend(xml.encode_utf16().flat_map(u16::to_le_bytes));
            std::fs::write(&file, bytes)?;
        }
        let ok = run(
            Command::new("schtasks").args(["/Create", "/F", "/TN", TASK_NAME, "/XML"]).arg(&file),
            dry_run,
        )?;
        let _ = std::fs::remove_file(&file);
        if ok && !dry_run {
            println!(
                "registered the task \"{TASK_NAME}\"; it starts at the next logon (or: schtasks /Run /TN \"{TASK_NAME}\")"
            );
        }
        return Ok(ok);
    }
    if cfg!(target_os = "macos") {
        let path = home()?.join("Library/LaunchAgents").join(format!("{AGENT_LABEL}.plist"));
        let plist = launch_agent(&l);
        if dry_run {
            println!("would write {}:\n{plist}", path.display());
        } else {
            std::fs::create_dir_all(path.parent().expect("has a parent"))?;
            std::fs::write(&path, plist)?;
        }
        let uid = without_secrets_std(&mut Command::new("id"))
            .arg("-u")
            .output()
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
            .unwrap_or_default();
        return run(Command::new("launchctl").args(["bootstrap", &format!("gui/{uid}")]).arg(&path), dry_run);
    }
    let path = home()?.join(".config/systemd/user").join(UNIT_NAME);
    let unit = systemd_unit(&l);
    if dry_run {
        println!("would write {}:\n{unit}", path.display());
    } else {
        std::fs::create_dir_all(path.parent().expect("has a parent"))?;
        std::fs::write(&path, unit)?;
    }
    let ok = run(Command::new("systemctl").args(["--user", "daemon-reload"]), dry_run)?
        && run(Command::new("systemctl").args(["--user", "enable", "--now", UNIT_NAME]), dry_run)?;
    if ok {
        println!("to start it at boot without logging in: loginctl enable-linger $USER");
    }
    Ok(ok)
}

fn uninstall(dry_run: bool) -> anyhow::Result<bool> {
    if cfg!(windows) {
        return run(Command::new("schtasks").args(["/Delete", "/F", "/TN", TASK_NAME]), dry_run);
    }
    if cfg!(target_os = "macos") {
        let path = home()?.join("Library/LaunchAgents").join(format!("{AGENT_LABEL}.plist"));
        let uid = without_secrets_std(&mut Command::new("id"))
            .arg("-u")
            .output()
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
            .unwrap_or_default();
        let ok =
            run(Command::new("launchctl").args(["bootout", &format!("gui/{uid}/{AGENT_LABEL}")]), dry_run)?;
        if !dry_run {
            let _ = std::fs::remove_file(&path);
        }
        return Ok(ok);
    }
    let ok = run(Command::new("systemctl").args(["--user", "disable", "--now", UNIT_NAME]), dry_run)?;
    if !dry_run {
        let _ = std::fs::remove_file(home()?.join(".config/systemd/user").join(UNIT_NAME));
        let _ =
            without_secrets_std(&mut Command::new("systemctl")).args(["--user", "daemon-reload"]).status();
    }
    Ok(ok)
}

fn status() -> anyhow::Result<bool> {
    let mut cmd = if cfg!(windows) {
        let mut c = Command::new("schtasks");
        c.args(["/Query", "/TN", TASK_NAME, "/V", "/FO", "LIST"]);
        c
    } else if cfg!(target_os = "macos") {
        let mut c = Command::new("launchctl");
        c.args(["list", AGENT_LABEL]);
        c
    } else {
        let mut c = Command::new("systemctl");
        c.args(["--user", "status", UNIT_NAME, "--no-pager"]);
        c
    };
    run(&mut cmd, false)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn launch() -> Launch {
        Launch {
            exe: PathBuf::from("/opt/orca relay/orca-relay"),
            config: Some(PathBuf::from("/home/u/.config/orca-relay/relay.toml")),
            env_file: Some(PathBuf::from("/home/u/relay/.env")),
            workdir: PathBuf::from("/home/u/.config/orca-relay"),
            log: PathBuf::from("/home/u/.local/share/orca-relay/logs/relay.log"),
        }
    }

    #[test]
    fn writes_a_systemd_user_unit() {
        let unit = systemd_unit(&launch());
        assert!(unit.contains("ExecStart=\"/opt/orca relay/orca-relay\" --config /home/u/.config/orca-relay/relay.toml --env-file /home/u/relay/.env run --log-file"));
        assert!(unit.contains("Restart=on-failure"));
        assert!(unit.contains("WantedBy=default.target"));
    }

    #[test]
    fn writes_a_launch_agent() {
        let plist = launch_agent(&launch());
        assert!(plist.contains("<string>/opt/orca relay/orca-relay</string>"));
        assert!(plist.contains("<key>RunAtLoad</key>"));
        assert!(plist.contains(AGENT_LABEL));
    }

    #[test]
    fn a_service_without_an_env_file_says_so() {
        let mut l = launch();
        l.env_file = None;
        let args = l.args();
        assert!(args.contains(&"--no-env-file".to_string()), "{args:?}");
        assert!(!args.contains(&"--env-file".to_string()));
    }

    #[test]
    fn the_service_keeps_the_config_path_as_spelled() {
        let cwd = std::env::temp_dir().join(format!("orca-relay-spelled-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&cwd);
        std::fs::create_dir_all(cwd.join("real")).unwrap();
        std::fs::write(cwd.join("real").join("relay.toml"), "").unwrap();
        // `.` goes; `..` stays, because after a linked folder it means the link target's parent.
        assert_eq!(
            spelled(Path::new("./sub/../relay.toml"), &cwd),
            cwd.join("sub").join("..").join("relay.toml")
        );
        #[cfg(unix)]
        {
            // link -> real/inner: link/../relay.toml is real/relay.toml, as the foreground reads it.
            std::fs::create_dir_all(cwd.join("real").join("inner")).unwrap();
            std::os::unix::fs::symlink(cwd.join("real").join("inner"), cwd.join("link")).unwrap();
            let p = spelled(Path::new("link/../relay.toml"), &cwd);
            assert_eq!(
                std::fs::canonicalize(p).unwrap(),
                std::fs::canonicalize(cwd.join("real").join("relay.toml")).unwrap()
            );
        }
        #[cfg(unix)]
        {
            // A config reached through a link keeps the link's folder as its base.
            std::os::unix::fs::symlink(cwd.join("real").join("relay.toml"), cwd.join("relay.toml")).unwrap();
            assert_eq!(spelled(Path::new("relay.toml"), &cwd), cwd.join("relay.toml"));
        }
        let _ = std::fs::remove_dir_all(&cwd);
    }

    #[test]
    fn writes_a_task_scheduler_task() {
        let xml = windows_task_xml(&launch(), "PC\\user");
        assert!(xml.contains("<Delay>PT1M</Delay>"));
        assert!(xml.contains("<Count>5</Count>"));
        assert!(xml.contains("--headless &quot;/opt/orca relay/orca-relay&quot; --config"));
        assert!(xml.contains("<UserId>PC\\user</UserId>"));
    }
}
