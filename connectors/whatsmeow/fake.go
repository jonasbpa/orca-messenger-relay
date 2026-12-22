package main

import (
	"context"
	"fmt"
	"sync"
	"sync/atomic"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waCommon"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	"google.golang.org/protobuf/proto"
)

// fakePlatform stands in for WhatsApp in conformance mode: no network, made-up message ids.
type fakePlatform struct {
	next atomic.Int64
	mu   sync.Mutex
	sent []*waE2E.Message
	read []string
}

func newFakePlatform() *fakePlatform { return &fakePlatform{} }

func (f *fakePlatform) start(_ context.Context, c *connector) error {
	c.connected(fixtureBot)
	return nil
}
func (f *fakePlatform) stop()           {}
func (f *fakePlatform) connected() bool { return true }
func (f *fakePlatform) loggedIn() bool  { return true }

func (f *fakePlatform) send(_ context.Context, _ types.JID, msg *waE2E.Message) (string, types.JID, error) {
	f.mu.Lock()
	f.sent = append(f.sent, msg)
	f.mu.Unlock()
	return fmt.Sprintf("FAKE%04d", f.next.Add(1)), f.ownJIDs()[0], nil
}

func (f *fakePlatform) upload(_ context.Context, data []byte, _ whatsmeow.MediaType) (whatsmeow.UploadResponse, error) {
	return whatsmeow.UploadResponse{URL: "https://example.invalid/media", DirectPath: "/media", FileLength: uint64(len(data))}, nil
}

func (f *fakePlatform) download(context.Context, whatsmeow.DownloadableMessage) ([]byte, error) {
	return []byte("conformance placeholder"), nil
}

func (f *fakePlatform) markRead(_ context.Context, id string, _, _ types.JID) {
	f.mu.Lock()
	f.read = append(f.read, id)
	f.mu.Unlock()
}

func (f *fakePlatform) presence(context.Context, types.JID, bool) error { return nil }

func (f *fakePlatform) phoneOf(_ context.Context, info types.MessageInfo) string {
	if info.Sender.Server == types.DefaultUserServer {
		return info.Sender.User
	}
	return ""
}

func (f *fakePlatform) groupName(context.Context, types.JID) string { return "Fixture group" }

func (f *fakePlatform) leaveGroup(context.Context, types.JID) error { return nil }

func (f *fakePlatform) ownJIDs() []types.JID {
	return []types.JID{{User: fixtureBot, Server: types.DefaultUserServer}}
}

const (
	fixtureBot      = "15550000002"
	fixtureStranger = "15559999999"
)

// fixtureOwner is the first allowed number, so fixtures pass the connector's own allowlist.
func (c *connector) fixtureOwner() string {
	for n := range c.allowed {
		return n
	}
	return "15550000001"
}

