package main

import (
	"fmt"
	"mime"
	"path/filepath"
	"strings"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waCommon"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	"google.golang.org/protobuf/proto"
)

// Pure mapping between whatsmeow messages and the protocol's neutral types. Everything here is
// covered by mapping_test.go and the conformance fixtures.

// maxInboundBytes caps media the connector stores; bigger files arrive with an error.
const maxInboundBytes = 25 << 20

// maxFileBytes caps files the bot sends (anything bigger should go as a link).
const maxFileBytes = 64 << 20

// dropReason says why a message is not forwarded ("" = forward it).
type dropReason string

const (
	dropNone       dropReason = ""
	dropOwn        dropReason = "own"
	dropGroup      dropReason = "group"
	dropBroadcast  dropReason = "broadcast"
	dropNotAllowed dropReason = "not-allowed"
	dropEmpty      dropReason = "empty"
)

// mapped is a message ready to forward, plus the media still to download.
type mapped struct {
	msg      inboundMessage
	download whatsmeow.DownloadableMessage
}

// mapMessage turns a WhatsApp message into an inbound message, or says why it is dropped.
// phone is the sender's resolved phone number (LID addressing already followed). With groups on,
// group messages are forwarded whoever wrote them, with Group and Mentioned set: the relay
// applies the group settings.
func mapMessage(evt *events.Message, phone string, allowed map[string]struct{}, own []types.JID, groups bool) (mapped, dropReason) {
	info := evt.Info
	group := info.IsGroup || info.Chat.Server == types.GroupServer
	switch {
	case info.IsFromMe:
		return mapped{}, dropOwn
	case group && !groups:
		return mapped{}, dropGroup
	case info.Chat.Server == types.BroadcastServer || info.Chat.Server == types.NewsletterServer:
		return mapped{}, dropBroadcast
	}
	if _, ok := allowed[phone]; !group && (!ok || phone == "") {
		return mapped{}, dropNotAllowed
	}
	sender := phone
	if sender == "" {
		// A group member whose number is not known (LID only): marked so it can never match a
		// phone number in the allowlist.
		sender = "lid:" + info.Sender.User
	}
	msg := inboundMessage{
		ID:         info.ID,
		Chat:       info.Chat.String(),
		Sender:     sender,
		SenderName: info.PushName,
		TS:         info.Timestamp.Unix(),
	}
	m := evt.Message
	if group {
		msg.Group = &groupInfo{}
		msg.Mentioned = mentionsOwn(m, own)
	}

	// Edits and deletes come as protocol messages about an earlier message.
	if pm := m.GetProtocolMessage(); pm != nil {
		switch pm.GetType() {
		case waE2E.ProtocolMessage_MESSAGE_EDIT:
			msg.ID = pm.GetKey().GetID()
			msg.Edited = true
			msg.Text, msg.Kind = extractText(pm.GetEditedMessage())
			return mapped{msg: msg}, dropNone
		case waE2E.ProtocolMessage_REVOKE:
			msg.ID = pm.GetKey().GetID()
			msg.Deleted = true
			msg.Kind = "text"
			return mapped{msg: msg}, dropNone
		default:
			return mapped{}, dropEmpty
		}
	}
	if m == nil || m.GetReactionMessage() != nil || m.GetPollUpdateMessage() != nil {
		return mapped{}, dropEmpty
	}

	msg.Text, msg.Kind = extractText(m)
	if evt.IsEdit {
		msg.Edited = true
	}
	if ci := quotedContext(m); ci != nil {
		q := &quoted{ID: ci.GetStanzaID(), From: quotedFrom(ci, own...)}
		if group && q.From != "bot" {
			// In a group the quoted member is not necessarily the one writing.
			q.From = "unknown"
		}
		q.Text, _ = extractText(ci.GetQuotedMessage())
		msg.Quoted = q
	}
	switch {
	case m.GetLocationMessage() != nil:
		l := m.GetLocationMessage()
		msg.Location = &location{Latitude: l.GetDegreesLatitude(), Longitude: l.GetDegreesLongitude(), Name: l.GetName(), Address: l.GetAddress()}
	case m.GetLiveLocationMessage() != nil:
		l := m.GetLiveLocationMessage()
		msg.Location = &location{Latitude: l.GetDegreesLatitude(), Longitude: l.GetDegreesLongitude()}
	case m.GetContactMessage() != nil:
		msg.Contacts = []contact{contactFrom(m.GetContactMessage())}
	case m.GetContactsArrayMessage() != nil:
		for _, c := range m.GetContactsArrayMessage().GetContacts() {
			msg.Contacts = append(msg.Contacts, contactFrom(c))
		}
	}
	media, download := mediaPlan(m)
	msg.Media = media
	if m.GetStickerMessage() != nil {
		msg.Sticker = &sticker{Animated: m.GetStickerMessage().GetIsAnimated()}
	}
	return mapped{msg: msg, download: download}, dropNone
}

