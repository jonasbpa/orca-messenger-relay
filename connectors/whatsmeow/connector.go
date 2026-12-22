package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
)

// version is set at build time (-ldflags "-X main.version=...").
var version = "0.3.0" // x-release-please-version

// platform is what the connector needs from WhatsApp. The real one wraps a whatsmeow client
// (whatsapp.go); the conformance one fakes it (fake.go).
type platform interface {
	start(ctx context.Context, c *connector) error
	stop()
	connected() bool
	loggedIn() bool
	// send returns the message's ID and the identity it was sent as.
	send(ctx context.Context, chat types.JID, msg *waE2E.Message) (string, types.JID, error)
	upload(ctx context.Context, data []byte, kind whatsmeow.MediaType) (whatsmeow.UploadResponse, error)
	download(ctx context.Context, msg whatsmeow.DownloadableMessage) ([]byte, error)
	markRead(ctx context.Context, id string, chat, sender types.JID)
	presence(ctx context.Context, chat types.JID, on bool) error
	// phoneOf resolves a sender to a phone number (following LID addressing).
	phoneOf(ctx context.Context, info types.MessageInfo) string
	ownJIDs() []types.JID
	// groupName is a group's subject ("" when unknown); looked up once per group.
	groupName(ctx context.Context, chat types.JID) string
	// leaveGroup makes the bot leave a group.
	leaveGroup(ctx context.Context, chat types.JID) error
}

type connector struct {
	relay   *peer
	init    initializeParams
	allowed map[string]struct{}
	groups  bool // settings.groups is mentions or all
	// The same group policy the relay applies before forwarding.
	everyGroupMessage bool
	anyGroupSender    bool
	allowedGroups     map[string]struct{}
	platform          platform
	queue             chan *events.Message
	wg                sync.WaitGroup
	// Groups last told to the relay as requests, and when.
	groupsTold   map[string]time.Time
	groupsToldMu sync.Mutex
	authors      authors
}

func capabilities() map[string]any {
	return map[string]any{
		"text":         map[string]any{"maxChunk": 3500, "formatting": "whatsapp"},
		"files":        map[string]any{"maxBytes": maxFileBytes, "photo": true, "document": true},
		"voiceIn":      true,
		"reply":        true,
		"reactions":    true,
		"typing":       map[string]any{"mode": "oneshot"},
		"edit":         map[string]any{"out": true, "in": true},
		"delete":       map[string]any{"out": true, "in": true},
		"stickers":     map[string]any{"out": true, "in": true},
		"location":     map[string]any{"out": true, "in": true},
		"contacts":     map[string]any{"out": true, "in": true},
		"pairing":      []string{"qr", "code"},
		"readReceipts": true,
		"groups":       true,
		"strangers":    true,
		"leaveGroups":  true,
	}
}

// strangerParams is a `stranger` request (protocol 1.2): someone the connector does not forward.
type strangerParams struct {
	Chat       string     `json:"chat"`
	Sender     string     `json:"sender"`
	SenderName string     `json:"senderName,omitempty"`
	Group      *groupInfo `json:"group,omitempty"`
	Preview    string     `json:"preview,omitempty"`
}

type strangerResult struct {
	Allowed bool   `json:"allowed"`
	Reply   string `json:"reply,omitempty"`
}

// groupDue says whether to tell the relay about a group again (at most every ten minutes).
func (c *connector) groupDue(chat string) bool {
	c.groupsToldMu.Lock()
	defer c.groupsToldMu.Unlock()
	if c.groupsTold == nil {
		c.groupsTold = map[string]time.Time{}
	}
	if at, ok := c.groupsTold[chat]; ok && time.Since(at) < 10*time.Minute {
		return false
	}
	c.groupsTold[chat] = time.Now()
	return true
}

