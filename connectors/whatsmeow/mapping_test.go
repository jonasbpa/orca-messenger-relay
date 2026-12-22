package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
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
	m, drop := mapMessage(event(&waE2E.Message{Conversation: proto.String("hi")}), "15551234567", allowed, nil, false)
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
	if _, drop := mapMessage(event(text), "15550000000", allowed, nil, false); drop != dropNotAllowed {
		t.Fatalf("stranger: %s", drop)
	}
	if _, drop := mapMessage(event(text), "", allowed, nil, false); drop != dropNotAllowed {
		t.Fatalf("unresolved: %s", drop)
	}
	own := event(text)
	own.Info.IsFromMe = true
	if _, drop := mapMessage(own, "15551234567", allowed, nil, false); drop != dropOwn {
		t.Fatalf("own: %s", drop)
	}
	group := event(text)
	group.Info.IsGroup = true
	if _, drop := mapMessage(group, "15551234567", allowed, nil, false); drop != dropGroup {
		t.Fatalf("group: %s", drop)
	}
	status := event(text)
	status.Info.Chat = types.StatusBroadcastJID
	if _, drop := mapMessage(status, "15551234567", allowed, nil, false); drop != dropBroadcast {
		t.Fatalf("status: %s", drop)
	}
	reaction := event(&waE2E.Message{ReactionMessage: &waE2E.ReactionMessage{Text: proto.String("👍")}})
	if _, drop := mapMessage(reaction, "15551234567", allowed, nil, false); drop != dropEmpty {
		t.Fatalf("reaction: %s", drop)
	}
}

func TestMapQuote(t *testing.T) {
	ci := &waE2E.ContextInfo{
		StanzaID:      proto.String("Q1"),
		Participant:   proto.String("15559876543@s.whatsapp.net"),
		QuotedMessage: &waE2E.Message{Conversation: proto.String("ready")},
	}
	m, _ := mapMessage(event(&waE2E.Message{ExtendedTextMessage: &waE2E.ExtendedTextMessage{Text: proto.String("ok"), ContextInfo: ci}}), "15551234567", allowed, []types.JID{ownJID}, false)
	if m.msg.Quoted == nil || m.msg.Quoted.ID != "Q1" || m.msg.Quoted.Text != "ready" || m.msg.Quoted.From != "bot" {
		t.Fatalf("quoted = %+v", m.msg.Quoted)
	}
	ci.Participant = proto.String("15551234567@s.whatsapp.net")
	m, _ = mapMessage(event(&waE2E.Message{AudioMessage: &waE2E.AudioMessage{ContextInfo: ci}}), "15551234567", allowed, []types.JID{ownJID}, false)
	if m.msg.Quoted == nil || m.msg.Quoted.From != "owner" {
		t.Fatalf("quoted from owner = %+v", m.msg.Quoted)
	}
}

func TestMapMedia(t *testing.T) {
	voice := &waE2E.Message{AudioMessage: &waE2E.AudioMessage{Mimetype: proto.String("audio/ogg; codecs=opus"), Seconds: proto.Uint32(4), PTT: proto.Bool(true), FileLength: proto.Uint64(100)}}
	m, _ := mapMessage(event(voice), "15551234567", allowed, nil, false)
	if m.msg.Kind != "audio" || m.msg.Media == nil || !m.msg.Media.Voice || m.msg.Media.Seconds != 4 || m.download == nil {
		t.Fatalf("voice = %+v", m.msg.Media)
	}
	video := &waE2E.Message{VideoMessage: &waE2E.VideoMessage{Mimetype: proto.String("video/mp4")}}
	m, _ = mapMessage(event(video), "15551234567", allowed, nil, false)
	if m.msg.Media == nil || m.msg.Media.Error != "video is not supported" || m.download != nil {
		t.Fatalf("video = %+v", m.msg.Media)
	}
	big := &waE2E.Message{DocumentMessage: &waE2E.DocumentMessage{Mimetype: proto.String("application/pdf"), FileLength: proto.Uint64(maxInboundBytes + 1)}}
	m, _ = mapMessage(event(big), "15551234567", allowed, nil, false)
	if m.msg.Media.Error != "file is too large" || m.download != nil {
		t.Fatalf("big = %+v", m.msg.Media)
	}
}

