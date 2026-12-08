package main

import (
	"errors"
	"fmt"
	"net"
	"os"
	"strings"
)

type config struct {
	// Address the bridge HTTP API listens on. Loopback only.
	listenAddr string
	// Shared secret for both directions (agent -> bridge and bridge -> agent).
	token string
	// Where inbound messages are delivered.
	agentInboundURL string
	// SQLite file holding the WhatsApp device session (keys!).
	dbPath string
	// Folder where received media is stored for the bot to read.
	inboxDir string
	// Name of the bot behind the relay, used in the offline notice.
	botName string
	// Phone numbers (digits only, with country code) allowed to talk to the agent.
	allowedNumbers map[string]struct{}
}

func loadConfig() (config, error) {
	cfg := config{
		listenAddr:      envOr("RELAY_BRIDGE_ADDR", "127.0.0.1:7781"),
		token:           os.Getenv("RELAY_BRIDGE_TOKEN"),
		agentInboundURL: envOr("RELAY_BRIDGE_INBOUND_URL", "http://127.0.0.1:7780/internal/wa/inbound"),
		dbPath:          envOr("RELAY_WA_DB", "data/whatsapp.db"),
		inboxDir:        envOr("RELAY_INBOX_DIR", "data/inbox"),
		botName:         envOr("RELAY_BOT_NAME", "The bot"),
		allowedNumbers:  map[string]struct{}{},
	}

	if len(cfg.token) < 32 {
		return cfg, errors.New("RELAY_BRIDGE_TOKEN must be set (at least 32 characters)")
	}

	host, _, err := net.SplitHostPort(cfg.listenAddr)
	if err != nil {
		return cfg, fmt.Errorf("invalid RELAY_BRIDGE_ADDR: %w", err)
	}
	if ip := net.ParseIP(host); ip == nil || !ip.IsLoopback() {
		return cfg, errors.New("RELAY_BRIDGE_ADDR must be a loopback address")
	}

	for _, raw := range strings.Split(os.Getenv("RELAY_ALLOWED_NUMBERS"), ",") {
		n := digitsOnly(raw)
		if n != "" {
			cfg.allowedNumbers[n] = struct{}{}
		}
	}
	if len(cfg.allowedNumbers) == 0 {
		return cfg, errors.New("RELAY_ALLOWED_NUMBERS must list at least one phone number")
	}

	return cfg, nil
}

func envOr(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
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
