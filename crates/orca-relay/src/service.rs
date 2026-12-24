//! `orca-relay service install|uninstall|start|stop|restart|status`: start the relay at logon,
//! per user (received files must be readable by the user's Orca, and no admin rights are needed).
//!
//! - Windows: a Task Scheduler task at logon (1 minute delay, restart on failure), run hidden.
//! - Linux: a `systemd --user` unit (`Restart=on-failure`); `loginctl enable-linger` starts it at
//!   boot without a login.
//! - macOS: a LaunchAgent with `RunAtLoad` and `KeepAlive`.

use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use clap::Subcommand;

use crate::Global;
use crate::setup;
use relay_server::process::without_secrets_std;

pub const TASK_NAME: &str = "Orca Messenger Relay";
pub const UNIT_NAME: &str = "orca-relay.service";
pub const AGENT_LABEL: &str = "io.github.jonasbpa.orca-relay";

/// The names a service is registered under. Without an instance they are the ones every
/// earlier release used; with one (the Orca plugin runs one relay per bot) they get a suffix.
pub struct Names {
    pub task: String,
    pub unit: String,
    pub label: String,
}

pub fn names(instance: Option<&str>) -> anyhow::Result<Names> {
    match instance {
        None => Ok(Names { task: TASK_NAME.into(), unit: UNIT_NAME.into(), label: AGENT_LABEL.into() }),
        Some(i) => {
            if i.is_empty()
                || i.len() > 40
                || !i.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
            {
                anyhow::bail!("--instance: 1-40 lowercase letters, digits or -");
            }
            Ok(Names {
                task: format!("{TASK_NAME} ({i})"),
                unit: format!("orca-relay-{i}.service"),
                label: format!("{AGENT_LABEL}.{i}"),
            })
        }
    }
}

#[derive(clap::Args)]
pub struct ServiceArgs {
    /// A named service, to run several relays (one per bot); without it, the single default one.
    #[arg(long, global = true)]
    pub instance: Option<String>,
    #[command(subcommand)]
    pub cmd: ServiceCmd,
}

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
    /// Start the installed service now.
    Start,
    /// Stop the running relay of the installed service (open batches are sent first).
    Stop,
    /// Stop it, then start it again (after changing relay.toml, for example).
    Restart,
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