func TestMapStickerLocationContact(t *testing.T) {
	m, _ := mapMessage(event(&waE2E.Message{StickerMessage: &waE2E.StickerMessage{Mimetype: proto.String("image/webp"), IsAnimated: proto.Bool(true)}}), "15551234567", allowed, nil, false)
	if m.msg.Kind != "sticker" || m.msg.Sticker == nil || !m.msg.Sticker.Animated || m.download == nil {
		t.Fatalf("sticker = %+v", m.msg)
	}
	m, _ = mapMessage(event(&waE2E.Message{LocationMessage: &waE2E.LocationMessage{DegreesLatitude: proto.Float64(1.5), DegreesLongitude: proto.Float64(-2.5), Name: proto.String("Cafe")}}), "15551234567", allowed, nil, false)
	if m.msg.Kind != "location" || m.msg.Location == nil || m.msg.Location.Latitude != 1.5 || m.msg.Location.Name != "Cafe" {
		t.Fatalf("location = %+v", m.msg)
	}
	m, _ = mapMessage(event(&waE2E.Message{ContactMessage: &waE2E.ContactMessage{DisplayName: proto.String("Sam"), Vcard: proto.String(buildVcard("Sam", "+1 555 000"))}}), "15551234567", allowed, nil, false)
	if m.msg.Kind != "contact" || len(m.msg.Contacts) != 1 || m.msg.Contacts[0].Name != "Sam" || m.msg.Contacts[0].Phones[0] != "+1 555 000" {
		t.Fatalf("contact = %+v", m.msg)
	}
}

func TestMapEditAndDelete(t *testing.T) {
	k := &waCommon.MessageKey{ID: proto.String("ORIG")}
	m, drop := mapMessage(event(&waE2E.Message{ProtocolMessage: &waE2E.ProtocolMessage{Type: waE2E.ProtocolMessage_MESSAGE_EDIT.Enum(), Key: k, EditedMessage: &waE2E.Message{Conversation: proto.String("new")}}}), "15551234567", allowed, nil, false)
	if drop != dropNone || !m.msg.Edited || m.msg.ID != "ORIG" || m.msg.Text != "new" {
		t.Fatalf("edit = %+v", m.msg)
	}
	m, _ = mapMessage(event(&waE2E.Message{ProtocolMessage: &waE2E.ProtocolMessage{Type: waE2E.ProtocolMessage_REVOKE.Enum(), Key: k}}), "15551234567", allowed, nil, false)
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
	var known authors
	if m := textMessage("hi", known.quoting(chat, "")); m.GetConversation() != "hi" {
		t.Fatal("plain text")
	}
	m := textMessage("hi", known.quoting(chat, "R1"))
	if m.GetExtendedTextMessage().GetContextInfo().GetStanzaID() != "R1" || m.GetExtendedTextMessage().GetContextInfo().GetParticipant() != chat.String() {
		t.Fatal("reply context")
	}
	to, _ := known.of(chat, "M1")
	k := reactionMessage(chat, "M1", "👍", to).GetReactionMessage().GetKey()
	if k.GetID() != "M1" || k.GetFromMe() || k.Participant != nil {
		t.Fatal("reaction key")
	}
	if e := editMessage(chat, "M2", "fixed"); e.GetEditedMessage().GetMessage().GetProtocolMessage().GetEditedMessage().GetConversation() != "fixed" {
		t.Fatal("edit")
	}
	if d := revokeMessage(chat, "M3"); d.GetProtocolMessage().GetType() != waE2E.ProtocolMessage_REVOKE || !d.GetProtocolMessage().GetKey().GetFromMe() {
		t.Fatal("revoke")
	}
	if l := locationMessage(1, 2, "", "", nil); l.GetLocationMessage().Name != nil {
		t.Fatal("empty name should be omitted")
	}
}

