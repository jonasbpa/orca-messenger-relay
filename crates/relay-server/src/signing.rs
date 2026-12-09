//! Webhook call signatures as Standard Webhooks specifies (<https://www.standardwebhooks.com/>),
//! the scheme Orca checks when a webhook's card has a Standard Webhooks signing secret.
//!
//! Each call carries `webhook-id`, `webhook-timestamp` (Unix seconds) and `webhook-signature`:
//! `v1,` and the base64 HMAC-SHA256 of `<id>.<timestamp>.<body>`, keyed with the secret's
//! base64-decoded bytes (`whsec_` prefix removed).

use base64::Engine;
use base64::engine::general_purpose::{GeneralPurpose, GeneralPurposeConfig, STANDARD};
use base64::engine::{DecodePaddingMode, general_purpose};
use hmac::{Hmac, KeyInit, Mac};
use sha2::Sha256;

pub const ID_HEADER: &str = "webhook-id";
pub const TIMESTAMP_HEADER: &str = "webhook-timestamp";
pub const SIGNATURE_HEADER: &str = "webhook-signature";

/// Secrets are standard base64; accept them with or without padding.
const SECRET_BASE64: GeneralPurpose = GeneralPurpose::new(
    &base64::alphabet::STANDARD,
    GeneralPurposeConfig::new().with_decode_padding_mode(DecodePaddingMode::Indifferent),
);

/// A decoded signing secret. Its `Debug` never shows the key.
#[derive(Clone, PartialEq, Eq)]
pub struct SigningKey(Vec<u8>);

impl std::fmt::Debug for SigningKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("SigningKey(********)")
    }
}

impl SigningKey {
    /// Parses a secret as the Orca card shows it (`whsec_<base64>`; the prefix is optional).
    /// The error never repeats the secret.
    pub fn parse(secret: &str) -> Result<Self, String> {
        let s = secret.trim();
        let b64 = s.strip_prefix("whsec_").unwrap_or(s);
        let key = SECRET_BASE64.decode(b64).map_err(|_| {
            "must be the signing secret copied from the webhook's card (whsec_ and base64)".to_string()
        })?;
        if key.len() < 16 {
            return Err("is too short for a signing secret (at least 16 bytes once decoded)".into());
        }
        Ok(Self(key))
    }

    /// The `webhook-signature` value for one attempt.
    pub fn sign(&self, id: &str, timestamp: i64, body: &[u8]) -> String {
        let mut mac = <Hmac<Sha256> as KeyInit>::new_from_slice(&self.0).expect("HMAC takes any key length");
        mac.update(id.as_bytes());
        mac.update(b".");
        mac.update(timestamp.to_string().as_bytes());
        mac.update(b".");
        mac.update(body);
        format!("v1,{}", STANDARD.encode(mac.finalize().into_bytes()))
    }
}

/// A fresh `webhook-id` (`msg_` and 24 random bytes, URL-safe base64), kept across the retries
/// of one call so the receiver can tell a retry from a new call.
pub fn new_id() -> String {
    let mut bytes = [0u8; 24];
    if getrandom::fill(&mut bytes).is_err() {
        // No OS randomness: fall back to the clock, still unique enough for an id.
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or_default();
        bytes[..16].copy_from_slice(&nanos.to_le_bytes());
    }
    format!("msg_{}", general_purpose::URL_SAFE_NO_PAD.encode(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    // The published Standard Webhooks test vector (reference libraries' tests).
    const SECRET: &str = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
    const ID: &str = "msg_p5jXN8AQM9LWM0D4loKWxJek";
    const TS: i64 = 1_614_265_330;
    const BODY: &[u8] = br#"{"test": 2432232314}"#;
    const SIGNATURE: &str = "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=";

    #[test]
    fn signs_the_standard_webhooks_vector() {
        let key = SigningKey::parse(SECRET).unwrap();
        assert_eq!(key.sign(ID, TS, BODY), SIGNATURE);
        // The prefix is optional and surrounding whitespace (a pasted line) is ignored.
        let bare = SigningKey::parse(" MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw\n").unwrap();
        assert_eq!(bare.sign(ID, TS, BODY), SIGNATURE);
    }

    #[test]
    fn any_change_changes_the_signature() {
        let key = SigningKey::parse(SECRET).unwrap();
        assert_ne!(key.sign(ID, TS + 1, BODY), SIGNATURE);
        assert_ne!(key.sign("msg_other", TS, BODY), SIGNATURE);
        assert_ne!(key.sign(ID, TS, br#"{"test": 2432232315}"#), SIGNATURE);
    }

    #[test]
    fn refuses_malformed_secrets_without_echoing_them() {
        for bad in ["whsec_not base64!", "", "whsec_", "whsec_c2hvcnQ="] {
            let err = SigningKey::parse(bad).unwrap_err();
            let secret_part = bad.trim_start_matches("whsec_");
            assert!(secret_part.is_empty() || !err.contains(secret_part), "{err}");
        }
        assert_eq!(format!("{:?}", SigningKey::parse(SECRET).unwrap()), "SigningKey(********)");
    }

    #[test]
    fn ids_are_prefixed_and_unique() {
        let (a, b) = (new_id(), new_id());
        assert!(a.starts_with("msg_") && a.len() == 36, "{a}");
        assert_ne!(a, b);
    }
}
