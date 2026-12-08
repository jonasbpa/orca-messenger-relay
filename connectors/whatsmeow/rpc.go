package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strconv"
	"sync"
)

// JSON-RPC 2.0 over newline-delimited JSON (docs/connector-protocol.md). stdout carries protocol
// messages only; everything else goes to stderr.

const (
	codeFailed       = -32000
	codeUnsupported  = -32001
	codeNotFound     = -32002
	codeRateLimited  = -32003
	codeTooLarge     = -32004
	codeNotConnected = -32005
	codeInvalidReq   = -32600
	codeNoMethod     = -32601
	codeInvalid      = -32602
)

type rpcMessage struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method,omitempty"`
	Params  json.RawMessage `json:"params,omitempty"`
	Result  json.RawMessage `json:"result,omitempty"`
	Error   *rpcError       `json:"error,omitempty"`
}

type rpcError struct {
	Code    int            `json:"code"`
	Message string         `json:"message"`
	Data    map[string]any `json:"data,omitempty"`
}

func (e *rpcError) Error() string { return e.Message }

// newError builds a protocol error of a given kind (unsupported, notFound, ...).
func newError(code int, kind, message string) *rpcError {
	return &rpcError{Code: code, Message: message, Data: map[string]any{"kind": kind}}
}

func errUnsupported(what string) *rpcError {
	return newError(codeUnsupported, "unsupported", "unsupported: "+what)
}

func errNotFound(message string) *rpcError { return newError(codeNotFound, "notFound", message) }
func errInvalid(message string) *rpcError  { return newError(codeInvalid, "invalid", message) }
func errTooLarge(message string) *rpcError { return newError(codeTooLarge, "tooLarge", message) }
func errNotConnected() *rpcError {
	return newError(codeNotConnected, "notConnected", "not connected to WhatsApp")
}

// asRPCError keeps protocol errors as they are and wraps anything else as "failed".
func asRPCError(err error) *rpcError {
	var re *rpcError
	if errors.As(err, &re) {
		return re
	}
	return newError(codeFailed, "failed", err.Error())
}

type handler func(ctx context.Context, method string, params json.RawMessage) (any, error)

// peer is one end of the pipe: it sends requests and notifications and serves incoming requests.
type peer struct {
	out     io.Writer
	writeMu sync.Mutex

	mu      sync.Mutex
	nextID  int64
	pending map[string]chan rpcMessage
	closed  bool
}

func newPeer(out io.Writer) *peer {
	return &peer{out: out, pending: map[string]chan rpcMessage{}}
}

func (p *peer) write(msg rpcMessage) error {
	msg.JSONRPC = "2.0"
	data, err := json.Marshal(msg)
	if err != nil {
		return err
	}
	data = append(data, '\n')
	p.writeMu.Lock()
	defer p.writeMu.Unlock()
	_, err = p.out.Write(data)
	return err
}

// notify sends a notification (no answer expected).
func (p *peer) notify(method string, params any) {
	raw, _ := json.Marshal(params)
	_ = p.write(rpcMessage{Method: method, Params: raw})
}

// call sends a request and waits for its answer.
func (p *peer) call(ctx context.Context, method string, params, result any) error {
	raw, err := json.Marshal(params)
	if err != nil {
		return err
	}
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return errors.New("relay is gone")
	}
	p.nextID++
	id := strconv.FormatInt(p.nextID, 10)
	ch := make(chan rpcMessage, 1)
	p.pending[id] = ch
	p.mu.Unlock()
	defer func() {
		p.mu.Lock()
		delete(p.pending, id)
		p.mu.Unlock()
	}()

	if err := p.write(rpcMessage{ID: json.RawMessage(id), Method: method, Params: raw}); err != nil {
		return err
	}
	select {
	case <-ctx.Done():
		return ctx.Err()
	case msg, ok := <-ch:
		if !ok {
			return errors.New("relay is gone")
		}
		if msg.Error != nil {
			return msg.Error
		}
		if result != nil && len(msg.Result) > 0 {
			return json.Unmarshal(msg.Result, result)
		}
		return nil
	}
}

// serve reads messages until EOF. Requests run concurrently through h; answers to our own
// requests are routed to their callers.
func (p *peer) serve(ctx context.Context, in io.Reader, h handler) error {
	scanner := bufio.NewScanner(in)
	scanner.Buffer(make([]byte, 64*1024), 16<<20)
	var wg sync.WaitGroup
	defer func() {
		wg.Wait()
		p.mu.Lock()
		p.closed = true
		for id, ch := range p.pending {
			close(ch)
			delete(p.pending, id)
		}
		p.mu.Unlock()
	}()
	for scanner.Scan() {
		line := scanner.Bytes()
		if len(line) == 0 {
			continue
		}
		var msg rpcMessage
		if err := json.Unmarshal(line, &msg); err != nil {
			logf("warn", "ignored a line that is not JSON-RPC: %v", err)
			continue
		}
		switch {
		case msg.Method != "" && len(msg.ID) > 0:
			wg.Add(1)
			go func(msg rpcMessage) {
				defer wg.Done()
				result, err := h(ctx, msg.Method, msg.Params)
				reply := rpcMessage{ID: msg.ID}
				if err != nil {
					reply.Error = asRPCError(err)
				} else {
					if result == nil {
						result = struct{}{}
					}
					reply.Result, _ = json.Marshal(result)
				}
				_ = p.write(reply)
			}(msg)
		case msg.Method != "":
			// Notifications from the relay (initialized) need no answer.
			_, _ = h(ctx, msg.Method, msg.Params)
		default:
			id := string(msg.ID)
			p.mu.Lock()
			ch := p.pending[id]
			p.mu.Unlock()
			if ch != nil {
				ch <- msg
			}
		}
	}
	if err := scanner.Err(); err != nil {
		return fmt.Errorf("read stdin: %w", err)
	}
	return nil
}
