package main

import (
	"sync"

	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/types"
	"google.golang.org/protobuf/proto"
)

// maxAuthors bounds how many group messages are remembered.
const maxAuthors = 2000

type messageRef struct {
	chat types.JID
	id   string
}

type author struct {
	jid types.JID
	own bool // the bot wrote it
}

// authors remembers who wrote the recent group messages. A reply or reaction in a group has to
// name the author of the message it is about, and the relay only passes the message's ID.
type authors struct {
	mu    sync.Mutex
	known map[messageRef]author
	order []messageRef // oldest first
	// The file they are kept in ("" for none), and how many lines it has.
	path   string
	lines  int
	warned bool
}

func (a *authors) remember(chat types.JID, id string, who author) {
	if chat.Server != types.GroupServer || id == "" || len(id) > 128 || who.jid.IsEmpty() {
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	ref := messageRef{chat, id}
	who.jid = who.jid.ToNonAD()
	if known, ok := a.known[ref]; ok && known == who {
		return
	}
	a.add(ref, who)
	a.save(ref, who)
}

func (a *authors) add(ref messageRef, who author) {
	if a.known == nil {
		a.known = map[messageRef]author{}
	}
	if _, ok := a.known[ref]; !ok {
		a.order = append(a.order, ref)
	}
	a.known[ref] = who
	if len(a.order) > maxAuthors {
		delete(a.known, a.order[0])
		a.order = a.order[1:]
	}
}

func (a *authors) of(chat types.JID, id string) (author, bool) {
	if chat.Server != types.GroupServer {
		// The other side of a direct chat is the chat itself.
		return author{jid: chat.ToNonAD()}, true
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	who, ok := a.known[messageRef{chat, id}]
	return who, ok
}

// quoting makes a message a reply to the message replyTo (nil when there is none). A group
// message whose author is no longer known goes out without the quote: naming someone else as
// its author would put words in their mouth.
func (a *authors) quoting(chat types.JID, replyTo string) *waE2E.ContextInfo {
	if replyTo == "" {
		return nil
	}
	who, ok := a.of(chat, replyTo)
	if !ok {
		logf("warn", "a reply in a group went out without its quote: the quoted message is too old")
		return nil
	}
	return &waE2E.ContextInfo{
		StanzaID:      proto.String(replyTo),
		Participant:   proto.String(who.jid.String()),
		QuotedMessage: &waE2E.Message{Conversation: proto.String("")},
	}
}