func TestMapGroups(t *testing.T) {
	groupJID := types.JID{User: "120363000000000000", Server: types.GroupServer}
	member := types.JID{User: "15550000077", Server: types.DefaultUserServer}
	groupEvent := func(m *waE2E.Message) *events.Message {
		evt := event(m)
		evt.Info.Chat, evt.Info.Sender, evt.Info.IsGroup = groupJID, member, true
		return evt
	}
	own := []types.JID{ownJID, {User: "99887766", Server: types.HiddenUserServer}}
	plain := groupEvent(&waE2E.Message{Conversation: proto.String("hello all")})
	if _, drop := mapMessage(plain, "15550000077", allowed, own, false); drop != dropGroup {
		t.Fatalf("groups off: %s", drop)
	}
	// With groups on, a member who is not allowed is still forwarded: the relay decides.
	m, drop := mapMessage(plain, "15550000077", allowed, own, true)
	if drop != dropNone || m.msg.Group == nil || m.msg.Mentioned || m.msg.Chat != "120363000000000000@g.us" || m.msg.Sender != "15550000077" {
		t.Fatalf("group message: %s %+v", drop, m.msg)
	}
	mention := groupEvent(&waE2E.Message{ExtendedTextMessage: &waE2E.ExtendedTextMessage{
		Text:        proto.String("@bot look"),
		ContextInfo: &waE2E.ContextInfo{MentionedJID: []string{"99887766@lid"}},
	}})
	if m, _ := mapMessage(mention, "15550000077", allowed, own, true); !m.msg.Mentioned {
		t.Fatalf("a mention by LID was missed")
	}
	reply := groupEvent(&waE2E.Message{ExtendedTextMessage: &waE2E.ExtendedTextMessage{
		Text:        proto.String("yes"),
		ContextInfo: &waE2E.ContextInfo{StanzaID: proto.String("Q"), Participant: proto.String(ownJID.String())},
	}})
	m, _ = mapMessage(reply, "", allowed, own, true)
	if !m.msg.Mentioned || m.msg.Quoted == nil || m.msg.Quoted.From != "bot" || m.msg.Sender != "lid:"+member.User {
		t.Fatalf("reply to the bot: %+v", m.msg)
	}
	other := groupEvent(&waE2E.Message{ExtendedTextMessage: &waE2E.ExtendedTextMessage{
		Text:        proto.String("me too"),
		ContextInfo: &waE2E.ContextInfo{StanzaID: proto.String("Q"), Participant: proto.String(owner.String())},
	}})
	if m, _ := mapMessage(other, "15550000077", allowed, own, true); m.msg.Mentioned || m.msg.Quoted.From != "unknown" {
		t.Fatalf("reply to someone else: %+v", m.msg)
	}
}

func TestGroupMediaOnlyWhenForwardable(t *testing.T) {
	c := &connector{groups: true, allowedGroups: map[string]struct{}{"1@g.us": {}}, allowed: map[string]struct{}{"42": {}}}
	if !c.wantsMedia(inboundMessage{Chat: "15551234567@s.whatsapp.net"}) {
		t.Fatal("private media must be stored")
	}
	if c.wantsMedia(inboundMessage{Chat: "2@g.us", Group: &groupInfo{}, Mentioned: true}) {
		t.Fatal("media of a group that is not allowed")
	}
	if c.wantsMedia(inboundMessage{Chat: "1@g.us", Group: &groupInfo{}}) {
		t.Fatal("media of an unmentioned message with groups = mentions")
	}
	if c.wantsMedia(inboundMessage{Chat: "1@g.us", Group: &groupInfo{}, Sender: "43", Mentioned: true}) {
		t.Fatal("media from an unlisted sender in an allowed group")
	}
	if !c.wantsMedia(inboundMessage{Chat: "1@g.us", Group: &groupInfo{}, Sender: "42", Mentioned: true}) {
		t.Fatal("media of a mention")
	}
	c.everyGroupMessage = true
	c.anyGroupSender = true
	if !c.wantsMedia(inboundMessage{Chat: "1@g.us", Group: &groupInfo{}}) {
		t.Fatal("media with groups = all")
	}
}

