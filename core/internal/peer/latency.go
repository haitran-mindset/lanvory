package peer

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/tls"
	"errors"
	"io"
	"net"
	"net/netip"
	"time"

	"lanvory.local/core/internal/networking"
)

const latencyProtocol = "lanvory-latency/1"

const tlsBadCertificate = tls.AlertError(42)

var ErrPairingRejected = errors.New("peer rejected the local device certificate")

// Interpret a remote TLS alert only after the pinned peer completed its side of TLS.
func latencyReadError(err error) error {
	var op *net.OpError
	if errors.As(err, &op) && op.Op == "remote error" && op.Err.Error() == tlsBadCertificate.Error() {
		return ErrPairingRejected
	}
	return err
}

func echoLatency(conn net.Conn) error {
	var challenge [16]byte
	if _, err := io.ReadFull(conn, challenge[:]); err != nil {
		return err
	}
	_, err := conn.Write(challenge[:])
	return err
}

type LatencyMeasurement struct {
	Elapsed   time.Duration
	Handshake bool
}

// MeasureLatency prefers an authenticated echo and negotiates mutual
// verification with older peers that do not implement the echo protocol.
func MeasureLatency(ctx context.Context, adapter string, endpoint netip.AddrPort, pin Fingerprint, key ed25519.PrivateKey,
	inventory func() ([]networking.Interface, error), hasEndpoint func(string) bool) (LatencyMeasurement, error) {
	config, err := clientIdentity(pin, key, latencyProtocol)
	if err != nil {
		return LatencyMeasurement{}, err
	}
	config.NextProtos = []string{latencyProtocol, trustedProtocol}
	verifyEcho := config.VerifyConnection
	verifyLegacy := pinnedTLS(pin, trustedProtocol).VerifyConnection
	config.VerifyConnection = func(state tls.ConnectionState) error {
		if state.NegotiatedProtocol == trustedProtocol {
			return verifyLegacy(state)
		}
		return verifyEcho(state)
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	start := time.Now()
	var conn net.Conn
	if adapter == "p2p" {
		conn, err = dialLoopback(ctx, endpoint, config, hasEndpoint)
	} else {
		conn, err = dialScoped(ctx, adapter, endpoint, inventory, config)
	}
	if err != nil {
		return LatencyMeasurement{}, err
	}
	defer conn.Close()
	deadline, _ := ctx.Deadline()
	if err := conn.SetDeadline(deadline); err != nil {
		return LatencyMeasurement{}, err
	}
	if session := conn.(*tls.Conn); session.ConnectionState().NegotiatedProtocol == trustedProtocol {
		if err := finishMutualHandshake(session); err != nil {
			return LatencyMeasurement{}, latencyReadError(err)
		}
		return LatencyMeasurement{Elapsed: time.Since(start), Handshake: true}, nil
	}
	var challenge, reply [16]byte
	if _, err := rand.Read(challenge[:]); err != nil {
		return LatencyMeasurement{}, err
	}
	start = time.Now()
	if _, err := conn.Write(challenge[:]); err != nil {
		return LatencyMeasurement{}, latencyReadError(err)
	}
	if _, err := io.ReadFull(conn, reply[:]); err != nil {
		return LatencyMeasurement{}, latencyReadError(err)
	}
	elapsed := time.Since(start)
	if reply != challenge {
		return LatencyMeasurement{}, ErrPeerIdentity
	}
	return LatencyMeasurement{Elapsed: elapsed}, nil
}
