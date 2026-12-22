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
# The user, not the file's owner: an elevated process makes files owned by Administrators.
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$security.SetSecurityDescriptorSddlForm("D:P(A;;FA;;;$user)")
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_private_file_is_new_and_opens_only_for_its_user() {
        let dir = std::env::temp_dir().join(format!("relay private $file' {}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("relay.toml");
        create(&path, "caf\u{e9}\n".as_bytes()).unwrap();
        assert!(create(&path, b"other").is_err(), "an existing file is never opened");
        assert_eq!(std::fs::read(&path).unwrap(), "caf\u{e9}\n".as_bytes());
        replace(&path, b"new").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"new");
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1, "no temporary file is left");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        }
        #[cfg(windows)]
        {
            let out = std::process::Command::new("icacls").arg(&path).output().unwrap();
            let text = String::from_utf8_lossy(&out.stdout).into_owned();
            let user = std::env::var("USERNAME").unwrap().to_lowercase();
            assert_eq!(text.matches(":(").count(), 1, "{text}");
            assert!(text.to_lowercase().contains(&format!("\\{user}:(f)")), "{text}");
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
