package main

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/store/sqlstore"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	waLog "go.mau.fi/whatsmeow/util/log"
	_ "modernc.org/sqlite"
)

// whatsApp is the real platform: a whatsmeow client linked as a secondary device.
type whatsApp struct {
	dbPath    string
	pairPhone string
	client    *whatsmeow.Client
	// Group subjects already looked up (also "" for one that could not be).
	names   map[types.JID]string
	namesMu sync.Mutex
}

func newWhatsApp(dbPath, pairPhone string) *whatsApp {
	return &whatsApp{dbPath: dbPath, pairPhone: digitsOnly(pairPhone)}
}

// stderrLog keeps whatsmeow's logs off stdout (which carries the protocol).
type stderrLog struct {
	module string
	min    int
}

var levels = map[string]int{"DEBUG": 0, "INFO": 1, "WARN": 2, "ERROR": 3}

func (l stderrLog) log(level, msg string, args ...any) {
	if levels[level] >= l.min {
		fmt.Fprintf(os.Stderr, "%s [%s] %s\n", level, l.module, fmt.Sprintf(msg, args...))
	}
}
func (l stderrLog) Errorf(msg string, args ...any) { l.log("ERROR", msg, args...) }
func (l stderrLog) Warnf(msg string, args ...any)  { l.log("WARN", msg, args...) }
func (l stderrLog) Infof(msg string, args ...any)  { l.log("INFO", msg, args...) }
func (l stderrLog) Debugf(msg string, args ...any) { l.log("DEBUG", msg, args...) }
func (l stderrLog) Sub(module string) waLog.Logger {
	return stderrLog{module: l.module + "/" + module, min: l.min}
}

func (w *whatsApp) start(ctx context.Context, c *connector) error {
	if err := os.MkdirAll(filepath.Dir(w.dbPath), 0o700); err != nil {
		return err
	}
	dsn := fmt.Sprintf("file:%s?_pragma=foreign_keys(1)&_pragma=busy_timeout(5000)", w.dbPath)
	container, err := sqlstore.New(ctx, "sqlite", dsn, stderrLog{module: "store", min: 2})
	if err != nil {
		return fmt.Errorf("open session store: %w", err)
	}
	device, err := container.GetFirstDevice(ctx)
	if err != nil {
		return fmt.Errorf("load device: %w", err)
	}
	w.client = whatsmeow.NewClient(device, stderrLog{module: "whatsapp", min: 2})
	w.client.AddEventHandler(func(evt any) {
		switch v := evt.(type) {
		case *events.Message:
			c.enqueue(v)
		case *events.Connected:
			var account string
			if jid := w.client.Store.ID; jid != nil && jid.Server == types.DefaultUserServer {
				account = jid.User
			}
			c.connected(account)
		case *events.Disconnected:
			c.status("disconnected", "")
		case *events.LoggedOut:
			c.authors.forget()
			c.status("loggedOut", "logged out by WhatsApp; delete the session db and pair again")
		case *events.PairSuccess:
			logf("info", "paired successfully")
		}
	})

	if w.client.Store.ID != nil {
		return w.client.Connect()
	}
	c.authors.forget()
	c.status("pairing", "")
	if w.pairPhone != "" {
		if err := w.client.Connect(); err != nil {
			return err
		}
		code, err := w.client.PairPhone(ctx, w.pairPhone, true, whatsmeow.PairClientChrome, "Chrome (Linux)")
		if err != nil {
			return fmt.Errorf("pair code: %w", err)
		}
		c.relay.notify("pairing", map[string]any{"kind": "code", "value": code})
		logf("info", "pairing code ready: run `orca-relay pair <connector>` to see it")
		return nil
	}
	qrChan, err := w.client.GetQRChannel(ctx)
	if err != nil {
		return err
	}
	if err := w.client.Connect(); err != nil {
		return err
	}
	go func() {
		for item := range qrChan {
			switch item.Event {
			case whatsmeow.QRChannelEventCode:
				c.relay.notify("pairing", map[string]any{
					"kind": "qr", "value": item.Code,
					"expiresAt": time.Now().Add(item.Timeout).UTC().Format(time.RFC3339),
				})
				// The code itself stays out of the log: `orca-relay pair` shows it.
				logf("info", "QR code ready: run `orca-relay pair <connector>` to see it")
			case whatsmeow.QRChannelSuccess.Event:
				logf("info", "paired successfully")
			default:
				if item.Error != nil {
					c.status("error", "pairing failed: "+item.Error.Error())
				}
			}
		}
	}()
	return nil
}

func (w *whatsApp) stop() {
	if w.client != nil {
		w.client.Disconnect()
	}
}

func (w *whatsApp) connected() bool { return w.client != nil && w.client.IsConnected() }
func (w *whatsApp) loggedIn() bool  { return w.client != nil && w.client.IsLoggedIn() }

func (w *whatsApp) send(ctx context.Context, chat types.JID, msg *waE2E.Message) (string, types.JID, error) {
	resp, err := w.client.SendMessage(ctx, chat, msg)
	as := resp.Sender
	if as.IsEmpty() && w.client.Store.ID != nil {
		as = *w.client.Store.ID
	}
	return resp.ID, as, err
}

func (w *whatsApp) upload(ctx context.Context, data []byte, kind whatsmeow.MediaType) (whatsmeow.UploadResponse, error) {
	return w.client.Upload(ctx, data, kind)
}

func (w *whatsApp) download(ctx context.Context, msg whatsmeow.DownloadableMessage) ([]byte, error) {
	return w.client.Download(ctx, msg)
}

func (w *whatsApp) markRead(ctx context.Context, id string, chat, sender types.JID) {
	_ = w.client.MarkRead(ctx, []types.MessageID{id}, time.Now(), chat, sender)
}

func (w *whatsApp) presence(ctx context.Context, chat types.JID, on bool) error {
	state := types.ChatPresencePaused
	if on {
		state = types.ChatPresenceComposing
	}
	return w.client.SendChatPresence(ctx, chat, state, types.ChatPresenceMediaText)
}

func (w *whatsApp) phoneOf(ctx context.Context, info types.MessageInfo) string {
	for _, jid := range []types.JID{info.Sender, info.SenderAlt} {
		if jid.Server == types.DefaultUserServer {
			return jid.User
		}
	}
	if info.Sender.Server == types.HiddenUserServer {
		if pn, err := w.client.Store.LIDs.GetPNForLID(ctx, info.Sender.ToNonAD()); err == nil && !pn.IsEmpty() {
			return pn.User
		}
	}
	return ""
}

func (w *whatsApp) groupName(ctx context.Context, chat types.JID) string {
	w.namesMu.Lock()
	name, ok := w.names[chat]
	w.namesMu.Unlock()
	if ok || w.client == nil {
		return name
	}
	if info, err := w.client.GetGroupInfo(ctx, chat); err == nil {
		name = info.Name
	} else {
		logf("warn", "could not read a group's name: %v", err)
	}
	w.namesMu.Lock()
	if w.names == nil {
		w.names = map[types.JID]string{}
	}
	w.names[chat] = name
	w.namesMu.Unlock()
	return name
}

func (w *whatsApp) leaveGroup(ctx context.Context, chat types.JID) error {
	if w.client == nil {
		return errNotConnected()
	}
	return w.client.LeaveGroup(ctx, chat)
}

func (w *whatsApp) ownJIDs() []types.JID {
	own := []types.JID{w.client.Store.LID}
	if w.client.Store.ID != nil {
		own = append(own, *w.client.Store.ID)
	}
	return own
}