// extractText returns the text or caption of a message and its kind.
func extractText(m *waE2E.Message) (text, kind string) {
	switch {
	case m == nil:
		return "", "unknown"
	case m.GetConversation() != "":
		return m.GetConversation(), "text"
	case m.GetExtendedTextMessage() != nil:
		return m.GetExtendedTextMessage().GetText(), "text"
	case m.GetImageMessage() != nil:
		return m.GetImageMessage().GetCaption(), "image"
	case m.GetAudioMessage() != nil:
		return "", "audio"
	case m.GetDocumentMessage() != nil:
		return m.GetDocumentMessage().GetCaption(), "document"
	case m.GetStickerMessage() != nil:
		return "", "sticker"
	case m.GetLocationMessage() != nil:
		return m.GetLocationMessage().GetComment(), "location"
	case m.GetLiveLocationMessage() != nil:
		return m.GetLiveLocationMessage().GetCaption(), "location"
	case m.GetContactMessage() != nil, m.GetContactsArrayMessage() != nil:
		return "", "contact"
	case m.GetVideoMessage() != nil:
		return m.GetVideoMessage().GetCaption(), "unknown"
	default:
		return "", "unknown"
	}
}

// quotedContext is the context of the message this one quotes, or nil.
func quotedContext(m *waE2E.Message) *waE2E.ContextInfo {
	for _, ci := range contexts(m) {
		if ci.GetStanzaID() != "" {
			return ci
		}
	}
	return nil
}

// contexts are the context infos a message may carry (mentions, quotes).
func contexts(m *waE2E.Message) []*waE2E.ContextInfo {
	if m == nil {
		return nil
	}
	return []*waE2E.ContextInfo{
		m.GetExtendedTextMessage().GetContextInfo(),
		m.GetImageMessage().GetContextInfo(),
		m.GetAudioMessage().GetContextInfo(),
		m.GetDocumentMessage().GetContextInfo(),
		m.GetVideoMessage().GetContextInfo(),
		m.GetStickerMessage().GetContextInfo(),
		m.GetLocationMessage().GetContextInfo(),
		m.GetContactMessage().GetContextInfo(),
	}
}

// mentionsOwn says whether a message mentions this linked number (phone or LID) or quotes one
// of its messages.
func mentionsOwn(m *waE2E.Message, own []types.JID) bool {
	isOwn := func(raw string) bool {
		jid, err := types.ParseJID(raw)
		if err != nil || jid.User == "" {
			return false
		}
		for _, o := range own {
			if o.User != "" && o.User == jid.User {
				return true
			}
		}
		return false
	}
	for _, ci := range contexts(m) {
		if ci == nil {
			continue
		}
		for _, jid := range ci.GetMentionedJID() {
			if isOwn(jid) {
				return true
			}
		}
		if ci.GetStanzaID() != "" && isOwn(ci.GetParticipant()) {
			return true
		}
	}
	return false
}

// quotedFrom says who wrote a quoted message in a direct chat: "bot" when the quoted participant
// is this linked number (phone or LID), otherwise the owner.
func quotedFrom(ci *waE2E.ContextInfo, own ...types.JID) string {
	participant, err := types.ParseJID(ci.GetParticipant())
	if err == nil && participant.User != "" {
		for _, jid := range own {
			if jid.User != "" && jid.User == participant.User {
				return "bot"
			}
		}
	}
	return "owner"
}