// A reply or reaction in a group names who wrote the message, not the group.
func TestGroupRepliesNameTheAuthor(t *testing.T) {
	group := types.JID{User: "120363000000000000", Server: types.GroupServer}
	member := types.JID{User: "99887755", Server: types.HiddenUserServer, Device: 3}
	platform := newFakePlatform()
	c := &connector{platform: platform}
	c.authors.remember(group, "THEIRS", author{jid: member})
	ctx := context.Background()
	react := func(id string) (*waCommon.MessageKey, error) {
		emoji := "👍"
		_, err := c.command(ctx, "react", group, sendParams{MessageID: id, Emoji: &emoji})
		return platform.sent[len(platform.sent)-1].GetReactionMessage().GetKey(), err
	}
	reply := func(id string) *waE2E.Message {
		if _, err := c.command(ctx, "send.text", group, sendParams{Text: "yes", ReplyTo: id}); err != nil {
			t.Fatal(err)
		}
		return platform.sent[len(platform.sent)-1]
	}
	if p := reply("THEIRS").GetExtendedTextMessage().GetContextInfo().GetParticipant(); p != "99887755@lid" {
		t.Fatalf("a reply to a member names %q", p)
	}
	// FAKE0001 is the bot's own reply above.
	if p := reply("FAKE0001").GetExtendedTextMessage().GetContextInfo().GetParticipant(); p != fixtureBot+"@s.whatsapp.net" {
		t.Fatalf("a reply to the bot names %q", p)
	}
	if m := reply("LONGGONE"); m.GetConversation() != "yes" {
		t.Fatalf("a reply to a forgotten message must not name anyone: %v", m)
	}
	if k, err := react("THEIRS"); err != nil || k.GetFromMe() || k.GetParticipant() != "99887755@lid" {
		t.Fatalf("reaction to a member: %v %v", k, err)
	}
	if k, err := react("FAKE0001"); err != nil || !k.GetFromMe() || k.Participant != nil {
		t.Fatalf("reaction to the bot: %v %v", k, err)
	}
	var re *rpcError
	if _, err := react("LONGGONE"); !errors.As(err, &re) || re.Data["kind"] != "notFound" {
		t.Fatalf("reaction to a forgotten message: %v", err)
	}
	for i := range maxAuthors + 5 {
		c.authors.remember(group, fmt.Sprint(i), author{jid: member})
	}
	if len(c.authors.known) != maxAuthors || len(c.authors.order) != maxAuthors {
		t.Fatalf("%d messages remembered", len(c.authors.known))
	}
}

// Allowing someone restarts the connector: it still knows who wrote what.
func TestGroupAuthorsSurviveARestart(t *testing.T) {
	dir := t.TempDir()
	group := types.JID{User: "120363000000000000", Server: types.GroupServer}
	member := types.JID{User: "99887755", Server: types.HiddenUserServer, Device: 3}
	start := func() *connector {
		c := &connector{}
		raw := fmt.Sprintf(`{"protocol":"1.3","stateDir":%q,"inboxDir":%q,"conformance":true}`, dir, dir)
		if _, err := c.handle(context.Background(), "initialize", []byte(raw)); err != nil {
			t.Fatal(err)
		}
		return c
	}
	c := start()
	c.authors.remember(group, "THEIRS", author{jid: member})
	c.authors.remember(group, "OURS", author{jid: member, own: true})
	path := filepath.Join(dir, authorsFile)
	f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = f.WriteString(`{"chat":"1203`) // a crash in the middle of a line
	_ = f.Close()

	c = start()
	if a, ok := c.authors.of(group, "THEIRS"); !ok || a.own || a.jid != member.ToNonAD() {
		t.Fatalf("after a restart: %v %v", a, ok)
	}
	if a, ok := c.authors.of(group, "OURS"); !ok || !a.own {
		t.Fatalf("the bot's own after a restart: %v %v", a, ok)
	}
	for i := range 2*maxAuthors + 50 {
		c.authors.remember(group, fmt.Sprint(i), author{jid: member})
	}
	all, err := os.ReadFile(path)
	if n := bytes.Count(all, []byte("\n")); err != nil || n > 2*maxAuthors {
		t.Fatalf("the file has %d lines: %v", n, err)
	}
	if info, _ := os.Stat(path); runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
		t.Fatalf("others can read it: %v", info.Mode())
	}
	c = start()
	if _, ok := c.authors.of(group, fmt.Sprint(2*maxAuthors+49)); !ok || len(c.authors.known) != maxAuthors {
		t.Fatalf("%d messages after a restart", len(c.authors.known))
	}
	// Another account may be linked after a logout.
	c.authors.forget()
	if _, ok := start().authors.of(group, "100"); ok {
		t.Fatal("a logout must forget them")
	}
}
