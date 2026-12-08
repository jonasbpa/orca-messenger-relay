package main

import (
	"go.mau.fi/whatsmeow/types"
	"strings"
	"testing"

	"go.mau.fi/whatsmeow/proto/waE2E"
	"google.golang.org/protobuf/proto"
)

func TestDigitsOnly(t *testing.T) {
	if got := digitsOnly(" +1 (555) 123-4567 "); got != "15551234567" {
		t.Fatalf("digitsOnly = %q", got)
	}
}

func TestLoadConfigRequiresLoopback(t *testing.T) {
	t.Setenv("RELAY_BRIDGE_TOKEN", strings.Repeat("x", 32))
	t.Setenv("RELAY_ALLOWED_NUMBERS", "15551234567")
	t.Setenv("RELAY_BRIDGE_ADDR", "0.0.0.0:7781")
	if _, err := loadConfig(); err == nil {
		t.Fatal("expected an error for a non-loopback address")
	}

	t.Setenv("RELAY_BRIDGE_ADDR", "127.0.0.1:7781")
	cfg, err := loadConfig()
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := cfg.allowedNumbers["15551234567"]; !ok {
		t.Fatal("allowed number missing")
	}
	if cfg.botName != "The bot" {
		t.Fatalf("botName = %q, want the default", cfg.botName)
	}
	t.Setenv("RELAY_BOT_NAME", "Nova")
	if cfg, _ = loadConfig(); cfg.botName != "Nova" {
		t.Fatalf("botName = %q, want Nova", cfg.botName)
	}
}

func TestLoadConfigRequiresToken(t *testing.T) {
	t.Setenv("RELAY_BRIDGE_TOKEN", "short")
	t.Setenv("RELAY_ALLOWED_NUMBERS", "15551234567")
	if _, err := loadConfig(); err == nil {
		t.Fatal("expected an error for a short token")
	}
}

func TestQuotedID(t *testing.T) {
	ctx := &waE2E.ContextInfo{StanzaID: proto.String("ABC123")}
	m := &waE2E.Message{ExtendedTextMessage: &waE2E.ExtendedTextMessage{Text: proto.String("sim"), ContextInfo: ctx}}
	if got := quotedID(m); got != "ABC123" {
		t.Fatalf("quotedID = %q", got)
	}
	audio := &waE2E.Message{AudioMessage: &waE2E.AudioMessage{ContextInfo: ctx}}
	if got := quotedID(audio); got != "ABC123" {
		t.Fatalf("quotedID(audio) = %q", got)
	}
	if got := quotedID(&waE2E.Message{Conversation: proto.String("hi")}); got != "" {
		t.Fatalf("quotedID(plain) = %q", got)
	}
}

func TestQuotedContext(t *testing.T) {
	own := types.JID{User: "15559876543", Server: types.DefaultUserServer}
	ctx := &waE2E.ContextInfo{
		StanzaID:      proto.String("ABC123"),
		Participant:   proto.String("15559876543@s.whatsapp.net"),
		QuotedMessage: &waE2E.Message{Conversation: proto.String("pronto")},
	}
	m := &waE2E.Message{ExtendedTextMessage: &waE2E.ExtendedTextMessage{Text: proto.String("ok"), ContextInfo: ctx}}
	ci := quotedContext(m)
	if text, _ := extractText(ci.GetQuotedMessage()); text != "pronto" {
		t.Fatalf("quoted text = %q", text)
	}
	if got := quotedFrom(ci, own); got != "bot" {
		t.Fatalf("quotedFrom(own) = %q", got)
	}
	ctx.Participant = proto.String("15551234567@s.whatsapp.net")
	if got := quotedFrom(ci, own); got != "owner" {
		t.Fatalf("quotedFrom(owner) = %q", got)
	}
	if quotedContext(&waE2E.Message{Conversation: proto.String("hi")}) != nil {
		t.Fatal("plain message has no quote")
	}
}

func TestExtensionFor(t *testing.T) {
	cases := map[[2]string]string{
		{"audio/ogg; codecs=opus", ""}:  ".ogg",
		{"image/jpeg", ""}:              ".jpg",
		{"application/pdf", "Spec.PDF"}: ".pdf",
		{"application/x-unknown", ""}:   ".bin",
	}
	for in, want := range cases {
		if got := extensionFor(in[0], in[1]); got != want {
			t.Errorf("extensionFor(%q, %q) = %q, want %q", in[0], in[1], got, want)
		}
	}
	if got := safeName("3EB0/../x"); got != "3EB0x" {
		t.Errorf("safeName = %q", got)
	}
}

func TestExtractText(t *testing.T) {
	cases := []struct {
		msg  *waE2E.Message
		text string
		kind string
	}{
		{&waE2E.Message{Conversation: proto.String("hi")}, "hi", "text"},
		{&waE2E.Message{ExtendedTextMessage: &waE2E.ExtendedTextMessage{Text: proto.String("link")}}, "link", "text"},
		{&waE2E.Message{ImageMessage: &waE2E.ImageMessage{Caption: proto.String("cap")}}, "cap", "image"},
		{&waE2E.Message{AudioMessage: &waE2E.AudioMessage{}}, "", "audio"},
		{nil, "", "unknown"},
	}
	for _, c := range cases {
		text, kind := extractText(c.msg)
		if text != c.text || kind != c.kind {
			t.Errorf("extractText = (%q, %q), want (%q, %q)", text, kind, c.text, c.kind)
		}
	}
}

func TestFileMime(t *testing.T) {
	if got := fileMime(`C:\x\report.pdf`, []byte("%PDF-1.7")); got != "application/pdf" {
		t.Fatalf("pdf: %q", got)
	}
	png := []byte("\x89PNG\r\n\x1a\n0000")
	if got := fileMime(`C:\x\noext`, png); got != "image/png" {
		t.Fatalf("sniffed: %q", got)
	}
}

func TestQuoting(t *testing.T) {
	if quoting(types.NewJID("15551234567", types.DefaultUserServer), "") != nil {
		t.Fatal("no replyTo must not quote")
	}
	ci := quoting(types.NewJID("15551234567", types.DefaultUserServer), "ABC")
	if ci.GetStanzaID() != "ABC" || ci.GetParticipant() != "15551234567@s.whatsapp.net" {
		t.Fatalf("unexpected context: %v", ci)
	}
}

func TestReadFileRequiresAbsolutePath(t *testing.T) {
	if _, err := readFile("relative.txt"); err == nil {
		t.Fatal("relative path accepted")
	}
}
