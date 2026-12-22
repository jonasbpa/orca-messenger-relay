//! Pure mapping between whatsapp-rust protobuf messages and the protocol's neutral types.

use relay_connector::{Contact, Group, Inbound, Location, Media, MessageKind, Quoted, Sticker};
use wa::message::protocol_message::Type as ProtocolType;
use whatsapp_rust::waproto::whatsapp as wa;

/// Media bigger than this is not stored; the message arrives with an error.
pub const MAX_INBOUND_BYTES: u64 = 25 << 20;
/// Files the bot sends are capped here.
pub const MAX_FILE_BYTES: u64 = 64 << 20;

/// Where a received message came from.
#[derive(Debug, Clone, Default)]
pub struct Origin {
    pub id: String,
    pub chat: String,
    /// The sender's phone number (LID addressing already followed); empty when unknown.
    pub phone: String,
    /// The sender's own user part (a LID when the number is unknown), for group members.
    pub sender_user: String,
    pub sender_jid: String,
    pub push_name: String,
    pub ts: i64,
    pub from_me: bool,
    pub group: bool,
    pub broadcast: bool,
}

/// Why a message is not forwarded.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Drop {
    Own,
    Group,
    Broadcast,
    NotAllowed,
    Empty,
}

/// Which media of a message to download, if any.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MediaPart {
    Image,
    Audio,
    Document,
    Sticker,
}

pub struct Mapped {
    pub message: Inbound,
    pub download: Option<MediaPart>,
}

/// Unwraps ephemeral, view-once, edited and document-with-caption wrappers.
pub fn base(m: &wa::Message) -> &wa::Message {
    let mut cur = m;
    for _ in 0..8 {
        let next = cur
            .ephemeral_message
            .as_option()
            .and_then(|f| f.message.as_option())
            .or_else(|| cur.view_once_message.as_option().and_then(|f| f.message.as_option()))
            .or_else(|| cur.view_once_message_v2.as_option().and_then(|f| f.message.as_option()))
            .or_else(|| cur.document_with_caption_message.as_option().and_then(|f| f.message.as_option()))
            .or_else(|| cur.edited_message.as_option().and_then(|f| f.message.as_option()))
            .or_else(|| cur.device_sent_message.as_option().and_then(|f| f.message.as_option()));
        match next {
            Some(n) => cur = n,
            None => break,
        }
    }
    cur
}

/// Text or caption of a message, and its kind.
pub fn text_of(m: &wa::Message) -> (String, MessageKind) {
    if let Some(t) = &m.conversation
        && !t.is_empty()
    {
        return (t.clone(), MessageKind::Text);
    }
    if let Some(e) = m.extended_text_message.as_option() {
        return (e.text.clone().unwrap_or_default(), MessageKind::Text);
    }
    if let Some(i) = m.image_message.as_option() {
        return (i.caption.clone().unwrap_or_default(), MessageKind::Image);
    }
    if m.audio_message.is_set() {
        return (String::new(), MessageKind::Audio);
    }
    if let Some(d) = m.document_message.as_option() {
        return (d.caption.clone().unwrap_or_default(), MessageKind::Document);
    }
    if m.sticker_message.is_set() {
        return (String::new(), MessageKind::Sticker);
    }
    if let Some(l) = m.location_message.as_option() {
        return (l.comment.clone().unwrap_or_default(), MessageKind::Location);
    }
    if let Some(l) = m.live_location_message.as_option() {
        return (l.caption.clone().unwrap_or_default(), MessageKind::Location);
    }
    if m.contact_message.is_set() || m.contacts_array_message.is_set() {
        return (String::new(), MessageKind::Contact);
    }
    if let Some(v) = m.video_message.as_option() {
        return (v.caption.clone().unwrap_or_default(), MessageKind::Unknown);
    }
    (String::new(), MessageKind::Unknown)
}

