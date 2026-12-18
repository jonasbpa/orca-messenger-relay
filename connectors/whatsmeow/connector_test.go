package main

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// relaySide drives the connector over in-memory pipes, as the relay would.
type relaySide struct {
	t         *testing.T
	in        *io.PipeWriter
	lines     chan map[string]any
	nextID    int
	inbound   []map[string]any
	strangers []map[string]any
	account   string
}

func startConnector(t *testing.T) *relaySide {
	t.Helper()
	toConn, connIn := io.Pipe()
	connOut, fromConn := io.Pipe()
	c := &connector{relay: newPeer(fromConn)}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		_ = c.relay.serve(ctx, toConn, c.handle)
		close(done)
	}()
	r := &relaySide{t: t, in: connIn, lines: make(chan map[string]any, 64)}
	go func() {
		scanner := bufio.NewScanner(connOut)
		for scanner.Scan() {
			var m map[string]any
			if err := json.Unmarshal(scanner.Bytes(), &m); err != nil {
				t.Errorf("connector wrote a non-JSON line: %q", scanner.Text())
				continue
			}
			r.lines <- m
		}
	}()
	t.Cleanup(func() {
		_ = connIn.Close()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Error("connector did not stop on EOF")
		}
		cancel()
	})
	return r
}

func (r *relaySide) send(m map[string]any) {
	m["jsonrpc"] = "2.0"
	data, _ := json.Marshal(m)
	if _, err := r.in.Write(append(data, '\n')); err != nil {
		r.t.Fatal(err)
	}
}

// request sends a request and returns its answer, answering connector requests meanwhile.
func (r *relaySide) request(method string, params any) map[string]any {
	r.nextID++
	id := float64(r.nextID)
	r.send(map[string]any{"id": id, "method": method, "params": params})
	for {
		select {
		case m := <-r.lines:
			if m["method"] == "inbound" {
				r.inbound = append(r.inbound, m["params"].(map[string]any))
				r.send(map[string]any{"id": m["id"], "result": map[string]any{"accepted": true}})
				continue
			}
			if m["method"] == "stranger" {
				r.strangers = append(r.strangers, m["params"].(map[string]any))
				r.send(map[string]any{"id": m["id"], "result": map[string]any{"allowed": false}})
				continue
			}
			if m["method"] == "status" {
				p := m["params"].(map[string]any)
				if p["state"] == "connected" {
					r.account, _ = p["account"].(string)
				}
				continue
			}
			if m["method"] != nil && m["id"] == nil {
				continue // notification
			}
			if m["id"] == id {
				return m
			}
		case <-time.After(5 * time.Second):
			r.t.Fatalf("no answer to %s", method)
		}
	}
}

func (r *relaySide) initialize(dir string) map[string]any {
	return r.request("initialize", map[string]any{
		"protocol": "1.0", "instance": "wa", "stateDir": dir, "inboxDir": filepath.Join(dir, "inbox"),
		"settings": map[string]any{"allowed": []string{"15551234567"}}, "conformance": true,
	})
}

func TestHandshakeAndFixtures(t *testing.T) {
	dir := t.TempDir()
	r := startConnector(t)
	init := r.initialize(dir)
	result := init["result"].(map[string]any)
	if result["protocol"] != "1.3" || result["connector"].(map[string]any)["platform"] != "whatsapp" {
		t.Fatalf("initialize = %v", init)
	}
	r.send(map[string]any{"method": "initialized"})

	for _, fixture := range []string{"text", "quote", "voice", "photo", "document", "unsupported", "sticker", "location", "contact", "edit", "delete"} {
		before := len(r.inbound)
		res := r.request("test.simulateInbound", map[string]any{"fixture": fixture})
		if res["error"] != nil {
			t.Fatalf("%s: %v", fixture, res["error"])
		}
		if len(r.inbound) != before+1 {
			t.Fatalf("%s: expected one inbound", fixture)
		}
	}
	for _, fixture := range []string{"notAllowed", "group"} {
		before := len(r.inbound)
		res := r.request("test.simulateInbound", map[string]any{"fixture": fixture})
		if res["result"].(map[string]any)["emitted"] != float64(0) || len(r.inbound) != before {
			t.Fatalf("%s should be dropped", fixture)
		}
	}
	// Both are told to the relay as strangers (protocol 1.2): a person, and a group with its name.
	if len(r.strangers) != 2 || r.strangers[0]["sender"] == "" || r.strangers[1]["group"].(map[string]any)["name"] != "Fixture group" {
		t.Fatalf("strangers = %v", r.strangers)
	}
	if r.account != fixtureBot {
		t.Fatalf("expected paired account in connected status, got %q", r.account)
	}
	voice := r.inbound[2]
	media := voice["media"].(map[string]any)
	if media["voice"] != true || !strings.HasPrefix(media["path"].(string), filepath.Join(dir, "inbox")) {
		t.Fatalf("voice media = %v", media)
	}
	if res := r.request("test.simulateInbound", map[string]any{"fixture": "buttonTap"}); errorKind(res) != "unsupported" {
		t.Fatalf("buttonTap = %v", res)
	}
}