// stranger tells the relay about someone it does not forward, and sends its reply when the
// relay let them in (an invite code as their message).
func (c *connector) stranger(ctx context.Context, evt *events.Message, phone string, drop dropReason) {
	p := strangerParams{Chat: evt.Info.Chat.String(), Sender: phone, SenderName: evt.Info.PushName}
	if drop == dropGroup {
		if !c.groupDue(p.Chat) {
			return
		}
		p.SenderName = ""
		p.Group = &groupInfo{Name: c.platform.groupName(ctx, evt.Info.Chat)}
	} else {
		if phone == "" {
			return
		}
		text, _ := extractText(evt.Message)
		if r := []rune(text); len(r) > 200 {
			text = string(r[:200])
		}
		p.Preview = text
	}
	var res strangerResult
	if err := c.relay.call(ctx, "stranger", p, &res); err != nil {
		return
	}
	if res.Allowed && res.Reply != "" {
		_, _, _ = c.platform.send(ctx, evt.Info.Chat, textMessage(res.Reply, nil))
	}
}

// listFrom reads a list setting: an array or a comma-separated string.
func listFrom(settings map[string]any, key string) map[string]struct{} {
	out := map[string]struct{}{}
	add := func(s string) {
		if s = strings.TrimSpace(s); s != "" {
			out[s] = struct{}{}
		}
	}
	switch v := settings[key].(type) {
	case string:
		for _, s := range strings.Split(v, ",") {
			add(s)
		}
	case []any:
		for _, s := range v {
			if s, ok := s.(string); ok {
				add(s)
			}
		}
	}
	return out
}

// wantsMedia says whether to download a message's media: always in private chats, and in
// groups only for messages the relay can forward.
func (c *connector) wantsMedia(m inboundMessage) bool {
	if m.Group == nil {
		return true
	}
	if _, ok := c.allowedGroups[m.Chat]; !ok {
		return false
	}
	_, senderAllowed := c.allowed[m.Sender]
	return c.groups && (c.anyGroupSender || senderAllowed) && (c.everyGroupMessage || m.Mentioned)
}

// allowedFrom reads settings.allowed: a list or a comma-separated string of phone numbers.
func allowedFrom(settings map[string]any) map[string]struct{} {
	allowed := map[string]struct{}{}
	add := func(s string) {
		if n := digitsOnly(s); n != "" {
			allowed[n] = struct{}{}
		}
	}
	switch v := settings["allowed"].(type) {
	case string:
		for _, s := range strings.Split(v, ",") {
			add(s)
		}
	case []any:
		for _, s := range v {
			add(fmt.Sprint(s))
		}
	}
	return allowed
}

func settingString(settings map[string]any, key string) string {
	if v, ok := settings[key].(string); ok {
		return strings.TrimSpace(v)
	}
	return ""
}

// handle serves the relay's requests.
func (c *connector) handle(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	switch method {
	case "initialize":
		return c.initialize(raw)
	case "initialized":
		go c.startPlatform(ctx)
		return nil, nil
	case "health":
		if c.platform == nil {
			return map[string]any{"connected": false, "loggedIn": false}, nil
		}
		return map[string]any{"connected": c.platform.connected(), "loggedIn": c.platform.loggedIn()}, nil
	case "shutdown":
		// Before a successful initialize there is nothing to stop.
		if c.platform != nil {
			c.platform.stop()
		}
		return struct{}{}, nil
	}
	if c.platform == nil {
		return nil, errInvalid("initialize first")
	}
	var p sendParams
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &p); err != nil {
			return nil, errInvalid("invalid params: " + err.Error())
		}
	}
	if method == "test.simulateInbound" {
		return c.simulate(ctx, p.Fixture)
	}
	switch method {
	case "send.text", "send.file", "send.sticker", "send.location", "send.contact", "edit", "delete", "react", "typing", "group.leave":
	case "send.poll":
		return nil, errUnsupported("polls on whatsmeow")
	case "media.download":
		return nil, errUnsupported("media.download (media arrives with its path)")
	default:
		return nil, &rpcError{Code: codeNoMethod, Message: "method not found: " + method}
	}
	chat, err := types.ParseJID(p.Chat)
	if err != nil || chat.User == "" {
		return nil, errInvalid("invalid chat")
	}
	if !c.platform.connected() {
		return nil, errNotConnected()
	}
	return c.command(ctx, method, chat, p)
}