fn context(m: &wa::Message) -> Option<&wa::ContextInfo> {
    let candidates = [
        m.extended_text_message.as_option().and_then(|x| x.context_info.as_option()),
        m.image_message.as_option().and_then(|x| x.context_info.as_option()),
        m.audio_message.as_option().and_then(|x| x.context_info.as_option()),
        m.document_message.as_option().and_then(|x| x.context_info.as_option()),
        m.video_message.as_option().and_then(|x| x.context_info.as_option()),
        m.sticker_message.as_option().and_then(|x| x.context_info.as_option()),
        m.location_message.as_option().and_then(|x| x.context_info.as_option()),
        m.contact_message.as_option().and_then(|x| x.context_info.as_option()),
    ];
    candidates.into_iter().flatten().find(|c| c.stanza_id.as_deref().is_some_and(|s| !s.is_empty()))
}

/// Whether a group message mentions the bot or replies to one of its messages.
pub fn mentions_own(m: &wa::Message, own_users: &[String]) -> bool {
    let is_own = |jid: &str| {
        let u = user_of(jid);
        !u.is_empty() && own_users.iter().any(|o| o == u)
    };
    let contexts = [
        m.extended_text_message.as_option().and_then(|x| x.context_info.as_option()),
        m.image_message.as_option().and_then(|x| x.context_info.as_option()),
        m.audio_message.as_option().and_then(|x| x.context_info.as_option()),
        m.document_message.as_option().and_then(|x| x.context_info.as_option()),
        m.video_message.as_option().and_then(|x| x.context_info.as_option()),
        m.sticker_message.as_option().and_then(|x| x.context_info.as_option()),
        m.location_message.as_option().and_then(|x| x.context_info.as_option()),
        m.contact_message.as_option().and_then(|x| x.context_info.as_option()),
    ];
    contexts.into_iter().flatten().any(|ci| {
        ci.mentioned_jid.iter().any(|j| is_own(j))
            || (ci.stanza_id.as_deref().is_some_and(|s| !s.is_empty())
                && ci.participant.as_deref().is_some_and(is_own))
    })
}

fn user_of(jid: &str) -> &str {
    jid.split('@').next().unwrap_or("").split(':').next().unwrap_or("")
}

/// TEL values of a vCard.
pub fn vcard_phones(vcard: &str) -> Vec<String> {
    vcard
        .lines()
        .filter_map(|line| {
            let (key, value) = line.split_once(':')?;
            let name = key.split(';').next()?.to_ascii_uppercase();
            (name.ends_with("TEL") && !value.trim().is_empty()).then(|| value.trim().to_string())
        })
        .collect()
}

pub fn build_vcard(name: &str, phone: &str) -> String {
    let digits: String = phone.chars().filter(char::is_ascii_digit).collect();
    format!("BEGIN:VCARD\nVERSION:3.0\nFN:{name}\nTEL;type=CELL;waid={digits}:{phone}\nEND:VCARD")
}

fn contact(c: &wa::message::ContactMessage) -> Contact {
    let vcard = c.vcard.clone().unwrap_or_default();
    let mut out = Contact::new(c.display_name.clone().unwrap_or_default(), vcard_phones(&vcard));
    out.vcard = (!vcard.is_empty()).then_some(vcard);
    out
}

fn media(mime: Option<&String>, size: Option<u64>, default_mime: &str) -> Media {
    let mut m = Media::new(mime.filter(|m| !m.is_empty()).cloned().unwrap_or_else(|| default_mime.into()));
    m.size = size;
    if size.is_some_and(|s| s > MAX_INBOUND_BYTES) {
        m.error = Some("file is too large".into());
    }
    m
}

