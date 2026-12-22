//! Creates private credentials without exposing them through inherited file permissions.

use std::io::{self, Write};
use std::path::Path;

#[cfg(not(windows))]
fn open(path: &Path) -> io::Result<std::fs::File> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)
}

/// Creates a new file without opening any existing file at this path.
#[cfg(not(windows))]
pub fn create(path: &Path, contents: &[u8]) -> io::Result<()> {
    let mut file = open(path)?;
    let result = file.write_all(contents).and_then(|()| file.sync_all());
    drop(file);
    if result.is_err() {
        let _ = std::fs::remove_file(path);
    }
    result
}

/// Writes and closes a private temporary file before atomically replacing the destination.
#[cfg(windows)]
pub fn create(path: &Path, contents: &[u8]) -> io::Result<()> {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};

    // Windows PowerShell's .NET Framework provides the FileStream overload that applies
    // a protected DACL at creation. Send the contents on stdin, never in the command line.
    const CREATE: &str = r#"
$ErrorActionPreference = 'Stop'
$path = $env:ORCA_RELAY_PRIVATE_PATH
$security = New-Object System.Security.AccessControl.FileSecurity
$security.SetSecurityDescriptorSddlForm('D:P(A;;FA;;;OW)')
$file = [IO.FileStream]::new($path, [IO.FileMode]::CreateNew,
  [System.Security.AccessControl.FileSystemRights]::Write, [IO.FileShare]::None,
  4096, [IO.FileOptions]::WriteThrough, $security)
try {
  try {
    [Console]::OpenStandardInput().CopyTo($file)
    $file.Flush($true)
  } finally { $file.Dispose() }
} catch {
  [IO.File]::Delete($path)
  throw
}
"#;
    let mut cmd = Command::new("powershell.exe");
    crate::process::without_secrets_std(&mut cmd);
    let mut child = cmd
        .args(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", CREATE])
        .env("ORCA_RELAY_PRIVATE_PATH", path)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
        .spawn()?;
    let sent = child.stdin.take().expect("piped stdin").write_all(contents);
    if child.wait()?.success() {
        sent
    } else {
        Err(io::Error::other("could not create a private relay file"))
    }
}

/// Writes and closes a private temporary file before atomically replacing the destination.
pub fn replace(path: &Path, contents: &[u8]) -> io::Result<()> {
    let mut random = [0; 16];
    getrandom::fill(&mut random).map_err(|err| io::Error::other(err.to_string()))?;
    let unique: String = random.iter().map(|b| format!("{b:02x}")).collect();
    let tmp = path.with_file_name(format!(".relay-{unique}.tmp"));
    create(&tmp, contents)?;
    std::fs::rename(&tmp, path).inspect_err(|_| {
        let _ = std::fs::remove_file(&tmp);
    })
}