func (c *connector) command(ctx context.Context, method string, chat types.JID, p sendParams) (any, error) {
	send := func(msg *waE2E.Message) (any, error) {
		id, as, err := c.platform.send(ctx, chat, msg)
		if err != nil {
			return nil, err
		}
		c.authors.remember(chat, id, author{jid: as, own: true})
		return sentResult{MessageID: id}, nil
	}
	switch method {
	case "send.text":
		if p.Buttons != nil {
			return nil, errUnsupported("buttons on whatsmeow")
		}
		if p.ForceReply != nil {
			return nil, errUnsupported("forceReply on whatsmeow")
		}
		if strings.TrimSpace(p.Text) == "" {
			return nil, errInvalid("text is required")
		}
		return send(textMessage(p.Text, c.authors.quoting(chat, p.ReplyTo)))
	case "send.file":
		data, mimeType, err := readFile(p.Path, p.Mime)
		if err != nil {
			return nil, err
		}
		kind, mediaType := "document", whatsmeow.MediaDocument
		if p.AsPhoto {
			kind, mediaType = "photo", whatsmeow.MediaImage
		}
		up, err := c.platform.upload(ctx, data, mediaType)
		if err != nil {
			return nil, fmt.Errorf("upload: %w", err)
		}
		name := p.Name
		if name == "" {
			name = filepath.Base(p.Path)
		}
		return send(mediaMessage(up, kind, mimeType, name, p.Caption, c.authors.quoting(chat, p.ReplyTo)))
	case "send.sticker":
		if p.Path == "" {
			return nil, errInvalid("a sticker needs a .webp path on WhatsApp (fileId is Telegram only)")
		}
		data, _, err := readFile(p.Path, "image/webp")
		if err != nil {
			return nil, err
		}
		up, err := c.platform.upload(ctx, data, whatsmeow.MediaImage)
		if err != nil {
			return nil, fmt.Errorf("upload: %w", err)
		}
		return send(mediaMessage(up, "sticker", "image/webp", "", "", c.authors.quoting(chat, p.ReplyTo)))
	case "send.location":
		if p.Latitude == nil || p.Longitude == nil {
			return nil, errInvalid("latitude and longitude are required")
		}
		return send(locationMessage(*p.Latitude, *p.Longitude, p.Name, p.Address, c.authors.quoting(chat, p.ReplyTo)))
	case "send.contact":
		if p.Name == "" || p.Phone == "" {
			return nil, errInvalid("name and phone are required")
		}
		vcard := p.Vcard
		if vcard == "" {
			vcard = buildVcard(p.Name, p.Phone)
		}
		return send(contactMessage(p.Name, vcard, c.authors.quoting(chat, p.ReplyTo)))
	case "edit":
		if p.Buttons != nil {
			if b, ok := p.Buttons.([]any); !ok || len(b) > 0 {
				return nil, errUnsupported("buttons on whatsmeow")
			}
		}
		if p.MessageID == "" || strings.TrimSpace(p.Text) == "" {
			return nil, errInvalid("messageId and text are required")
		}
		_, _, err := c.platform.send(ctx, chat, editMessage(chat, p.MessageID, p.Text))
		return struct{}{}, err
	case "delete":
		if p.MessageID == "" {
			return nil, errInvalid("messageId is required")
		}
		_, _, err := c.platform.send(ctx, chat, revokeMessage(chat, p.MessageID))
		return struct{}{}, err
	case "react":
		if p.MessageID == "" || p.Emoji == nil {
			return nil, errInvalid("messageId and emoji are required")
		}
		to, ok := c.authors.of(chat, p.MessageID)
		if !ok {
			return nil, errNotFound("the message to react to is not a recent one of this group")
		}
		_, _, err := c.platform.send(ctx, chat, reactionMessage(chat, p.MessageID, *p.Emoji, to))
		return struct{}{}, err
	case "typing":
		_ = c.platform.presence(ctx, chat, p.On)
		return struct{}{}, nil
	case "group.leave":
		if chat.Server != types.GroupServer {
			return nil, errInvalid("chat: a group")
		}
		if err := c.platform.leaveGroup(ctx, chat); err != nil {
			return nil, err
		}
		c.groupsToldMu.Lock()
		delete(c.groupsTold, chat.String())
		c.groupsToldMu.Unlock()
		return struct{}{}, nil
	}
	return nil, &rpcError{Code: codeNoMethod, Message: "method not found: " + method}
}

