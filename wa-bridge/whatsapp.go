package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/mdp/qrterminal/v3"
	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/store/sqlstore"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	waLog "go.mau.fi/whatsmeow/util/log"
	"google.golang.org/protobuf/proto"
	_ "modernc.org/sqlite"
)

// inboundMessage is the payload delivered to the agent. Keep in sync with
// src/bridge/bridge.schemas.ts.
type inboundMessage struct {
	ID     string `json:"id"`
	Chat   string `json:"chat"`
	Sender string `json:"sender"`
	// WhatsApp display name the sender set (push name), if known.
	SenderName string `json:"senderName,omitempty"`
	Text       string `json:"text"`
	Kind       string `json:"kind"`
	Timestamp  int64  `json:"timestamp"`
	// ID of the message this one quotes (WhatsApp "reply"), if any.
	QuotedID string `json:"quotedId,omitempty"`
	// Text (or caption) of the quoted message, as WhatsApp embeds it in the reply.
	QuotedText string `json:"quotedText,omitempty"`
	// Who wrote the quoted message: "bot" (this linked number) or "owner".
	QuotedFrom string `json:"quotedFrom,omitempty"`
	// Downloaded media, stored under the inbox folder.
	Media *inboundMedia `json:"media,omitempty"`
}

type inboundMedia struct {
	Path     string `json:"path"`
	Mime     string `json:"mime"`
	FileName string `json:"fileName,omitempty"`
	Seconds  uint32 `json:"seconds,omitempty"`
	Voice    bool   `json:"voice,omitempty"`
	// Set instead of Path when the media could not be stored.
	Error string `json:"error,omitempty"`
}

type bridge struct {
	cfg    config
	client *whatsmeow.Client
	log    waLog.Logger
	http   *http.Client
}

func newBridge(ctx context.Context, cfg config) (*bridge, error) {
	log := waLog.Stdout("bridge", "INFO", true)

	dsn := fmt.Sprintf("file:%s?_pragma=foreign_keys(1)&_pragma=busy_timeout(5000)", cfg.dbPath)
	container, err := sqlstore.New(ctx, "sqlite", dsn, waLog.Stdout("store", "WARN", true))
	if err != nil {
		return nil, fmt.Errorf("open session store: %w", err)
	}
	device, err := container.GetFirstDevice(ctx)
	if err != nil {
		return nil, fmt.Errorf("load device: %w", err)
	}

	b := &bridge{
		cfg:    cfg,
		client: whatsmeow.NewClient(device, waLog.Stdout("whatsapp", "WARN", true)),
		log:    log,
		http:   &http.Client{Timeout: 10 * time.Second},
	}
	b.client.AddEventHandler(b.onEvent)
	return b, nil
}

// connect pairs via QR code on first run, otherwise resumes the stored session.
func (b *bridge) connect(ctx context.Context) error {
	if b.client.Store.ID != nil {
		return b.client.Connect()
	}

	qrChan, err := b.client.GetQRChannel(ctx)
	if err != nil {
		return err
	}
	if err := b.client.Connect(); err != nil {
		return err
	}
	for item := range qrChan {
		switch item.Event {
		case whatsmeow.QRChannelEventCode:
			fmt.Println("Scan this QR code in WhatsApp > Linked devices (secondary number):")
			qrterminal.GenerateHalfBlock(item.Code, qrterminal.L, os.Stdout)
		case whatsmeow.QRChannelSuccess.Event:
			b.log.Infof("paired successfully")
		default:
			if item.Error != nil {
				return fmt.Errorf("pairing failed: %w", item.Error)
			}
			b.log.Infof("pairing event: %s", item.Event)
		}
	}
	return nil
}

func (b *bridge) onEvent(evt any) {
	switch v := evt.(type) {
	case *events.Message:
		b.onMessage(v)
	case *events.LoggedOut:
		b.log.Errorf("logged out by WhatsApp; delete the session db and pair again")
	case *events.Connected:
		b.log.Infof("connected")
	}
}

