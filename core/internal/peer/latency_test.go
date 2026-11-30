package peer

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"net/netip"
	"testing"
	"time"
)

func TestMeasureLatencyRequiresRegisteredBridgeAndMutualTrust(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	serverPublic, serverKey, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	clientPublic, clientKey, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	clientPin := Fingerprint(sha256.Sum256(clientPublic))
	listener, err := ListenLoopback(ctx, serverKey, func(pin string) (bool, error) {
		return pin == clientPin.String(), nil
	}, nil, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	go func() { _ = listener.Serve(ctx) }()
	endpoint := netip.MustParseAddrPort(listener.Addr().String())
	registered := func(address string) bool { return address == endpoint.String() }
	serverPin := Fingerprint(sha256.Sum256(serverPublic))
	if elapsed, err := MeasureLatency(ctx, "p2p", endpoint, serverPin, clientKey, nil, registered); err != nil || elapsed.Elapsed <= 0 || elapsed.Handshake {
		t.Fatalf("registered, trusted bridge RTT = %+v, %v", elapsed, err)
	}
	if _, err := MeasureLatency(ctx, "p2p", endpoint, serverPin, clientKey, nil, nil); !errors.Is(err, ErrPeerScope) {
		t.Fatalf("unregistered endpoint = %v", err)
	}
	if _, err := MeasureLatency(ctx, "p2p", endpoint, clientPin, clientKey, nil, registered); err == nil {
		t.Fatal("accepted the wrong peer pin")
	}
	if _, err := MeasureLatency(ctx, "p2p", endpoint, serverPin, serverKey, nil, registered); !errors.Is(err, ErrPairingRejected) {
		t.Fatalf("expected a pairing rejection, got %v", err)
	}
}

func TestMeasureLatencyNegotiatesWithLegacyPeer(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	serverPublic, serverKey, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	clientPublic, clientKey, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	clientPin := Fingerprint(sha256.Sum256(clientPublic))
	trusted := func(pin string) (bool, error) { return pin == clientPin.String(), nil }
	listener, err := ListenLoopback(ctx, serverKey, trusted, nil, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	identity, err := identityTLS(serverKey)
	if err != nil {
		t.Fatal(err)
	}
	listener.config = trustedTLS(identity, trustedProtocol, trusted)
	go func() { _ = listener.Serve(ctx) }()
	endpoint := netip.MustParseAddrPort(listener.Addr().String())
	registered := func(address string) bool { return address == endpoint.String() }
	serverPin := Fingerprint(sha256.Sum256(serverPublic))
	sample, err := MeasureLatency(ctx, "p2p", endpoint, serverPin, clientKey, nil, registered)
	if err != nil || sample.Elapsed <= 0 || !sample.Handshake {
		t.Fatalf("expected authenticated connection time, got %+v, %v", sample, err)
	}
	if _, err := MeasureLatency(ctx, "p2p", endpoint, clientPin, clientKey, nil, registered); err == nil {
		t.Fatal("legacy negotiation accepted the wrong peer pin")
	}
}