/// Turns a WhatsApp message into an inbound message, or says why it is dropped. With `groups`
/// on, group messages are forwarded whoever wrote them, with `group` and `mentioned` set: the
/// relay applies the group settings (as the whatsmeow connector does).
pub fn map(
    raw: &wa::Message,
    origin: &Origin,
    allowed: &[String],
    own_users: &[String],
    groups: bool,
) -> Result<Mapped, Drop> {
    if origin.from_me {
        return Err(Drop::Own);
    }
    if origin.group && !groups {
        return Err(Drop::Group);
    }
    if origin.broadcast {
        return Err(Drop::Broadcast);
    }
    if !origin.group && (origin.phone.is_empty() || !allowed.iter().any(|a| a == &origin.phone)) {
        return Err(Drop::NotAllowed);
    }
    // A group member whose number is not known (LID only) is marked so it can never match a
    // phone number in the allowlist.
    let sender =
        if origin.phone.is_empty() { format!("lid:{}", origin.sender_user) } else { origin.phone.clone() };
    let mut msg = Inbound::new(origin.id.clone(), origin.chat.clone(), sender, origin.ts);
    msg.sender_name = (!origin.push_name.is_empty()).then(|| origin.push_name.clone());
    let edited_wrapper = raw.edited_message.is_set();
    let m = base(raw);
    if origin.group {
        msg.group = Some(Group::named(None));
        msg.mentioned = mentions_own(m, own_users);
    }

    if let Some(pm) = m.protocol_message.as_option() {
        let target = pm.key.as_option().and_then(|k| k.id.clone()).unwrap_or_else(|| origin.id.clone());
        return match pm.r#type {
            Some(ProtocolType::MESSAGE_EDIT) => {
                let (text, kind) =
                    pm.edited_message.as_option().map(|e| text_of(base(e))).unwrap_or_default();
                msg.id = target;
                msg.text = text;
                msg.kind = kind;
                msg.edited = true;
                Ok(Mapped { message: msg, download: None })
            }
            Some(ProtocolType::REVOKE) => {
                msg.id = target;
                msg.kind = MessageKind::Text;
                msg.deleted = true;
                Ok(Mapped { message: msg, download: None })
            }
            _ => Err(Drop::Empty),
        };
    }
    if m.reaction_message.is_set() || m.poll_update_message.is_set() || m.enc_reaction_message.is_set() {
        return Err(Drop::Empty);
    }
    let (text, kind) = text_of(m);
    msg.text = text;
    msg.kind = kind;
    msg.edited = edited_wrapper;
    if let Some(ci) = context(m) {
        let mut q = Quoted::new(ci.stanza_id.clone().unwrap_or_default());
        let quoted_text =
            ci.quoted_message.as_option().map(|qm| text_of(base(qm)).0).filter(|t| !t.is_empty());
        q.text = quoted_text;
        let participant = ci.participant.as_deref().map(user_of).unwrap_or("");
        let own = !participant.is_empty() && own_users.iter().any(|u| u == participant);
        // In a group the quoted member is not necessarily the one writing.
        q.from = Some(
            if own {
                "bot"
            } else if origin.group {
                "unknown"
            } else {
                "owner"
            }
            .into(),
        );
        msg.quoted = Some(q);
    }

    let mut download = None;
    if let Some(a) = m.audio_message.as_option() {
        let mut md = media(a.mimetype.as_ref(), a.file_length, "audio/ogg");
        md.seconds = a.seconds;
        md.voice = a.ptt.unwrap_or(false);
        download = md.error.is_none().then_some(MediaPart::Audio);
        msg.media = Some(md);
    } else if let Some(i) = m.image_message.as_option() {
        let md = media(i.mimetype.as_ref(), i.file_length, "image/jpeg");
        download = md.error.is_none().then_some(MediaPart::Image);
        msg.media = Some(md);
    } else if let Some(d) = m.document_message.as_option() {
        let mut md = media(d.mimetype.as_ref(), d.file_length, "application/octet-stream");
        md.file_name = d.file_name.clone();
        download = md.error.is_none().then_some(MediaPart::Document);
        msg.media = Some(md);
    } else if let Some(s) = m.sticker_message.as_option() {
        let md = media(s.mimetype.as_ref(), s.file_length, "image/webp");
        download = md.error.is_none().then_some(MediaPart::Sticker);
        msg.media = Some(md);
        let mut st = Sticker::default();
        st.animated = s.is_animated.unwrap_or(false);
        msg.sticker = Some(st);
    } else if let Some(v) = m.video_message.as_option() {
        let mut md = Media::new(v.mimetype.clone().unwrap_or_else(|| "video/mp4".into()));
        md.error = Some("video is not supported".into());
        msg.media = Some(md);
    }
    if let Some(l) = m.location_message.as_option() {
        let mut loc =
            Location::new(l.degrees_latitude.unwrap_or_default(), l.degrees_longitude.unwrap_or_default());
        loc.name = l.name.clone().filter(|s| !s.is_empty());
        loc.address = l.address.clone().filter(|s| !s.is_empty());
        msg.location = Some(loc);
    } else if let Some(l) = m.live_location_message.as_option() {
        msg.location = Some(Location::new(
            l.degrees_latitude.unwrap_or_default(),
            l.degrees_longitude.unwrap_or_default(),
        ));
    }
    if let Some(c) = m.contact_message.as_option() {
        msg.contacts = Some(vec![contact(c)]);
    } else if let Some(arr) = m.contacts_array_message.as_option() {
        msg.contacts = Some(arr.contacts.iter().map(contact).collect());
    }
    Ok(Mapped { message: msg, download })
}