pub fn launch_agent(l: &Launch, label: &str) -> String {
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
  <string>{label}</string>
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
        label = xml_escape(label),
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

pub async fn service(global: &Global, args: ServiceArgs) -> anyhow::Result<bool> {
    let n = names(args.instance.as_deref())?;
    match args.cmd {
        ServiceCmd::Install { dry_run } => install(global, &n, dry_run),
        ServiceCmd::Uninstall { dry_run } => uninstall(&n, dry_run),
        ServiceCmd::Start => start(global, &n).await,
        ServiceCmd::Stop => stop(global, &n).await,
        ServiceCmd::Restart => Ok(stop(global, &n).await? && start(global, &n).await?),
        ServiceCmd::Status => status(&n),
    }
}

/// How long a stopping relay may take to flush its batches and let go of its port.
const STOP_WAIT: Duration = Duration::from_secs(30);
/// How long a starting relay may take before its API answers.
const START_WAIT: Duration = Duration::from_secs(30);

fn gui_domain() -> String {
    let uid = without_secrets_std(&mut Command::new("id"))
        .arg("-u")
        .output()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default();
    format!("gui/{uid}")
}

async fn start(global: &Global, n: &Names) -> anyhow::Result<bool> {
    let ok = if cfg!(windows) {
        run(Command::new("schtasks").args(["/Run", "/TN", &n.task]), false)?
    } else if cfg!(target_os = "macos") {
        let path = home()?.join("Library/LaunchAgents").join(format!("{}.plist", n.label));
        // Still loaded: kickstart it. Unloaded by `service stop` (bootout): bootstrap it again.
        let domain = gui_domain();
        let loaded = without_secrets_std(&mut Command::new("launchctl"))
            .args(["print", &format!("{domain}/{}", n.label)])
            .output()
            .is_ok_and(|o| o.status.success());
        if loaded {
            run(Command::new("launchctl").args(["kickstart", &format!("{domain}/{}", n.label)]), false)?
        } else {
            run(Command::new("launchctl").args(["bootstrap", &domain]).arg(&path), false)?
        }
    } else {
        run(Command::new("systemctl").args(["--user", "start", &n.unit]), false)?
    };
    if !ok {
        return Ok(false);
    }
    let Ok(loaded) = setup::load(global) else { return Ok(true) };
    let addr = local_api(&loaded.config);
    if wait_until(START_WAIT, || answers(addr)).await {
        println!("the relay answers on {addr}");
        Ok(true)
    } else {
        eprintln!(
            "the service started, but nothing answers on {addr} yet; see logs/relay.log in the state folder"
        );
        Ok(false)
    }
}

async fn stop(global: &Global, n: &Names) -> anyhow::Result<bool> {
    if cfg!(windows) {
        // Ending the task ends its `conhost` only: orca-relay.exe keeps running (and holding the
        // port and the Telegram poll). Ask the relay itself to stop, as Ctrl+C would.
        let _ = without_secrets_std(&mut Command::new("schtasks"))
            .args(["/End", "/TN", &n.task])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
        return stop_through_api(global, setup::discovery_dir().as_deref()).await;
    }
    if cfg!(target_os = "macos") {
        return mac_unload(n, false);
    }
    if !unit_known(n)? {
        println!("the service is not registered");
        return Ok(true);
    }
    run(Command::new("systemctl").args(["--user", "stop", &n.unit]), false)
}

/// What a read-only query prints; an error when it cannot say, so nothing is taken for absent.
fn query(cmd: &mut Command) -> anyhow::Result<String> {
    without_secrets_std(cmd);
    let shown = format!("{:?}", cmd).replace('"', "");
    let out = cmd.output().map_err(|e| anyhow::anyhow!("{shown}: {e}"))?;
    if !out.status.success() {
        anyhow::bail!("{shown} failed ({})", out.status);
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// Whether systemd knows the unit (its file is there, or it still runs without one).
fn unit_known(n: &Names) -> anyhow::Result<bool> {
    let shown = query(Command::new("systemctl").args([
        "--user",
        "show",
        "--property=LoadState,ActiveState",
        &n.unit,
    ]))?;
    Ok(!unit_absent(&shown))
}

fn unit_absent(shown: &str) -> bool {
    let is = |line: &str| shown.lines().any(|l| l.trim() == line);
    is("LoadState=not-found") && is("ActiveState=inactive")
}

/// Whether Task Scheduler lists the task (`schtasks /Query /FO CSV /NH`: the name comes first).
fn task_listed(csv: &str, task: &str) -> bool {
    let row = format!("\"\\{task}\",").to_lowercase();
    csv.lines().any(|l| l.trim_start().to_lowercase().starts_with(&row))
}

/// launchd exit 113 means that the named service is absent from the GUI domain.
fn mac_unload(n: &Names, dry_run: bool) -> anyhow::Result<bool> {
    let target = format!("{}/{}", gui_domain(), n.label);
    let mut bootout = Command::new("launchctl");
    bootout.args(["bootout", &target]);
    if dry_run {
        return run(&mut bootout, true);
    }
    let absent = || {
        without_secrets_std(&mut Command::new("launchctl"))
            .args(["print", &target])
            .output()
            .map(|status| status.status.code() == Some(113))
    };
    Ok(absent()? || run(&mut bootout, false)? || absent()?)
}

/// Where to reach the relay's API from this machine (a wildcard listen address via loopback).
fn local_api(config: &relay_server::Config) -> SocketAddr {
    let mut addr = config.api.listen;
    if addr.ip().is_unspecified() {
        addr.set_ip(if addr.is_ipv4() { Ipv4Addr::LOCALHOST.into() } else { Ipv6Addr::LOCALHOST.into() });
    }
    addr
}

async fn answers(addr: SocketAddr) -> bool {
    matches!(
        tokio::time::timeout(Duration::from_secs(2), tokio::net::TcpStream::connect(addr)).await,
        Ok(Ok(_))
    )
}

async fn wait_until<F, Fut>(limit: Duration, mut check: F) -> bool
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    let until = tokio::time::Instant::now() + limit;
    loop {
        if check().await {
            return true;
        }
        if tokio::time::Instant::now() >= until {
            return false;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}

/// `POST /v1/shutdown` with the admin token (or the API token without one), then waits until
/// the port is free. `discovery` is the folder of the discovery files.
async fn stop_through_api(global: &Global, discovery: Option<&Path>) -> anyhow::Result<bool> {
    let loaded = setup::load(global).map_err(|e| anyhow::anyhow!(e))?;
    let addr = local_api(&loaded.config);
    if !answers(addr).await {
        println!("the relay is not running");
        return Ok(true);
    }
    let several = loaded.config.central.is_some();
    let mut token = loaded.config.api.admin_token.or(loaded.config.api.token);
    let scheme = if loaded.config.api.tls_cert.is_some() { "https" } else { "http" };
    let host = if addr.is_ipv6() { format!("[{}]", addr.ip()) } else { addr.ip().to_string() };
    let base = format!("{scheme}://{host}:{}", addr.port());
    let url = format!("{base}/v1/shutdown");
    let mut http = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(10));
    if several {
        // The owner's token goes to this machine only, never through a proxy.
        http = http.no_proxy();
    }
    let http = http.build()?;
    if several && token.is_none() {
        // A relay for several bots needs no token in its file: the owner's is in its discovery
        // file, and goes only to the relay that wrote it.
        let owner = discovery.and_then(crate::mcp::shared).map(|s| s.owner);
        match owner.filter(|o| crate::client::same_address(&o.url, &base)) {
            Some(o) if crate::mcp::verify_instance(&http, &o).await => token = Some(o.token),
            _ => anyhow::bail!(
                "the relay on {addr} has no discovery file this program can use; set admin_token under [api] in relay.toml, or stop its process"
            ),
        }
    }
    let mut req = http.post(&url);
    if let Some(t) = &token {
        req = req.bearer_auth(t);
    }
    match req.send().await {
        Ok(r) if r.status().is_success() => {}
        Ok(r) => anyhow::bail!(
            "the relay on {addr} refused to stop ({}); is it running with this configuration?",
            r.status()
        ),
        Err(e) => anyhow::bail!("could not ask the relay on {addr} to stop: {e}"),
    }
    if wait_until(STOP_WAIT, || async { !answers(addr).await }).await {
        println!("stopped the relay on {addr}");
        Ok(true)
    } else {
        eprintln!("the relay on {addr} is still running after {} s", STOP_WAIT.as_secs());
        Ok(false)
    }
}

fn install(global: &Global, n: &Names, dry_run: bool) -> anyhow::Result<bool> {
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
        let file = std::env::temp_dir().join(format!("orca-relay-task-{}.xml", std::process::id()));
        if dry_run {
            println!("{xml}");
        } else {
            // Task Scheduler wants UTF-16 for an XML declared as such.
            let mut bytes = vec![0xFF, 0xFE];
            bytes.extend(xml.encode_utf16().flat_map(u16::to_le_bytes));
            std::fs::write(&file, bytes)?;
        }
        let ok = run(
            Command::new("schtasks").args(["/Create", "/F", "/TN", &n.task, "/XML"]).arg(&file),
            dry_run,
        )?;
        let _ = std::fs::remove_file(&file);
        if ok && !dry_run {
            println!(
                "registered the task \"{t}\"; it starts at the next logon (or: schtasks /Run /TN \"{t}\")",
                t = n.task
            );
        }
        return Ok(ok);
    }
    if cfg!(target_os = "macos") {
        let path = home()?.join("Library/LaunchAgents").join(format!("{}.plist", n.label));
        let plist = launch_agent(&l, &n.label);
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
    let path = home()?.join(".config/systemd/user").join(&n.unit);
    let unit = systemd_unit(&l);
    if dry_run {
        println!("would write {}:\n{unit}", path.display());
    } else {
        std::fs::create_dir_all(path.parent().expect("has a parent"))?;
        std::fs::write(&path, unit)?;
    }
    let ok = run(Command::new("systemctl").args(["--user", "daemon-reload"]), dry_run)?
        && run(Command::new("systemctl").args(["--user", "enable", "--now", &n.unit]), dry_run)?;
    if ok {
        println!("to start it at boot without logging in: loginctl enable-linger $USER");
    }
    Ok(ok)
}

fn uninstall(n: &Names, dry_run: bool) -> anyhow::Result<bool> {
    if cfg!(windows) {
        if !dry_run
            && !task_listed(&query(Command::new("schtasks").args(["/Query", "/FO", "CSV", "/NH"]))?, &n.task)
        {
            println!("the service is not registered");
            return Ok(true);
        }
        return run(Command::new("schtasks").args(["/Delete", "/F", "/TN", &n.task]), dry_run);
    }
    if cfg!(target_os = "macos") {
        let path = home()?.join("Library/LaunchAgents").join(format!("{}.plist", n.label));
        let ok = mac_unload(n, dry_run)?;
        if ok && !dry_run {
            remove_registration(&path)?;
        }
        return Ok(ok);
    }
    let ok = (!dry_run && !unit_known(n)?)
        || run(Command::new("systemctl").args(["--user", "disable", "--now", &n.unit]), dry_run)?;
    if ok && !dry_run {
        remove_registration(&home()?.join(".config/systemd/user").join(&n.unit))?;
        return run(Command::new("systemctl").args(["--user", "daemon-reload"]), false);
    }
    Ok(ok)
}

fn remove_registration(path: &Path) -> std::io::Result<()> {
    match std::fs::remove_file(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

fn status(n: &Names) -> anyhow::Result<bool> {
    let mut cmd = if cfg!(windows) {
        let mut c = Command::new("schtasks");
        c.args(["/Query", "/TN", &n.task, "/V", "/FO", "LIST"]);
        c
    } else if cfg!(target_os = "macos") {
        let mut c = Command::new("launchctl");
        c.args(["list", &n.label]);
        c
    } else {
        let mut c = Command::new("systemctl");
        c.args(["--user", "status", &n.unit, "--no-pager"]);
        c
    };
    run(&mut cmd, false)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What `service stop` does on Windows, against a relay started here: it asks the relay to
    /// stop and returns once the port is free.
    #[tokio::test(flavor = "multi_thread")]
    async fn stop_through_api_stops_a_running_relay() {
        let dir = std::env::temp_dir().join(format!("orca-relay-service-stop-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let file = dir.join("relay.toml");
        std::fs::write(
            &file,
            format!(
                "state_dir = \"state\"
[api]
listen = \"127.0.0.1:{port}\"
token = \"0123456789abcdef0123456789abcdef\"
"
            ),
        )
        .unwrap();
        let global = Global { config: Some(file.clone()), env_file: None, no_env_file: true };
        let config = setup::load(&global).unwrap().config;
        let options =
            relay_server::RunOptions { factory: crate::factory(), legacy_telegram: None, discovery: None };
        let relay = tokio::spawn(relay_server::run(config, options, std::future::pending()));
        let addr: SocketAddr = format!("127.0.0.1:{port}").parse().unwrap();
        assert!(wait_until(Duration::from_secs(10), || answers(addr)).await);

        assert!(stop_through_api(&global, None).await.unwrap());
        tokio::time::timeout(Duration::from_secs(10), relay).await.unwrap().unwrap().unwrap();
        // Nothing left to stop: still a success.
        assert!(stop_through_api(&global, None).await.unwrap());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A relay for several bots whose file has no token: its discovery file has the owner's.
    #[tokio::test(flavor = "multi_thread")]
    async fn stop_through_api_stops_a_relay_for_several_bots() {
        let dir = std::env::temp_dir().join(format!("orca-relay-service-several-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let file = dir.join("relay.toml");
        let text = format!(
            "version = 2\nstate_dir = \"state\"\n[api]\nlisten = \"127.0.0.1:{port}\"\n[[bot]]\nid = \"nova\"\n"
        );
        std::fs::write(&file, text).unwrap();
        let global = Global { config: Some(file), env_file: None, no_env_file: true };
        let config = setup::load(&global).unwrap().config;
        let instances = dir.join("instances");
        let options = relay_server::RunOptions {
            factory: crate::factory(),
            legacy_telegram: None,
            discovery: Some(instances.clone()),
        };
        let relay = tokio::spawn(relay_server::run(config, options, std::future::pending()));
        let shared = instances.join("shared.json");
        assert!(wait_until(Duration::from_secs(10), || async { shared.exists() }).await);

        // The token of a relay at another address, or of one that is gone, is not sent.
        let real = std::fs::read_to_string(&shared).unwrap();
        for (from, to) in [(format!(":{port}\""), ":9\""), ("\"bootId\": \"".into(), "\"bootId\": \"0")] {
            let other = dir.join("other");
            let _ = std::fs::remove_dir_all(&other);
            std::fs::create_dir_all(&other).unwrap();
            let mut text = real.replacen(&from, to, 1);
            assert_ne!(text, real);
            if to.ends_with('0') {
                // Still 64 characters.
                let end = text.find(to).unwrap() + to.len() + 63;
                text.remove(end);
            }
            relay_server::private_file::create(&other.join("shared.json"), text.as_bytes()).unwrap();
            let e = stop_through_api(&global, Some(&other)).await.unwrap_err();
            assert!(e.to_string().contains("admin_token"), "{e}");
        }
        assert!(stop_through_api(&global, Some(&instances)).await.unwrap());
        tokio::time::timeout(Duration::from_secs(10), relay).await.unwrap().unwrap().unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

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
    fn instances_get_their_own_names_and_the_default_keeps_the_old_ones() {
        let d = names(None).unwrap();
        assert_eq!((d.task.as_str(), d.unit.as_str()), (TASK_NAME, UNIT_NAME));
        let i = names(Some("bot-nova")).unwrap();
        assert_eq!(i.task, "Orca Messenger Relay (bot-nova)");
        assert_eq!(i.unit, "orca-relay-bot-nova.service");
        assert_eq!(i.label, "io.github.jonasbpa.orca-relay.bot-nova");
        for bad in ["", "Bot", "a b", "x/y", &"a".repeat(41)] {
            assert!(names(Some(bad)).is_err(), "{bad}");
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
        let plist = launch_agent(&launch(), AGENT_LABEL);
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
    fn tells_an_absent_registration_from_one_that_is_there() {
        assert!(unit_absent("LoadState=not-found\nActiveState=inactive\n"));
        // Its file is gone but it still runs: it has to be stopped.
        assert!(!unit_absent("LoadState=not-found\nActiveState=active\n"));
        assert!(!unit_absent("LoadState=loaded\nActiveState=inactive\n"));
        assert!(!unit_absent(""));
        let csv = "\"\\Other\",\"N/A\",\"Ready\"\r\n\"\\Orca Messenger Relay (bot-1)\",\"N/A\",\"Ready\"\r\n";
        assert!(task_listed(csv, "Orca Messenger Relay (bot-1)"));
        assert!(!task_listed(csv, "Orca Messenger Relay (bot-2)"));
        assert!(!task_listed(csv, "Orca Messenger Relay"));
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
