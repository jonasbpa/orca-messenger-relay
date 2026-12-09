package main

import (
	"testing"
	"time"

	"go.mau.fi/whatsmeow/proto/waCommon"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	"google.golang.org/protobuf/proto"
)

var (
	owner   = types.JID{User: "15551234567", Server: types.DefaultUserServer}
	ownJID  = types.JID{User: "15559876543", Server: types.DefaultUserServer}
	allowed = map[string]struct{}{"15551234567": {}}
)

func event(m *waE2E.Message) *events.Message {
	return &events.Message{
		Info: types.MessageInfo{
			MessageSource: types.MessageSource{Chat: owner, Sender: owner},
			ID:            "ABC123", PushName: "Alex", Timestamp: time.Unix(1700000000, 0),
		},
		Message: m,
	}
}

func TestDigitsOnly(t *testing.T) {
	if got := digitsOnly(" +1 (555) 123-4567 "); got != "15551234567" {
		t.Fatalf("digitsOnly = %q", got)
	}
}

func TestMapText(t *testing.T) {
	m, drop := mapMessage(event(&waE2E.Message{Conversation: proto.String("hi")}), "15551234567", allowed, nil)
	if drop != dropNone {
		t.Fatalf("dropped: %s", drop)
	}
	if m.msg.Text != "hi" || m.msg.Kind != "text" || m.msg.Sender != "15551234567" || m.msg.SenderName != "Alex" || m.msg.TS != 1700000000 {
		t.Fatalf("unexpected %+v", m.msg)
	}
	if m.msg.Chat != "15551234567@s.whatsapp.net" || m.msg.ID != "ABC123" {
		t.Fatalf("unexpected ids %+v", m.msg)
	}
}

func TestMapDrops(t *testing.T) {
	text := &waE2E.Message{Conversation: proto.String("hi")}
	if _, drop := mapMessage(event(text), "15550000000", allowed, nil); drop != dropNotAllowed {
		t.Fatalf("stranger: %s", drop)
	}
	if _, drop := mapMessage(event(text), "", allowed, nil); drop != dropNotAllowed {
		t.Fatalf("unresolved: %s", drop)
	}
	own := event(text)
	own.Info.IsFromMe = true
	if _, drop := mapMessage(own, "15551234567", allowed, nil); drop != dropOwn {
		t.Fatalf("own: %s", drop)
	}
	group := event(text)
	group.Info.IsGroup = true
	if _, drop := mapMessage(group, "15551234567", allowed, nil); drop != dropGroup {
		t.Fatalf("group: %s", drop)
	}
	status := event(text)
	status.Info.Chat = types.StatusBroadcastJID
	if _, drop := mapMessage(status, "15551234567", allowed, nil); drop != dropBroadcast {
		t.Fatalf("status: %s", drop)
	}
	reaction := event(&waE2E.Message{ReactionMessage: &waE2E.ReactionMessage{Text: proto.String("👍")}})
	if _, drop := mapMessage(reaction, "15551234567", allowed, nil); drop != dropEmpty {
		t.Fatalf("reaction: %s", drop)
	}
}

func TestMapQuote(t *testing.T) {
	ci := &waE2E.ContextInfo{
		StanzaID:      proto.String("Q1"),
		Participant:   proto.String("15559876543@s.whatsapp.net"),
		QuotedMessage: &waE2E.Message{Conversation: proto.String("ready")},
	}
	m, _ := mapMessage(event(&waE2E.Message{ExtendedTextMessage: &waE2E.ExtendedTextMessage{Text: proto.String("ok"), ContextInfo: ci}}), "15551234567", allowed, []types.JID{ownJID})
	if m.msg.Quoted == nil || m.msg.Quoted.ID != "Q1" || m.msg.Quoted.Text != "ready" || m.msg.Quoted.From != "bot" {
		t.Fatalf("quoted = %+v", m.msg.Quoted)
	}
	ci.Participant = proto.String("15551234567@s.whatsapp.net")
	m, _ = mapMessage(event(&waE2E.Message{AudioMessage: &waE2E.AudioMessage{ContextInfo: ci}}), "15551234567", allowed, []types.JID{ownJID})
	if m.msg.Quoted == nil || m.msg.Quoted.From != "owner" {
		t.Fatalf("quoted from owner = %+v", m.msg.Quoted)
	}
}

func TestMapMedia(t *testing.T) {
	voice := &waE2E.Message{AudioMessage: &waE2E.AudioMessage{Mimetype: proto.String("audio/ogg; codecs=opus"), Seconds: proto.Uint32(4), PTT: proto.Bool(true), FileLength: proto.Uint64(100)}}
	m, _ := mapMessage(event(voice), "15551234567", allowed, nil)
	if m.msg.Kind != "audio" || m.msg.Media == nil || !m.msg.Media.Voice || m.msg.Media.Seconds != 4 || m.download == nil {
		t.Fatalf("voice = %+v", m.msg.Media)
	}
	video := &waE2E.Message{VideoMessage: &waE2E.VideoMessage{Mimetype: proto.String("video/mp4")}}
	m, _ = mapMessage(event(video), "15551234567", allowed, nil)
	if m.msg.Media == nil || m.msg.Media.Error != "video is not supported" || m.download != nil {
		t.Fatalf("video = %+v", m.msg.Media)
	}
	big := &waE2E.Message{DocumentMessage: &waE2E.DocumentMessage{Mimetype: proto.String("application/pdf"), FileLength: proto.Uint64(maxInboundBytes + 1)}}
	m, _ = mapMessage(event(big), "15551234567", allowed, nil)
	if m.msg.Media.Error != "file is too large" || m.download != nil {
		t.Fatalf("big = %+v", m.msg.Media)
	}
}

