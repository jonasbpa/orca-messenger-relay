package main

// Wire types of connector protocol v1 (docs/connector-protocol.md, schema/v1).

const protocolVersion = "1.0"

type initializeParams struct {
	Protocol    string         `json:"protocol"`
	Instance    string         `json:"instance"`
	StateDir    string         `json:"stateDir"`
	InboxDir    string         `json:"inboxDir"`
	BotName     string         `json:"botName"`
	Settings    map[string]any `json:"settings"`
	Conformance bool           `json:"conformance"`
}

type connectorInfo struct {
	Kind     string `json:"kind"`
	Platform string `json:"platform"`
	Version  string `json:"version"`
}

type initializeResult struct {
	Protocol     string         `json:"protocol"`
	Connector    connectorInfo  `json:"connector"`
	Capabilities map[string]any `json:"capabilities"`
}

type inboundMessage struct {
	ID         string        `json:"id"`
	Chat       string        `json:"chat"`
	Sender     string        `json:"sender"`
	SenderName string        `json:"senderName,omitempty"`
	TS         int64         `json:"ts"`
	Text       string        `json:"text"`
	Kind       string        `json:"kind"`
	Quoted     *quoted       `json:"quoted,omitempty"`
	Media      *inboundMedia `json:"media,omitempty"`
	Sticker    *sticker      `json:"sticker,omitempty"`
	Location   *location     `json:"location,omitempty"`
	Contacts   []contact     `json:"contacts,omitempty"`
	Edited     bool          `json:"edited,omitempty"`
	Deleted    bool          `json:"deleted,omitempty"`
	// Group messages (protocol 1.1): the group, and whether the bot was mentioned or replied to.
	Group     *groupInfo `json:"group,omitempty"`
	Mentioned bool       `json:"mentioned,omitempty"`
}

type groupInfo struct {
	Name string `json:"name,omitempty"`
}

type quoted struct {
	ID   string `json:"id"`
	Text string `json:"text,omitempty"`
	From string `json:"from,omitempty"`
}

type inboundMedia struct {
	Path     string `json:"path,omitempty"`
	Mime     string `json:"mime"`
	FileName string `json:"fileName,omitempty"`
	Size     uint64 `json:"size,omitempty"`
	Seconds  uint32 `json:"seconds,omitempty"`
	Voice    bool   `json:"voice,omitempty"`
	Error    string `json:"error,omitempty"`
}

type sticker struct {
	Emoji    string `json:"emoji,omitempty"`
	Animated bool   `json:"animated,omitempty"`
}

type location struct {
	Latitude  float64 `json:"latitude"`
	Longitude float64 `json:"longitude"`
	Name      string  `json:"name,omitempty"`
	Address   string  `json:"address,omitempty"`
}

type contact struct {
	Name   string   `json:"name"`
	Phones []string `json:"phones"`
	Vcard  string   `json:"vcard,omitempty"`
}

type acceptResult struct {
	Accepted bool `json:"accepted"`
}

// sendParams covers every send.* method plus edit, delete, react and typing.
type sendParams struct {
	Chat       string   `json:"chat"`
	Text       string   `json:"text"`
	ReplyTo    string   `json:"replyTo"`
	Path       string   `json:"path"`
	Mime       string   `json:"mime"`
	Name       string   `json:"name"`
	Caption    string   `json:"caption"`
	AsPhoto    bool     `json:"asPhoto"`
	FileID     string   `json:"fileId"`
	Latitude   *float64 `json:"latitude"`
	Longitude  *float64 `json:"longitude"`
	Address    string   `json:"address"`
	Phone      string   `json:"phone"`
	Vcard      string   `json:"vcard"`
	MessageID  string   `json:"messageId"`
	Emoji      *string  `json:"emoji"`
	On         bool     `json:"on"`
	Buttons    any      `json:"buttons"`
	ForceReply any      `json:"forceReply"`
	Fixture    string   `json:"fixture"`
}

type sentResult struct {
	MessageID string `json:"messageId,omitempty"`
}
