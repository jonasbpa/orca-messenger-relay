package main

import (
	"bufio"
	"encoding/json"
	"os"
	"path/filepath"

	"go.mau.fi/whatsmeow/types"
)

// authorsFile is in the connector's state folder, so a restart does not forget who wrote what.
const authorsFile = "group-authors.jsonl"

// maxAuthorLine is far more than the four values of a line need.
const maxAuthorLine = 1024

// authorLine is one line of the file: IDs only, never what a message says.
type authorLine struct {
	Chat   string `json:"chat"`
	ID     string `json:"id"`
	Author string `json:"author"`
	Own    bool   `json:"own,omitempty"`
}

// open reads the authors kept in dir, and keeps new ones there from now on.
func (a *authors) open(dir string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.path = filepath.Join(dir, authorsFile)
	f, err := os.Open(a.path)
	if err != nil {
		if !os.IsNotExist(err) {
			a.failed(err)
		}
		return
	}
	lines := bufio.NewScanner(f)
	lines.Buffer(nil, maxAuthorLine)
	for lines.Scan() {
		a.lines++
		var l authorLine
		// A line cut short by a crash is skipped.
		if json.Unmarshal(lines.Bytes(), &l) != nil {
			continue
		}
		chat, err1 := types.ParseJID(l.Chat)
		jid, err2 := types.ParseJID(l.Author)
		if err1 == nil && err2 == nil {
			a.add(messageRef{chat, l.ID}, author{jid: jid, own: l.Own})
		}
	}
	_ = f.Close()
	// Written anew: bounded again, and the next line starts on a line of its own.
	a.rewrite()
}

// save adds one line, or writes the file anew once it has twice the lines it needs.
func (a *authors) save(ref messageRef, who author) {
	if a.path == "" {
		return
	}
	if a.lines >= 2*maxAuthors {
		a.rewrite()
		return
	}
	f, err := os.OpenFile(a.path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err == nil {
		_, err = f.Write(line(ref, who))
		if e := f.Close(); err == nil {
			err = e
		}
		a.lines++
	}
	a.failed(err)
}

func (a *authors) rewrite() {
	var all []byte
	for _, ref := range a.order {
		all = append(all, line(ref, a.known[ref])...)
	}
	tmp := a.path + ".tmp"
	err := os.WriteFile(tmp, all, 0o600)
	if err == nil {
		err = os.Rename(tmp, a.path)
	}
	if err == nil {
		a.lines = len(a.order)
	}
	a.failed(err)
}

// forget drops everything: another account may be linked next.
func (a *authors) forget() {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.known, a.order, a.lines = nil, nil, 0
	if a.path != "" {
		if err := os.Remove(a.path); !os.IsNotExist(err) {
			a.failed(err)
		}
	}
}

// failed says once that the file does not work; the authors are still remembered in memory.
func (a *authors) failed(err error) {
	if err != nil && !a.warned {
		a.warned = true
		logf("warn", "could not keep the authors of group messages for after a restart: %v", err)
	}
}

func line(ref messageRef, who author) []byte {
	b, _ := json.Marshal(authorLine{Chat: ref.chat.String(), ID: ref.id, Author: who.jid.String(), Own: who.own})
	return append(b, '\n')
}
