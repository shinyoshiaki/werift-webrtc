// Package echo is the shared part of the pion/dtls echo servers.
package echo

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"time"
)

// Check exits on an error.
func Check(err error) {
	if err != nil {
		emit(map[string]any{"event": "error", "error": err.Error()})
		os.Exit(1)
	}
}

func emit(v map[string]any) {
	b, _ := json.Marshal(v)
	fmt.Println(string(b))
}

// ListenAddr is an ephemeral port on 127.0.0.1.
func ListenAddr() *net.UDPAddr {
	return &net.UDPAddr{IP: net.ParseIP("127.0.0.1"), Port: 0}
}

// Serve prints the port, accepts one association, echoes one message and exits.
func Serve(listener net.Listener) {
	emit(map[string]any{"port": listener.Addr().(*net.UDPAddr).Port})
	accepted := make(chan net.Conn, 1)
	go func() {
		conn, err := listener.Accept()
		Check(err)
		accepted <- conn
	}()
	var conn net.Conn
	select {
	case conn = <-accepted:
	case <-time.After(30 * time.Second):
		Check(fmt.Errorf("no association within 30s"))
	}
	type handshaker interface {
		HandshakeContext(ctx context.Context) error
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if h, ok := conn.(handshaker); ok {
		Check(h.HandshakeContext(ctx))
	}
	emit(map[string]any{"event": "connected"})
	Check(conn.SetReadDeadline(time.Now().Add(20 * time.Second)))
	buf := make([]byte, 2048)
	n, err := conn.Read(buf)
	Check(err)
	_, err = conn.Write(append([]byte("pion:"), buf[:n]...))
	Check(err)
	emit(map[string]any{"event": "echoed", "message": string(buf[:n])})
	time.Sleep(500 * time.Millisecond)
	_ = conn.Close()
	_ = listener.Close()
}