func TestMapStickerLocationContact(t *testing.T) {
	m, _ := mapMessage(event(&waE2E.Message{StickerMessage: &waE2E.StickerMessage{Mimetype: proto.String("image/webp"), IsAnimated: proto.Bool(true)}}), "15551234567", allowed, nil)
	if m.msg.Kind != "sticker" || m.msg.Sticker == nil || !m.msg.Sticker.Animated || m.download == nil {
		t.Fatalf("sticker = %+v", m.msg)
	}
	m, _ = mapMessage(event(&waE2E.Message{LocationMessage: &waE2E.LocationMessage{DegreesLatitude: proto.Float64(1.5), DegreesLongitude: proto.Float64(-2.5), Name: proto.String("Cafe")}}), "15551234567", allowed, nil)
	if m.msg.Kind != "location" || m.msg.Location == nil || m.msg.Location.Latitude != 1.5 || m.msg.Location.Name != "Cafe" {
		t.Fatalf("location = %+v", m.msg)
	}
	m, _ = mapMessage(event(&waE2E.Message{ContactMessage: &waE2E.ContactMessage{DisplayName: proto.String("Sam"), Vcard: proto.String(buildVcard("Sam", "+1 555 000"))}}), "15551234567", allowed, nil)
	if m.msg.Kind != "contact" || len(m.msg.Contacts) != 1 || m.msg.Contacts[0].Name != "Sam" || m.msg.Contacts[0].Phones[0] != "+1 555 000" {
		t.Fatalf("contact = %+v", m.msg)
	}
}

func TestMapEditAndDelete(t *testing.T) {
	k := &waCommon.MessageKey{ID: proto.String("ORIG")}
	m, drop := mapMessage(event(&waE2E.Message{ProtocolMessage: &waE2E.ProtocolMessage{Type: waE2E.ProtocolMessage_MESSAGE_EDIT.Enum(), Key: k, EditedMessage: &waE2E.Message{Conversation: proto.String("new")}}}), "15551234567", allowed, nil)
	if drop != dropNone || !m.msg.Edited || m.msg.ID != "ORIG" || m.msg.Text != "new" {
		t.Fatalf("edit = %+v", m.msg)
	}
	m, _ = mapMessage(event(&waE2E.Message{ProtocolMessage: &waE2E.ProtocolMessage{Type: waE2E.ProtocolMessage_REVOKE.Enum(), Key: k}}), "15551234567", allowed, nil)
	if !m.msg.Deleted || m.msg.ID != "ORIG" {
		t.Fatalf("delete = %+v", m.msg)
	}
}

func TestExtensionFor(t *testing.T) {
	cases := map[[2]string]string{
		{"audio/ogg; codecs=opus", ""}: ".ogg",
		{"image/jpeg", ""}:             ".jpg",
		{"application/pdf", "a.PDF"}:   ".pdf",
		{"x/unknown", ""}:              ".bin",
	}
	for in, want := range cases {
		if got := extensionFor(in[0], in[1]); got != want {
			t.Fatalf("extensionFor(%v) = %q, want %q", in, got, want)
		}
	}
}

func TestOutgoingBuilders(t *testing.T) {
	chat := owner
	if m := textMessage(chat, "hi", ""); m.GetConversation() != "hi" {
		t.Fatal("plain text")
	}
	m := textMessage(chat, "hi", "R1")
	if m.GetExtendedTextMessage().GetContextInfo().GetStanzaID() != "R1" || m.GetExtendedTextMessage().GetContextInfo().GetParticipant() != chat.String() {
		t.Fatal("reply context")
	}
	if r := reactionMessage(chat, "M1", "👍"); r.GetReactionMessage().GetKey().GetID() != "M1" || r.GetReactionMessage().GetKey().GetFromMe() {
		t.Fatal("reaction key")
	}
	if e := editMessage(chat, "M2", "fixed"); e.GetEditedMessage().GetMessage().GetProtocolMessage().GetEditedMessage().GetConversation() != "fixed" {
		t.Fatal("edit")
	}
	if d := revokeMessage(chat, "M3"); d.GetProtocolMessage().GetType() != waE2E.ProtocolMessage_REVOKE || !d.GetProtocolMessage().GetKey().GetFromMe() {
		t.Fatal("revoke")
	}
	if l := locationMessage(chat, 1, 2, "", "", ""); l.GetLocationMessage().Name != nil {
		t.Fatal("empty name should be omitted")
	}
}