// mediaPlan describes the media of a message and what to download. Videos and declared
// oversized files come back with an error and nothing to download.
func mediaPlan(m *waE2E.Message) (*inboundMedia, whatsmeow.DownloadableMessage) {
	var (
		target whatsmeow.DownloadableMessage
		media  inboundMedia
	)
	switch {
	case m.GetAudioMessage() != nil:
		a := m.GetAudioMessage()
		target, media.Mime, media.Seconds, media.Voice, media.Size = a, a.GetMimetype(), a.GetSeconds(), a.GetPTT(), a.GetFileLength()
	case m.GetImageMessage() != nil:
		i := m.GetImageMessage()
		target, media.Mime, media.Size = i, i.GetMimetype(), i.GetFileLength()
	case m.GetDocumentMessage() != nil:
		d := m.GetDocumentMessage()
		target, media.Mime, media.FileName, media.Size = d, d.GetMimetype(), d.GetFileName(), d.GetFileLength()
	case m.GetStickerMessage() != nil:
		s := m.GetStickerMessage()
		target, media.Mime, media.Size = s, s.GetMimetype(), s.GetFileLength()
	case m.GetVideoMessage() != nil:
		return &inboundMedia{Mime: m.GetVideoMessage().GetMimetype(), Error: "video is not supported"}, nil
	default:
		return nil, nil
	}
	if media.Mime == "" {
		media.Mime = "application/octet-stream"
	}
	if media.Size > maxInboundBytes {
		media.Error = "file is too large"
		return &media, nil
	}
	return &media, target
}

func contactFrom(c *waE2E.ContactMessage) contact {
	return contact{Name: c.GetDisplayName(), Phones: vcardPhones(c.GetVcard()), Vcard: c.GetVcard()}
}

// vcardPhones lists the TEL values of a vCard.
func vcardPhones(vcard string) []string {
	phones := []string{}
	for _, line := range strings.Split(strings.ReplaceAll(vcard, "\r\n", "\n"), "\n") {
		key, value, ok := strings.Cut(line, ":")
		if !ok {
			continue
		}
		name := strings.ToUpper(strings.SplitN(key, ";", 2)[0])
		if strings.HasSuffix(name, "TEL") && strings.TrimSpace(value) != "" {
			phones = append(phones, strings.TrimSpace(value))
		}
	}
	return phones
}

// buildVcard is the vCard of a contact the bot sends.
func buildVcard(name, phone string) string {
	digits := digitsOnly(phone)
	return fmt.Sprintf("BEGIN:VCARD\nVERSION:3.0\nFN:%s\nTEL;type=CELL;waid=%s:%s\nEND:VCARD", name, digits, phone)
}

func digitsOnly(s string) string {
	var b strings.Builder
	for _, r := range s {
		if r >= '0' && r <= '9' {
			b.WriteRune(r)
		}
	}
	return b.String()
}

func safeName(id string) string {
	var b strings.Builder
	for _, r := range id {
		if (r >= 'A' && r <= 'Z') || (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
		}
	}
	if b.Len() == 0 {
		return fmt.Sprintf("media-%d", time.Now().UnixNano())
	}
	return b.String()
}

func extensionFor(mimeType, fileName string) string {
	if ext := filepath.Ext(fileName); ext != "" && len(ext) <= 8 {
		return strings.ToLower(ext)
	}
	base := strings.TrimSpace(strings.SplitN(mimeType, ";", 2)[0])
	switch base {
	case "audio/ogg":
		return ".ogg"
	case "audio/mpeg":
		return ".mp3"
	case "audio/mp4":
		return ".m4a"
	case "image/jpeg":
		return ".jpg"
	case "image/png":
		return ".png"
	case "image/webp":
		return ".webp"
	case "application/pdf":
		return ".pdf"
	}
	if exts, _ := mime.ExtensionsByType(base); len(exts) > 0 {
		return exts[0]
	}
	return ".bin"
}

// quoting makes a message a reply to the owner's message replyTo. In a direct chat the quoted
// message's sender is the chat itself.
func quoting(chat types.JID, replyTo string) *waE2E.ContextInfo {
	if replyTo == "" {
		return nil
	}
	return &waE2E.ContextInfo{
		StanzaID:      proto.String(replyTo),
		Participant:   proto.String(chat.ToNonAD().String()),
		QuotedMessage: &waE2E.Message{Conversation: proto.String("")},
	}
}

