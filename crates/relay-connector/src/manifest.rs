//! The manifest of a connector folder (`orca-connector.json`): what the connector is, how it
//! starts, what it needs, and how the panel asks for its settings. Its texts come from whoever
//! wrote the connector, so they are checked here: short, plain, one line each. The JSON Schema
//! is `schema/v1/connector-manifest.json`; the guide is `docs/connectors.md`.

use std::collections::HashSet;

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// The manifest's file name, in the connector's folder.
pub const MANIFEST_FILE: &str = "orca-connector.json";
/// The manifest format this relay reads.
pub const MANIFEST_VERSION: u32 = 1;
/// Largest manifest file read.
pub const MAX_MANIFEST_BYTES: u64 = 64 * 1024;

/// Settings the relay itself keeps for every connector: a manifest cannot declare them.
pub const RESERVED_SETTINGS: &[&str] =
    &["allowed", "groups", "allowedGroups", "groupSenders", "autoLeave", "autoLeaveMinutes"];

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Manifest {
    /// Always 1.
    pub manifest_version: u32,
    /// Suggested connector ID: letters, digits, `-` or `_`.
    pub id: String,
    /// The name the owner sees.
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    /// Suggested channel, the name bots use: lowercase letters, digits, `-` or `_`.
    pub channel: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<Icon>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub homepage: Option<String>,
    /// The program and its arguments, one item each (never a shell line). It runs in the
    /// connector's folder. The program is a name found on PATH (`node`) or a path inside the
    /// folder (`./my-connector`; on Windows `.exe` is added when needed).
    pub command: Vec<String>,
    /// Programs that must be installed.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub requires: Vec<Requirement>,
    /// How to install the connector's dependencies, if it has any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub install: Option<Install>,
    /// Steps the owner reads while the connector waits to be linked (a QR code or a code).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub login_steps: Vec<String>,
    /// How this platform names a person.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub people: Option<IdField>,
    /// How this platform names a group.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub groups: Option<IdField>,
    /// The connector's own settings, passed to it in `initialize`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub settings: Vec<Setting>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub check: Option<CheckInfo>,
}

/// One icon: SVG path data drawn in a single colour.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Icon {
    /// SVG path data on a 24 by 24 grid.
    pub path: String,
    /// `#rrggbb`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    /// Fill the path instead of drawing its outline.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub filled: bool,
}