func TestCommands(t *testing.T) {
	dir := t.TempDir()
	r := startConnector(t)
	r.initialize(dir)
	r.send(map[string]any{"method": "initialized"})
	chat := "15551234567@s.whatsapp.net"
	file := filepath.Join(dir, "a.pdf")
	if err := os.WriteFile(file, []byte("%PDF"), 0o600); err != nil {
		t.Fatal(err)
	}
	ok := map[string]map[string]any{
		"send.text":     {"chat": chat, "text": "hi", "replyTo": "X1"},
		"send.file":     {"chat": chat, "path": file, "mime": "application/pdf", "name": "a.pdf"},
		"send.location": {"chat": chat, "latitude": 1.0, "longitude": 2.0},
		"send.contact":  {"chat": chat, "name": "Sam", "phone": "+15550001111"},
		"edit":          {"chat": chat, "messageId": "M1", "text": "fixed"},
		"delete":        {"chat": chat, "messageId": "M1"},
		"react":         {"chat": chat, "messageId": "M1", "emoji": ""},
		"typing":        {"chat": chat, "on": true},
	}
	for method, params := range ok {
		if res := r.request(method, params); res["error"] != nil {
			t.Fatalf("%s: %v", method, res["error"])
		}
	}
	if res := r.request("send.file", map[string]any{"chat": chat, "path": filepath.Join(dir, "missing.pdf")}); errorKind(res) != "notFound" {
		t.Fatalf("missing file = %v", res)
	}
	if res := r.request("send.poll", map[string]any{"chat": chat, "question": "q", "options": []string{"a", "b"}}); errorKind(res) != "unsupported" {
		t.Fatalf("poll = %v", res)
	}
	if res := r.request("send.text", map[string]any{"chat": chat, "text": "q", "buttons": [][]any{}}); errorKind(res) != "unsupported" {
		t.Fatalf("buttons = %v", res)
	}
	if res := r.request("no.such", map[string]any{}); res["error"].(map[string]any)["code"] != float64(codeNoMethod) {
		t.Fatalf("unknown method = %v", res)
	}
	if res := r.request("health", nil); res["result"].(map[string]any)["connected"] != true {
		t.Fatalf("health = %v", res)
	}
}

func TestRejectsUnknownMajor(t *testing.T) {
	r := startConnector(t)
	res := r.request("initialize", map[string]any{"protocol": "2.0", "stateDir": "x", "inboxDir": "y"})
	if res["error"] == nil {
		t.Fatalf("expected an error, got %v", res)
	}
	// Health and shutdown after a refused handshake must not panic.
	if h := r.request("health", nil); h["result"].(map[string]any)["connected"] != false {
		t.Fatalf("health = %v", h)
	}
	if s := r.request("shutdown", nil); s["error"] != nil {
		t.Fatalf("shutdown = %v", s)
	}
}

func errorKind(res map[string]any) string {
	e, _ := res["error"].(map[string]any)
	if e == nil {
		return ""
	}
	data, _ := e["data"].(map[string]any)
	kind, _ := data["kind"].(string)
	return kind
}
