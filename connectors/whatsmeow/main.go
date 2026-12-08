// Command whatsmeow-connector links a secondary WhatsApp number (through whatsmeow) to
// orca-relay. The relay starts it and talks to it with JSON-RPC 2.0 over stdio
// (docs/connector-protocol.md); it never listens on a port.
package main

import (
	"context"
	"fmt"
	"os"
	"os/signal"
	"syscall"
)

func main() {
	if len(os.Args) > 1 && (os.Args[1] == "--version" || os.Args[1] == "-v") {
		fmt.Println("whatsmeow-connector", version)
		return
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	c := &connector{relay: newPeer(os.Stdout)}
	err := c.relay.serve(ctx, os.Stdin, c.handle)
	// EOF on stdin: the relay is gone (or asked us to shut down).
	if c.platform != nil {
		c.platform.stop()
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "whatsmeow-connector:", err)
		os.Exit(1)
	}
}
