package main

import (
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"go.mau.fi/whatsmeow/types"
)

// WhatsApp's limit for documents is far higher, but anything this big should go as a link.
const maxFileBytes = 64 << 20

func (b *bridge) routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", b.handleHealth)
	mux.HandleFunc("POST /send", b.handleSend)
	mux.HandleFunc("POST /send-file", b.handleSendFile)
	mux.HandleFunc("POST /react", b.handleReact)
	mux.HandleFunc("POST /typing", b.handleTyping)
	return b.auth(mux)
}

func (b *bridge) auth(next http.Handler) http.Handler {
	expected := []byte("Bearer " + b.cfg.token)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got := []byte(r.Header.Get("Authorization"))
		if subtle.ConstantTimeCompare(got, expected) != 1 {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (b *bridge) handleHealth(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"connected": b.client.IsConnected(),
		"loggedIn":  b.client.IsLoggedIn(),
	})
}

type sendRequest struct {
	Chat    string `json:"chat"`
	Text    string `json:"text"`
	Path    string `json:"path"`
	Caption string `json:"caption"`
	// Name shown for a document; defaults to the file's base name.
	FileName string `json:"fileName"`
	// ID of the owner's message this one replies to (quotes).
	ReplyTo string `json:"replyTo"`
	// Message to react to, and the emoji ("" removes the reaction).
	ID    string `json:"id"`
	Emoji string `json:"emoji"`
	On    bool   `json:"on"`
}

func (b *bridge) handleSend(w http.ResponseWriter, r *http.Request) {
	req, chat, ok := b.decode(w, r)
	if !ok {
		return
	}
	if strings.TrimSpace(req.Text) == "" {
		http.Error(w, "text is required", http.StatusBadRequest)
		return
	}
	id, err := b.sendText(r.Context(), chat, req.Text, req.ReplyTo)
	if err != nil {
		b.log.Errorf("send text failed: %v", err)
		http.Error(w, "send failed", http.StatusBadGateway)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "id": id})
}

func (b *bridge) handleSendFile(w http.ResponseWriter, r *http.Request) {
	req, chat, ok := b.decode(w, r)
	if !ok {
		return
	}
	data, err := readFile(req.Path)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	name := req.FileName
	if name == "" {
		name = filepath.Base(req.Path)
	}
	id, err := b.sendFile(r.Context(), chat, data, fileMime(req.Path, data), name, req.Caption, req.ReplyTo)
	if err != nil {
		b.log.Errorf("send file failed: %v", err)
		http.Error(w, "send failed", http.StatusBadGateway)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "id": id})
}

func (b *bridge) handleReact(w http.ResponseWriter, r *http.Request) {
	req, chat, ok := b.decode(w, r)
	if !ok {
		return
	}
	if strings.TrimSpace(req.ID) == "" {
		http.Error(w, "id is required", http.StatusBadRequest)
		return
	}
	if err := b.react(r.Context(), chat, req.ID, req.Emoji); err != nil {
		b.log.Errorf("react failed: %v", err)
		http.Error(w, "react failed", http.StatusBadGateway)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (b *bridge) handleTyping(w http.ResponseWriter, r *http.Request) {
	req, chat, ok := b.decode(w, r)
	if !ok {
		return
	}
	_ = b.setTyping(r.Context(), chat, req.On)
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (b *bridge) decode(w http.ResponseWriter, r *http.Request) (sendRequest, types.JID, bool) {
	var req sendRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&req); err != nil {
		http.Error(w, "invalid json", http.StatusBadRequest)
		return req, types.JID{}, false
	}
	chat, err := types.ParseJID(req.Chat)
	if err != nil || chat.User == "" {
		http.Error(w, "invalid chat", http.StatusBadRequest)
		return req, types.JID{}, false
	}
	return req, chat, true
}

func readFile(path string) ([]byte, error) {
	if !filepath.IsAbs(path) {
		return nil, errors.New("path must be absolute")
	}
	info, err := os.Stat(path)
	if err != nil {
		return nil, errors.New("file not found")
	}
	if !info.Mode().IsRegular() || info.Size() > maxFileBytes {
		return nil, errors.New("file must be a regular file up to 64MB")
	}
	return os.ReadFile(path)
}

// fileMime prefers the extension (documents sniff as text or zip) and falls back to sniffing.
func fileMime(path string, data []byte) string {
	if t := mime.TypeByExtension(strings.ToLower(filepath.Ext(path))); t != "" {
		return strings.TrimSpace(strings.SplitN(t, ";", 2)[0])
	}
	return strings.SplitN(http.DetectContentType(data), ";", 2)[0]
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