func textMessage(chat types.JID, text, replyTo string) *waE2E.Message {
	if ci := quoting(chat, replyTo); ci != nil {
		return &waE2E.Message{ExtendedTextMessage: &waE2E.ExtendedTextMessage{Text: proto.String(text), ContextInfo: ci}}
	}
	return &waE2E.Message{Conversation: proto.String(text)}
}

// key addresses a message in a direct chat: fromMe for the bot's own, else the owner's.
func key(chat types.JID, id string, fromMe bool) *waCommon.MessageKey {
	return &waCommon.MessageKey{RemoteJID: proto.String(chat.String()), FromMe: proto.Bool(fromMe), ID: proto.String(id)}
}

func reactionMessage(chat types.JID, id, emoji string) *waE2E.Message {
	return &waE2E.Message{ReactionMessage: &waE2E.ReactionMessage{
		Key:               key(chat, id, false),
		Text:              proto.String(emoji),
		SenderTimestampMS: proto.Int64(time.Now().UnixMilli()),
	}}
}

func editMessage(chat types.JID, id, text string) *waE2E.Message {
	return &waE2E.Message{EditedMessage: &waE2E.FutureProofMessage{Message: &waE2E.Message{
		ProtocolMessage: &waE2E.ProtocolMessage{
			Key:           key(chat, id, true),
			Type:          waE2E.ProtocolMessage_MESSAGE_EDIT.Enum(),
			EditedMessage: &waE2E.Message{Conversation: proto.String(text)},
			TimestampMS:   proto.Int64(time.Now().UnixMilli()),
		},
	}}}
}

func revokeMessage(chat types.JID, id string) *waE2E.Message {
	return &waE2E.Message{ProtocolMessage: &waE2E.ProtocolMessage{
		Type: waE2E.ProtocolMessage_REVOKE.Enum(),
		Key:  key(chat, id, true),
	}}
}

func locationMessage(chat types.JID, lat, lon float64, name, address, replyTo string) *waE2E.Message {
	return &waE2E.Message{LocationMessage: &waE2E.LocationMessage{
		DegreesLatitude:  proto.Float64(lat),
		DegreesLongitude: proto.Float64(lon),
		Name:             optional(name),
		Address:          optional(address),
		ContextInfo:      quoting(chat, replyTo),
	}}
}

func contactMessage(chat types.JID, name, vcard, replyTo string) *waE2E.Message {
	return &waE2E.Message{ContactMessage: &waE2E.ContactMessage{
		DisplayName: proto.String(name),
		Vcard:       proto.String(vcard),
		ContextInfo: quoting(chat, replyTo),
	}}
}

// mediaMessage wraps an upload as a photo, a document or a sticker.
func mediaMessage(chat types.JID, up whatsmeow.UploadResponse, kind, mimeType, fileName, caption, replyTo string) *waE2E.Message {
	ci := quoting(chat, replyTo)
	switch kind {
	case "photo":
		return &waE2E.Message{ImageMessage: &waE2E.ImageMessage{
			URL: proto.String(up.URL), DirectPath: proto.String(up.DirectPath), MediaKey: up.MediaKey,
			Mimetype: proto.String(mimeType), FileEncSHA256: up.FileEncSHA256, FileSHA256: up.FileSHA256,
			FileLength: proto.Uint64(up.FileLength), Caption: optional(caption), ContextInfo: ci,
		}}
	case "sticker":
		return &waE2E.Message{StickerMessage: &waE2E.StickerMessage{
			URL: proto.String(up.URL), DirectPath: proto.String(up.DirectPath), MediaKey: up.MediaKey,
			Mimetype: proto.String("image/webp"), FileEncSHA256: up.FileEncSHA256, FileSHA256: up.FileSHA256,
			FileLength: proto.Uint64(up.FileLength), ContextInfo: ci,
		}}
	default:
		return &waE2E.Message{DocumentMessage: &waE2E.DocumentMessage{
			URL: proto.String(up.URL), DirectPath: proto.String(up.DirectPath), MediaKey: up.MediaKey,
			Mimetype: proto.String(mimeType), FileEncSHA256: up.FileEncSHA256, FileSHA256: up.FileSHA256,
			FileLength: proto.Uint64(up.FileLength), FileName: proto.String(fileName), Caption: optional(caption),
			ContextInfo: ci,
		}}
	}
}

func optional(s string) *string {
	if strings.TrimSpace(s) == "" {
		return nil
	}
	return proto.String(s)
}