// fixture builds a platform-native message for test.simulateInbound.
func (c *connector) fixture(name string) (*events.Message, error) {
	owner := types.JID{User: c.fixtureOwner(), Server: types.DefaultUserServer}
	info := types.MessageInfo{
		MessageSource: types.MessageSource{Chat: owner, Sender: owner},
		ID:            "FIX" + name,
		PushName:      "Fixture Owner",
		Timestamp:     time.Unix(1765190400, 0),
	}
	evt := &events.Message{Info: info}
	ctxInfo := &waE2E.ContextInfo{
		StanzaID:      proto.String("FIXQUOTED"),
		Participant:   proto.String(fixtureBot + "@s.whatsapp.net"),
		QuotedMessage: &waE2E.Message{Conversation: proto.String("the bot's earlier message")},
	}
	revokeKey := &waCommon.MessageKey{ID: proto.String("FIXtext"), RemoteJID: proto.String(owner.String())}
	switch name {
	case "text":
		evt.Message = &waE2E.Message{Conversation: proto.String("hello from the fixture")}
	case "quote":
		evt.Message = &waE2E.Message{ExtendedTextMessage: &waE2E.ExtendedTextMessage{Text: proto.String("replying"), ContextInfo: ctxInfo}}
	case "voice":
		evt.Message = &waE2E.Message{AudioMessage: &waE2E.AudioMessage{Mimetype: proto.String("audio/ogg; codecs=opus"), Seconds: proto.Uint32(3), PTT: proto.Bool(true), FileLength: proto.Uint64(23)}}
	case "photo":
		evt.Message = &waE2E.Message{ImageMessage: &waE2E.ImageMessage{Mimetype: proto.String("image/jpeg"), Caption: proto.String("a photo"), FileLength: proto.Uint64(23)}}
	case "document":
		evt.Message = &waE2E.Message{DocumentMessage: &waE2E.DocumentMessage{Mimetype: proto.String("application/pdf"), FileName: proto.String("report.pdf"), FileLength: proto.Uint64(23)}}
	case "unsupported":
		evt.Message = &waE2E.Message{VideoMessage: &waE2E.VideoMessage{Mimetype: proto.String("video/mp4")}}
	case "notAllowed":
		stranger := types.JID{User: fixtureStranger, Server: types.DefaultUserServer}
		evt.Info.Chat, evt.Info.Sender = stranger, stranger
		evt.Message = &waE2E.Message{Conversation: proto.String("let me in")}
	case "group", "groupMention":
		evt.Info.Chat = types.JID{User: "120363000000000000", Server: types.GroupServer}
		evt.Info.IsGroup = true
		evt.Message = &waE2E.Message{Conversation: proto.String("group chatter")}
		if name == "groupMention" {
			evt.Message = &waE2E.Message{ExtendedTextMessage: &waE2E.ExtendedTextMessage{
				Text:        proto.String("@bot, a question"),
				ContextInfo: &waE2E.ContextInfo{MentionedJID: []string{fixtureBot + "@s.whatsapp.net"}},
			}}
		}
	case "sticker":
		evt.Message = &waE2E.Message{StickerMessage: &waE2E.StickerMessage{Mimetype: proto.String("image/webp"), FileLength: proto.Uint64(23)}}
	case "location":
		evt.Message = &waE2E.Message{LocationMessage: &waE2E.LocationMessage{DegreesLatitude: proto.Float64(52.52), DegreesLongitude: proto.Float64(13.405), Name: proto.String("Fixture Cafe"), Address: proto.String("Main St 1")}}
	case "contact":
		evt.Message = &waE2E.Message{ContactMessage: &waE2E.ContactMessage{DisplayName: proto.String("Sam Example"), Vcard: proto.String(buildVcard("Sam Example", "+15550001111"))}}
	case "edit":
		evt.Message = &waE2E.Message{ProtocolMessage: &waE2E.ProtocolMessage{Type: waE2E.ProtocolMessage_MESSAGE_EDIT.Enum(), Key: revokeKey, EditedMessage: &waE2E.Message{Conversation: proto.String("edited text")}}}
		evt.IsEdit = true
	case "delete":
		evt.Message = &waE2E.Message{ProtocolMessage: &waE2E.ProtocolMessage{Type: waE2E.ProtocolMessage_REVOKE.Enum(), Key: revokeKey}}
	case "buttonTap", "pollVote":
		return nil, errUnsupported(name + " on whatsmeow")
	default:
		return nil, errInvalid("unknown fixture " + name)
	}
	return evt, nil
}

// simulate runs a fixture through the real mapping and forwarding code.
func (c *connector) simulate(ctx context.Context, name string) (any, error) {
	if !c.init.Conformance {
		return nil, errUnsupported("test.simulateInbound outside conformance mode")
	}
	evt, err := c.fixture(name)
	if err != nil {
		return nil, err
	}
	sent, err := c.forward(ctx, evt)
	if err != nil {
		return nil, err
	}
	emitted := 0
	if sent {
		emitted = 1
	}
	return map[string]int{"emitted": emitted}, nil
}
