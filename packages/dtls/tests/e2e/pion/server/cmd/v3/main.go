// Command pion-dtls-echo-v3 is a pion/dtls v3 DTLS 1.2 echo server for the
// werift interop tests (tests/e2e/pion). It listens on 127.0.0.1, prints
// {"port":N}, accepts one association, prints {"event":"connected"},
// echoes the first message prefixed with "pion:" and exits.
package main

import (
	"crypto/tls"

	"github.com/pion/dtls/v3"
	"github.com/pion/dtls/v3/pkg/crypto/selfsign"

	"werift-pion-dtls-echo/internal/echo"
)

func main() {
	certificate, err := selfsign.GenerateSelfSigned()
	echo.Check(err)
	listener, err := dtls.Listen("udp", echo.ListenAddr(), &dtls.Config{
		Certificates:         []tls.Certificate{certificate},
		ExtendedMasterSecret: dtls.RequireExtendedMasterSecret,
	})
	echo.Check(err)
	echo.Serve(listener)
}