pub fn extension_for(mime: &str, file_name: Option<&str>) -> String {
    if let Some((_, ext)) = file_name.and_then(|n| n.rsplit_once('.'))
        && (1..=8).contains(&ext.len())
        && ext.chars().all(|c| c.is_ascii_alphanumeric())
    {
        return format!(".{}", ext.to_ascii_lowercase());
    }
    match mime.split(';').next().unwrap_or("").trim() {
        "audio/ogg" => ".ogg",
        "audio/mpeg" => ".mp3",
        "audio/mp4" => ".m4a",
        "image/jpeg" => ".jpg",
        "image/png" => ".png",
        "image/webp" => ".webp",
        "application/pdf" => ".pdf",
        _ => ".bin",
    }
    .into()
}

pub fn safe_name(id: &str) -> String {
    let s: String = id.chars().filter(char::is_ascii_alphanumeric).collect();
    if s.is_empty() { "media".into() } else { s }
}

#[cfg(test)]
mod tests {
    use super::*;
    use whatsapp_rust::waproto::protobuf::MessageField;

    fn origin() -> Origin {
        Origin {
            id: "ABC".into(),
            chat: "15551234567@s.whatsapp.net".into(),
            phone: "15551234567".into(),
            push_name: "Alex".into(),
            ts: 1_700_000_000,
            ..Origin::default()
        }
    }

    fn allowed() -> Vec<String> {
        vec!["15551234567".into()]
    }

    fn text(t: &str) -> wa::Message {
        let mut m = wa::Message::default();
        m.conversation = Some(t.into());
        m
    }

    #[test]
    fn forwards_group_messages_with_groups_on_marking_mentions() {
        let mut o = origin();
        o.group = true;
        o.chat = "120363000000000000@g.us".into();
        o.phone = String::new();
        o.sender_user = "987654321".into();
        // Anyone in the group: the relay applies allowedGroups and groupSenders.
        let plain = map(&text("chatter"), &o, &allowed(), &["15550000002".into()], true).unwrap().message;
        assert!(plain.group.is_some());
        assert!(!plain.mentioned);
        assert_eq!(plain.sender, "lid:987654321");
        assert_eq!(plain.chat, "120363000000000000@g.us");

        let mut m = wa::Message::default();
        let mut ext = wa::message::ExtendedTextMessage::default();
        ext.text = Some("@bot hi".into());
        let mut ci = wa::ContextInfo::default();
        ci.mentioned_jid = vec!["15550000002@s.whatsapp.net".into()];
        ext.context_info = MessageField::some(ci);
        m.extended_text_message = MessageField::some(ext);
        o.phone = "15551112222".into();
        let mentioned = map(&m, &o, &allowed(), &["15550000002".into()], true).unwrap().message;
        assert!(mentioned.mentioned);
        assert_eq!(mentioned.sender, "15551112222");

        // A reply to the bot's own message counts as a mention; another member's quote is unknown.
        let mut m = wa::Message::default();
        let mut ext = wa::message::ExtendedTextMessage::default();
        ext.text = Some("yes".into());
        let mut ci = wa::ContextInfo::default();
        ci.stanza_id = Some("Q1".into());
        ci.participant = Some("15550000002@s.whatsapp.net".into());
        ext.context_info = MessageField::some(ci);
        m.extended_text_message = MessageField::some(ext);
        let reply = map(&m, &o, &allowed(), &["15550000002".into()], true).unwrap().message;
        assert!(reply.mentioned);
        assert_eq!(reply.quoted.unwrap().from.as_deref(), Some("bot"));
    }