/// A program the connector needs, such as Node.js.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Requirement {
    /// Its name for people (`Node.js`).
    pub name: String,
    /// The program, found on PATH (`node`).
    pub command: String,
    /// Arguments that print its version.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub version_args: Vec<String>,
    /// The oldest version that works (`24`, `24.1`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min: Option<String>,
    /// Where to get it (https).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Install {
    /// The program and its arguments, run in the connector's folder.
    pub command: Vec<String>,
    /// A file or folder the install makes (`node_modules`): while it is missing, the
    /// dependencies are not installed.
    pub creates: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct IdField {
    /// `Phone number`, `User ID`.
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub placeholder: Option<String>,
    #[serde(default)]
    pub format: IdFormat,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum IdFormat {
    #[default]
    Text,
    /// Digits only: spaces, `+`, `-`, `.` and brackets are dropped.
    Digits,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Setting {
    /// The key in `initialize`'s `settings`.
    pub key: String,
    pub label: String,
    #[serde(rename = "type")]
    pub kind: SettingKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub placeholder: Option<String>,
    /// The connector cannot run without it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub required: bool,
    /// The value used while the owner chose none (never for a secret).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default: Option<Value>,
    /// The options of a `choice`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub options: Vec<SettingOption>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum SettingKind {
    #[default]
    Text,
    /// Write-only: kept by the relay, never shown again.
    Secret,
    Number,
    Switch,
    Choice,
    /// A file on the relay's computer.
    File,
    /// A folder on the relay's computer.
    Folder,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct SettingOption {
    pub value: String,
    pub label: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct CheckInfo {
    /// The invented sender the connector's fixtures use, for the conformance suite.
    pub sender: String,
}

/// Characters that change how surrounding text reads: control characters, line breaks, text
/// direction overrides and invisible ones.
fn deceptive(c: char) -> bool {
    c.is_control()
        || matches!(c,
            '\u{00ad}' | '\u{061c}' | '\u{180e}' | '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}'
            | '\u{2060}'..='\u{206f}' | '\u{feff}' | '\u{fff9}'..='\u{fffb}' | '\u{e0000}'..='\u{e007f}')
}

fn text(at: &str, v: &str, max: usize) -> Result<(), String> {
    if v.trim().is_empty() {
        return Err(format!("{at}: is empty"));
    }
    if v.chars().count() > max {
        return Err(format!("{at}: at most {max} characters"));
    }
    if v.chars().any(deceptive) {
        return Err(format!("{at}: plain text on one line, without invisible characters"));
    }
    Ok(())
}

fn optional(at: &str, v: &Option<String>, max: usize) -> Result<(), String> {
    v.as_deref().map_or(Ok(()), |v| text(at, v, max))
}

fn https(at: &str, v: &Option<String>) -> Result<(), String> {
    let Some(v) = v else { return Ok(()) };
    text(at, v, 200)?;
    let host = v.strip_prefix("https://").and_then(|r| r.split(['/', '?', '#']).next()).unwrap_or("");
    let ok = host.contains('.')
        && host.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
        && !v.contains([' ', '"', '<', '>', '\\']);
    if ok { Ok(()) } else { Err(format!("{at}: an https:// address")) }
}

fn command(at: &str, v: &[String]) -> Result<(), String> {
    if v.first().is_none_or(|p| p.trim().is_empty()) {
        return Err(format!("{at}: the program, then its arguments"));
    }
    if v.len() > 32 {
        return Err(format!("{at}: at most 32 items"));
    }
    for a in v {
        if a.chars().count() > 400 || a.chars().any(deceptive) {
            return Err(format!("{at}: items of at most 400 plain characters"));
        }
    }
    Ok(())
}

fn name_like(at: &str, v: &str, max: usize, lower: bool) -> Result<(), String> {
    let ok = !v.is_empty()
        && v.len() <= max
        && v.bytes().all(|b| {
            (if lower { b.is_ascii_lowercase() } else { b.is_ascii_alphabetic() })
                || b.is_ascii_digit()
                || b == b'-'
                || b == b'_'
        });
    let letters = if lower { "lowercase letters" } else { "letters" };
    if ok { Ok(()) } else { Err(format!("{at}: {letters}, digits, - or _ (up to {max})")) }
}

fn id_field(at: &str, f: &Option<IdField>) -> Result<(), String> {
    let Some(f) = f else { return Ok(()) };
    text(&format!("{at}.label"), &f.label, 40)?;
    optional(&format!("{at}.hint"), &f.hint, 160)?;
    optional(&format!("{at}.placeholder"), &f.placeholder, 60)
}

impl Manifest {
    /// Reads and checks a manifest. The error names the field and is safe to show.
    pub fn parse(bytes: &[u8]) -> Result<Self, String> {
        // A file saved with a byte order mark still reads.
        let bytes = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes);
        let value: Value = serde_json::from_slice(bytes)
            .map_err(|e| format!("not valid JSON (line {}, column {})", e.line(), e.column()))?;
        let version = value.get("manifestVersion").and_then(Value::as_u64);
        if let Some(v) = version.filter(|v| *v != u64::from(MANIFEST_VERSION)) {
            return Err(format!("manifestVersion {v}: this relay reads version {MANIFEST_VERSION}"));
        }
        let m: Self = serde_json::from_value(value).map_err(|e| {
            let e: String = e.to_string().chars().filter(|c| !deceptive(*c)).take(160).collect();
            e
        })?;
        m.validate()?;
        Ok(m)
    }

    fn validate(&self) -> Result<(), String> {
        name_like("id", &self.id, 40, false)?;
        text("name", &self.name, 40)?;
        optional("description", &self.description, 200)?;
        optional("version", &self.version, 30)?;
        name_like("channel", &self.channel, 40, true)?;
        https("homepage", &self.homepage)?;
        command("command", &self.command)?;
        if let Some(i) = &self.icon {
            let path_ok = !i.path.is_empty()
                && i.path.len() <= 4000
                && i.path.bytes().all(|b| b"MmLlHhVvCcSsQqTtAaZz0123456789+-., eE".contains(&b));
            if !path_ok {
                return Err("icon.path: SVG path data (up to 4000 characters)".into());
            }
            if let Some(c) = &i.color
                && !(c.len() == 7 && c.starts_with('#') && c[1..].bytes().all(|b| b.is_ascii_hexdigit()))
            {
                return Err("icon.color: #rrggbb".into());
            }
        }
        if self.requires.len() > 8 {
            return Err("requires: at most 8 programs".into());
        }
        for (i, r) in self.requires.iter().enumerate() {
            text(&format!("requires[{i}].name"), &r.name, 40)?;
            command(&format!("requires[{i}].command"), std::slice::from_ref(&r.command))?;
            if !r.version_args.is_empty() {
                command(&format!("requires[{i}].versionArgs"), &r.version_args)?;
            }
            if let Some(min) = &r.min
                && (min.len() > 20 || min.split('.').any(|p| p.is_empty() || p.parse::<u32>().is_err()))
            {
                return Err(format!("requires[{i}].min: a version such as 24 or 24.1"));
            }
            https(&format!("requires[{i}].url"), &r.url)?;
        }
        if let Some(i) = &self.install {
            command("install.command", &i.command)?;
            text("install.creates", &i.creates, 200)?;
        }
        if self.login_steps.len() > 6 {
            return Err("loginSteps: at most 6 steps".into());
        }
        for (i, s) in self.login_steps.iter().enumerate() {
            text(&format!("loginSteps[{i}]"), s, 160)?;
        }
        id_field("people", &self.people)?;
        id_field("groups", &self.groups)?;
        if self.settings.len() > 20 {
            return Err("settings: at most 20".into());
        }
        let mut keys = HashSet::new();
        for (i, s) in self.settings.iter().enumerate() {
            let at = format!("settings[{i}]");
            name_like(&format!("{at}.key"), &s.key, 40, false)?;
            if RESERVED_SETTINGS.iter().any(|r| r.eq_ignore_ascii_case(&s.key)) {
                return Err(format!("{at}.key: {} is one of the relay's own settings", s.key));
            }
            if !keys.insert(s.key.as_str()) {
                return Err(format!("{at}.key: {} is there twice", s.key));
            }
            text(&format!("{at}.label"), &s.label, 40)?;
            optional(&format!("{at}.hint"), &s.hint, 160)?;
            optional(&format!("{at}.placeholder"), &s.placeholder, 60)?;
            if (s.kind == SettingKind::Choice) != !s.options.is_empty() || s.options.len() > 20 {
                return Err(format!("{at}.options: 1 to 20 options, for a choice only"));
            }
            for (j, o) in s.options.iter().enumerate() {
                text(&format!("{at}.options[{j}].value"), &o.value, 60)?;
                text(&format!("{at}.options[{j}].label"), &o.label, 40)?;
            }
            if let Some(d) = &s.default {
                if s.kind == SettingKind::Secret {
                    return Err(format!("{at}.default: a secret has none"));
                }
                s.value(d).map_err(|e| format!("{at}.default: {e}"))?;
            }
        }
        if let Some(c) = &self.check {
            text("check.sender", &c.sender, 64)?;
        }
        Ok(())
    }

    pub fn setting(&self, key: &str) -> Option<&Setting> {
        self.settings.iter().find(|s| s.key == key)
    }
}

impl Setting {
    /// Checks a value for this setting and returns it as stored. The error never repeats it.
    pub fn value(&self, v: &Value) -> Result<Value, String> {
        let string = |max: usize| -> Result<String, String> {
            let s = v.as_str().ok_or("expected text")?.trim();
            if s.chars().count() > max || s.chars().any(char::is_control) {
                return Err(format!("at most {max} characters on one line"));
            }
            Ok(s.to_string())
        };
        match self.kind {
            SettingKind::Text => string(500).map(Value::from),
            SettingKind::Secret => string(4096).map(Value::from),
            SettingKind::File | SettingKind::Folder => {
                let s = string(1000)?;
                if s.is_empty() || std::path::Path::new(&s).is_absolute() {
                    Ok(s.into())
                } else {
                    Err("an absolute path".into())
                }
            }
            SettingKind::Number => {
                v.as_f64().filter(|n| n.is_finite()).map(|_| v.clone()).ok_or("expected a number".into())
            }
            SettingKind::Switch => {
                v.as_bool().map(Value::from).ok_or_else(|| "expected on or off".to_string())
            }
            SettingKind::Choice => {
                let s = string(60)?;
                if self.options.iter().any(|o| o.value == s) {
                    Ok(s.into())
                } else {
                    Err("not one of the options".into())
                }
            }
        }
    }

    /// An invented value, for the quick check (which never sees a real setting).
    pub fn sample(&self) -> Value {
        if let Some(d) = &self.default {
            return d.clone();
        }
        match self.kind {
            SettingKind::Number => 1.into(),
            SettingKind::Switch => false.into(),
            SettingKind::Choice => self.options.first().map(|o| o.value.clone()).unwrap_or_default().into(),
            SettingKind::File | SettingKind::Folder => "".into(),
            SettingKind::Text | SettingKind::Secret => "conformance".into(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn base() -> Value {
        json!({
            "manifestVersion": 1, "id": "planes", "name": "Paper Planes", "channel": "planes",
            "command": ["node", "src/main.js"],
            "settings": [
                {"key": "token", "label": "Token", "type": "secret", "required": true},
                {"key": "speed", "label": "Speed", "type": "choice", "default": "slow",
                 "options": [{"value": "slow", "label": "Slow"}]}
            ]
        })
    }

    fn with(patch: impl FnOnce(&mut Value)) -> Result<Manifest, String> {
        let mut v = base();
        patch(&mut v);
        Manifest::parse(v.to_string().as_bytes())
    }

    #[test]
    fn reads_a_manifest_and_ignores_fields_it_does_not_know() {
        let m = with(|v| v["later"] = json!({"x": 1})).unwrap();
        assert_eq!((m.name.as_str(), m.settings.len()), ("Paper Planes", 2));
        assert!(Manifest::parse(format!("\u{feff}{}", base()).as_bytes()).is_ok());
    }

    #[test]
    fn refuses_text_that_could_deceive_or_flood_the_panel() {
        for bad in ["two\nlines", "right\u{202e}left", "zero\u{200b}width", "\u{7}", " ", &"x".repeat(41)] {
            assert!(with(|v| v["name"] = json!(bad)).is_err(), "{bad:?}");
        }
        assert!(with(|v| v["homepage"] = json!("javascript:alert(1)")).is_err());
        assert!(with(|v| v["homepage"] = json!("https://a.example@evil.example/")).is_err());
        assert!(with(|v| v["homepage"] = json!("https://example.com/x")).is_ok());
        assert!(with(|v| v["icon"] = json!({"path": "M0 0\"/><script>"})).is_err());
        assert!(with(|v| v["icon"] = json!({"path": "M0 0h4", "color": "red;x"})).is_err());
        assert!(with(|v| v["icon"] = json!({"path": "M0 0h4", "color": "#12abEF"})).is_ok());
    }

    #[test]
    fn a_connector_cannot_declare_the_relays_own_settings_or_a_secret_default() {
        assert!(with(|v| v["settings"][0]["key"] = json!("allowed")).unwrap_err().contains("own settings"));
        assert!(with(|v| v["settings"][0]["key"] = json!("AllowedGroups")).is_err());
        assert!(with(|v| v["settings"][0]["default"] = json!("hunter2")).unwrap_err().contains("secret"));
        assert!(with(|v| v["settings"][1]["default"] = json!("warp")).is_err());
        assert!(with(|v| v["settings"][1]["options"] = json!([])).is_err());
    }

    #[test]
    fn says_what_is_wrong_with_the_format() {
        assert!(Manifest::parse(b"{").unwrap_err().contains("line 1"));
        assert!(with(|v| v["manifestVersion"] = json!(2)).unwrap_err().contains("version 1"));
        assert!(with(|v| v["command"] = json!([])).unwrap_err().contains("command"));
        assert!(with(|v| v["command"] = json!("node main.js")).is_err());
    }

    #[test]
    fn checks_values_without_repeating_them() {
        let m = with(|_| {}).unwrap();
        let token = m.setting("token").unwrap();
        assert_eq!(token.value(&json!(" abc ")).unwrap(), json!("abc"));
        let e = token.value(&json!("line\nhunter2")).unwrap_err();
        assert!(!e.contains("hunter2"));
        assert!(m.setting("speed").unwrap().value(&json!("fast")).is_err());
        assert_eq!(token.sample(), json!("conformance"));
    }
}