func (b *bridge) onMessage(evt *events.Message) {
	info := evt.Info
	// Only direct chats with an allowed person. Groups, broadcasts, statuses
	// and our own echoes are dropped before anything reaches the agent.
	if info.IsFromMe || info.IsGroup || info.Chat.Server == types.BroadcastServer {
		return
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	phone := b.senderPhone(ctx, info)
	if _, ok := b.cfg.allowedNumbers[phone]; !ok {
		b.log.Warnf("ignored message from a number that is not allowed")
		return
	}

	text, kind := extractText(evt.Message)
	quote := quotedContext(evt.Message)
	msg := inboundMessage{
		ID:         info.ID,
		Chat:       info.Chat.String(),
		Sender:     phone,
		SenderName: info.PushName,
		Text:       text,
		Kind:       kind,
		Timestamp:  info.Timestamp.Unix(),
		Media:      b.downloadMedia(ctx, info.ID, evt.Message),
	}
	if id := quote.GetStanzaID(); id != "" {
		msg.QuotedID = id
		msg.QuotedText, _ = extractText(quote.GetQuotedMessage())
		msg.QuotedFrom = quotedFrom(quote, b.ownJIDs()...)
	}

	_ = b.client.MarkRead(ctx, []types.MessageID{info.ID}, time.Now(), info.Chat, info.Sender)

	if err := b.deliver(ctx, msg); err != nil {
		b.log.Errorf("deliver to agent failed: %v", err)
		_, _ = b.sendText(ctx, info.Chat, "⚠️ "+b.cfg.botName+" is offline right now. Try again in a moment.", "")
	}
}

// senderPhone resolves the sender's phone number, following LID addressing.
func (b *bridge) senderPhone(ctx context.Context, info types.MessageInfo) string {
	for _, jid := range []types.JID{info.Sender, info.SenderAlt} {
		if jid.Server == types.DefaultUserServer {
			return jid.User
		}
	}
	if info.Sender.Server == types.HiddenUserServer {
		if pn, err := b.client.Store.LIDs.GetPNForLID(ctx, info.Sender.ToNonAD()); err == nil && !pn.IsEmpty() {
			return pn.User
		}
	}
	return ""
}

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
	default:
		return "", "unknown"
	}
}

func (b *bridge) deliver(ctx context.Context, msg inboundMessage) error {
	body, err := json.Marshal(msg)
	if err != nil {
		return err
	}
	var lastErr error
	for attempt := range 3 {
		if attempt > 0 {
			time.Sleep(time.Duration(attempt) * time.Second)
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, b.cfg.agentInboundURL, bytes.NewReader(body))
		if err != nil {
			return err
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+b.cfg.token)
		resp, err := b.http.Do(req)
		if err != nil {
			lastErr = err
			continue
		}
		resp.Body.Close()
		if resp.StatusCode < 300 {
			return nil
		}
		lastErr = fmt.Errorf("agent answered %d", resp.StatusCode)
		if resp.StatusCode < 500 {
			return lastErr
		}
	}
	return lastErr
}

func quotedID(m *waE2E.Message) string {
	return quotedContext(m).GetStanzaID()
}

// quotedContext is the context of the message this one quotes, or nil.
func quotedContext(m *waE2E.Message) *waE2E.ContextInfo {
	if m == nil {
		return nil
	}
	for _, ci := range []*waE2E.ContextInfo{
		m.GetExtendedTextMessage().GetContextInfo(),
		m.GetImageMessage().GetContextInfo(),
		m.GetAudioMessage().GetContextInfo(),
		m.GetDocumentMessage().GetContextInfo(),
		m.GetVideoMessage().GetContextInfo(),
	} {
		if ci.GetStanzaID() != "" {
			return ci
		}
	}
	return nil
}

// quotedFrom says who wrote a quoted message in a direct chat: "bot" when the quoted
// participant is this linked number (phone or LID), otherwise the owner.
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

// ownJIDs are the phone and LID addresses of the linked number.
func (b *bridge) ownJIDs() []types.JID {
	own := []types.JID{b.client.Store.LID}
	if b.client.Store.ID != nil {
		own = append(own, *b.client.Store.ID)
	}
	return own
}