func (c *connector) initialize(raw json.RawMessage) (any, error) {
	if err := json.Unmarshal(raw, &c.init); err != nil {
		return nil, errInvalid("invalid initialize params")
	}
	major, _, _ := strings.Cut(c.init.Protocol, ".")
	if major != "1" {
		return nil, newError(codeInvalidReq, "invalid", "unsupported protocol "+c.init.Protocol+" (this connector speaks 1.x)")
	}
	if c.init.InboxDir == "" || c.init.StateDir == "" {
		return nil, errInvalid("stateDir and inboxDir are required")
	}
	if c.init.BotName == "" {
		c.init.BotName = "The bot"
	}
	c.allowed = allowedFrom(c.init.Settings)
	switch settingString(c.init.Settings, "groups") {
	case "all":
		c.groups, c.everyGroupMessage = true, true
	case "mentions":
		c.groups = true
	}
	c.allowedGroups = listFrom(c.init.Settings, "allowedGroups")
	c.anyGroupSender = settingString(c.init.Settings, "groupSenders") == "anyone"
	c.authors.open(c.init.StateDir)
	if c.init.Conformance || os.Getenv("RELAY_CONFORMANCE") == "1" {
		c.init.Conformance = true
		c.platform = newFakePlatform()
	} else {
		db := settingString(c.init.Settings, "db")
		if db == "" {
			db = filepath.Join(c.init.StateDir, "whatsapp.db")
		}
		c.platform = newWhatsApp(db, settingString(c.init.Settings, "pairPhone"))
	}
	return initializeResult{
		Protocol:     protocolVersion,
		Connector:    connectorInfo{Kind: "whatsmeow", Platform: "whatsapp", Version: version},
		Capabilities: capabilities(),
	}, nil
}

func (c *connector) startPlatform(ctx context.Context) {
	if c.platform == nil {
		return
	}
	if len(c.allowed) == 0 {
		logf("warn", "settings.allowed is empty: every message is dropped")
	}
	c.status("starting", "")
	c.queue = make(chan *events.Message, 256)
	c.wg.Add(1)
	go c.worker(ctx)
	if err := c.platform.start(ctx, c); err != nil {
		c.status("error", err.Error())
		logf("error", "start: %v", err)
	}
}

func (c *connector) status(state, detail string) {
	params := map[string]any{"state": state}
	if detail != "" {
		params["detail"] = detail
	}
	c.relay.notify("status", params)
}

func (c *connector) connected(account string) {
	params := map[string]any{"state": "connected"}
	if account != "" {
		params["account"] = account
	}
	c.relay.notify("status", params)
}

// enqueue keeps messages in arrival order: one worker downloads and forwards them in turn.
func (c *connector) enqueue(evt *events.Message) {
	if c.queue != nil {
		c.queue <- evt
	}
}

func (c *connector) worker(ctx context.Context) {
	defer c.wg.Done()
	for {
		select {
		case <-ctx.Done():
			return
		case evt := <-c.queue:
			_, _ = c.forward(ctx, evt)
		}
	}
}