    #[test]
    fn maps_text_and_drops_what_is_not_for_the_bot() {
        let mapped = map(&text("hi"), &origin(), &allowed(), &[], false).unwrap();
        assert_eq!((mapped.message.text.as_str(), mapped.message.kind), ("hi", MessageKind::Text));
        assert_eq!(mapped.message.sender_name.as_deref(), Some("Alex"));
        let mut o = origin();
        o.from_me = true;
        assert_eq!(map(&text("x"), &o, &allowed(), &[], false).err(), Some(Drop::Own));
        let mut o = origin();
        o.group = true;
        assert_eq!(map(&text("x"), &o, &allowed(), &[], false).err(), Some(Drop::Group));
        let mut o = origin();
        o.phone = "1".into();
        assert_eq!(map(&text("x"), &o, &allowed(), &[], false).err(), Some(Drop::NotAllowed));
    }

    #[test]
    fn maps_quotes_media_and_protocol_messages() {
        let mut ci = wa::ContextInfo::default();
        ci.stanza_id = Some("Q1".into());
        ci.participant = Some("15559876543@s.whatsapp.net".into());
        ci.quoted_message = MessageField::some(text("ready"));
        let mut ext = wa::message::ExtendedTextMessage::default();
        ext.text = Some("ok".into());
        ext.context_info = MessageField::some(ci);
        let mut m = wa::Message::default();
        m.extended_text_message = MessageField::some(ext);
        let q =
            map(&m, &origin(), &allowed(), &["15559876543".into()], false).unwrap().message.quoted.unwrap();
        assert_eq!((q.id.as_str(), q.text.as_deref(), q.from.as_deref()), ("Q1", Some("ready"), Some("bot")));

        let mut audio = wa::message::AudioMessage::default();
        audio.ptt = Some(true);
        audio.seconds = Some(3);
        let mut m = wa::Message::default();
        m.audio_message = MessageField::some(audio);
        let mapped = map(&m, &origin(), &allowed(), &[], false).unwrap();
        assert_eq!(mapped.download, Some(MediaPart::Audio));
        assert!(mapped.message.media.unwrap().voice);

        let mut key = wa::MessageKey::default();
        key.id = Some("ORIG".into());
        let mut pm = wa::message::ProtocolMessage::default();
        pm.r#type = Some(ProtocolType::REVOKE);
        pm.key = MessageField::some(key);
        let mut m = wa::Message::default();
        m.protocol_message = MessageField::some(pm);
        let del = map(&m, &origin(), &allowed(), &[], false).unwrap().message;
        assert!(del.deleted);
        assert_eq!(del.id, "ORIG");
    }

    #[test]
    fn helpers() {
        assert_eq!(vcard_phones(&build_vcard("Sam", "+1 555")), vec!["+1 555"]);
        assert_eq!(extension_for("audio/ogg; codecs=opus", None), ".ogg");
        assert_eq!(extension_for("x/y", Some("a.PDF")), ".pdf");
        assert_eq!(safe_name("3EB0-AB"), "3EB0AB");
    }
}