// downloadMedia stores audio, images and documents in the inbox folder. Videos and
// oversized files are reported but not stored.
func (b *bridge) downloadMedia(ctx context.Context, id string, m *waE2E.Message) *inboundMedia {
	var (
		target   whatsmeow.DownloadableMessage
		media    inboundMedia
		declared uint64
	)
	switch {
	case m.GetAudioMessage() != nil:
		a := m.GetAudioMessage()
		target, media.Mime, media.Seconds, media.Voice, declared = a, a.GetMimetype(), a.GetSeconds(), a.GetPTT(), a.GetFileLength()
	case m.GetImageMessage() != nil:
		i := m.GetImageMessage()
		target, media.Mime, declared = i, i.GetMimetype(), i.GetFileLength()
	case m.GetDocumentMessage() != nil:
		d := m.GetDocumentMessage()
		target, media.Mime, media.FileName, declared = d, d.GetMimetype(), d.GetFileName(), d.GetFileLength()
	case m.GetVideoMessage() != nil:
		return &inboundMedia{Mime: m.GetVideoMessage().GetMimetype(), Error: "video is not supported"}
	default:
		return nil
	}
	if declared > maxInboundBytes {
		media.Error = "file is too large"
		return &media
	}

	data, err := b.client.Download(ctx, target)
	if err != nil {
		b.log.Errorf("media download failed: %v", err)
		media.Error = "download failed"
		return &media
	}
	if len(data) > maxInboundBytes {
		media.Error = "file is too large"
		return &media
	}
	if err := os.MkdirAll(b.cfg.inboxDir, 0o700); err != nil {
		media.Error = "could not store the file"
		return &media
	}
	path, err := filepath.Abs(filepath.Join(b.cfg.inboxDir, safeName(id)+extensionFor(media.Mime, media.FileName)))
	if err == nil {
		err = os.WriteFile(path, data, 0o600)
	}
	if err != nil {
		media.Error = "could not store the file"
		return &media
	}
	media.Path = path
	return &media
}

const maxInboundBytes = 25 << 20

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

// quoting builds the context that makes a message a reply to the owner's message `replyTo`.
// In a direct chat the quoted message's sender is the chat itself.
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

func (b *bridge) sendText(ctx context.Context, chat types.JID, text, replyTo string) (string, error) {
	msg := &waE2E.Message{Conversation: proto.String(text)}
	if ci := quoting(chat, replyTo); ci != nil {
		msg = &waE2E.Message{ExtendedTextMessage: &waE2E.ExtendedTextMessage{
			Text:        proto.String(text),
			ContextInfo: ci,
		}}
	}
	resp, err := b.client.SendMessage(ctx, chat, msg)
	return resp.ID, err
}

// sendFile sends an image as a photo and anything else as a document.
func (b *bridge) sendFile(ctx context.Context, chat types.JID, data []byte, mimeType, fileName, caption, replyTo string) (string, error) {
	isImage := strings.HasPrefix(mimeType, "image/") && mimeType != "image/svg+xml"
	kind := whatsmeow.MediaDocument
	if isImage {
		kind = whatsmeow.MediaImage
	}
	up, err := b.client.Upload(ctx, data, kind)
	if err != nil {
		return "", fmt.Errorf("upload: %w", err)
	}
	var capPtr *string
	if strings.TrimSpace(caption) != "" {
		capPtr = proto.String(caption)
	}
	ci := quoting(chat, replyTo)
	var msg *waE2E.Message
	if isImage {
		msg = &waE2E.Message{ImageMessage: &waE2E.ImageMessage{
			URL:           proto.String(up.URL),
			DirectPath:    proto.String(up.DirectPath),
			MediaKey:      up.MediaKey,
			Mimetype:      proto.String(mimeType),
			FileEncSHA256: up.FileEncSHA256,
			FileSHA256:    up.FileSHA256,
			FileLength:    proto.Uint64(up.FileLength),
			Caption:       capPtr,
			ContextInfo:   ci,
		}}
	} else {
		msg = &waE2E.Message{DocumentMessage: &waE2E.DocumentMessage{
			URL:           proto.String(up.URL),
			DirectPath:    proto.String(up.DirectPath),
			MediaKey:      up.MediaKey,
			Mimetype:      proto.String(mimeType),
			FileEncSHA256: up.FileEncSHA256,
			FileSHA256:    up.FileSHA256,
			FileLength:    proto.Uint64(up.FileLength),
			FileName:      proto.String(fileName),
			Caption:       capPtr,
			ContextInfo:   ci,
		}}
	}
	resp, err := b.client.SendMessage(ctx, chat, msg)
	return resp.ID, err
}

// react puts an emoji on one of the owner's messages ("" removes it).
func (b *bridge) react(ctx context.Context, chat types.JID, id, emoji string) error {
	_, err := b.client.SendMessage(ctx, chat, b.client.BuildReaction(chat, chat.ToNonAD(), id, emoji))
	return err
}

func (b *bridge) setTyping(ctx context.Context, chat types.JID, on bool) error {
	state := types.ChatPresencePaused
	if on {
		state = types.ChatPresenceComposing
	}
	return b.client.SendChatPresence(ctx, chat, state, types.ChatPresenceMediaText)
}