// forward maps, downloads and delivers one message. It returns whether a message was sent to
// the relay, and its answer.
func (c *connector) forward(ctx context.Context, evt *events.Message) (bool, error) {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	phone := c.platform.phoneOf(ctx, evt.Info)
	m, drop := mapMessage(evt, phone, c.allowed, c.platform.ownJIDs(), c.groups)
	switch drop {
	case dropNone:
	case dropNotAllowed:
		logf("warn", "ignored a message from a number that is not allowed")
		c.relay.notify("audit", map[string]any{"event": "whatsapp-not-allowed"})
		c.stranger(ctx, evt, phone, drop)
		return false, nil
	case dropGroup:
		c.stranger(ctx, evt, phone, drop)
		return false, nil
	default:
		return false, nil
	}
	if m.msg.Group != nil {
		if !m.msg.Deleted { // an admin may delete what someone else wrote
			c.authors.remember(evt.Info.Chat, m.msg.ID, author{jid: evt.Info.Sender})
		}
		m.msg.Group.Name = c.platform.groupName(ctx, evt.Info.Chat)
	}
	if m.download != nil && c.wantsMedia(m.msg) {
		c.store(ctx, &m)
	}
	var res acceptResult
	err := c.relay.call(ctx, "inbound", m.msg, &res)
	if err == nil && res.Accepted {
		c.platform.markRead(ctx, evt.Info.ID, evt.Info.Chat, evt.Info.Sender)
		return true, nil
	}
	if m.msg.Group != nil {
		// Group chatter the relay does not forward is no failure: nothing to tell the group.
		if err != nil {
			logf("error", "deliver to the relay failed: %v", err)
		}
		return err == nil && res.Accepted, err
	}
	if err == nil {
		err = errors.New("relay did not accept the message")
	}
	logf("error", "deliver to the relay failed: %v", err)
	_, _, _ = c.platform.send(ctx, evt.Info.Chat, textMessage("⚠️ "+c.init.BotName+" is offline right now. Try again in a moment.", nil))
	return true, err
}

// store downloads a message's media into the inbox (mode 0600).
func (c *connector) store(ctx context.Context, m *mapped) {
	media := m.msg.Media
	data, err := c.platform.download(ctx, m.download)
	if err != nil {
		logf("error", "media download failed: %v", err)
		media.Error = "download failed"
		return
	}
	if len(data) > maxInboundBytes {
		media.Error = "file is too large"
		return
	}
	if err := os.MkdirAll(c.init.InboxDir, 0o700); err != nil {
		media.Error = "could not store the file"
		return
	}
	path, err := filepath.Abs(filepath.Join(c.init.InboxDir, safeName(m.msg.ID)+extensionFor(media.Mime, media.FileName)))
	if err == nil {
		err = os.WriteFile(path, data, 0o600)
	}
	if err != nil {
		media.Error = "could not store the file"
		return
	}
	media.Path = path
	if media.Size == 0 {
		media.Size = uint64(len(data))
	}
}

// readFile loads a file to send; mimeType is the relay's guess, refined by the extension.
func readFile(path, mimeType string) ([]byte, string, error) {
	if !filepath.IsAbs(path) {
		return nil, "", errInvalid("path must be absolute")
	}
	info, err := os.Stat(path)
	if err != nil || !info.Mode().IsRegular() {
		return nil, "", errNotFound("file not found: " + path)
	}
	if info.Size() > maxFileBytes {
		return nil, "", errTooLarge("file must be up to 64 MB")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, "", errNotFound("file not readable: " + path)
	}
	if mimeType == "" || mimeType == "application/octet-stream" {
		if t := mime.TypeByExtension(strings.ToLower(filepath.Ext(path))); t != "" {
			mimeType = strings.TrimSpace(strings.SplitN(t, ";", 2)[0])
		} else {
			mimeType = strings.SplitN(http.DetectContentType(data), ";", 2)[0]
		}
	}
	return data, mimeType, nil
}

func logf(level, format string, args ...any) {
	fmt.Fprintf(os.Stderr, "%s %s\n", strings.ToUpper(level), fmt.Sprintf(format, args...))
}
