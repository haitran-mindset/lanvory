package peer

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"encoding/json"
	"image"
	"image/jpeg"
	"net"
	"net/netip"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"lanvory.local/core/internal/networking"
	"lanvory.local/core/internal/screenshare"
)

func TestScreenSignalingAuthenticatesAndChecksScope(t *testing.T) {
	serverPublic, serverKey, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	senderPublic, senderKey, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	config, err := identityTLS(serverKey)
	if err != nil {
		t.Fatal(err)
	}
	sender := Fingerprint(sha256.Sum256(senderPublic)).String()
	var trusted, approved atomic.Bool
	listener := &Listener{
		name: "en0", index: 1, source: netip.MustParseAddr("192.168.50.2"), config: config,
		trusted: func(pin string) (bool, error) { return trusted.Load() && pin == sender, nil },
		inventory: func() ([]networking.Interface, error) {
			return []networking.Interface{{
				Name: "en0", Index: 1, Up: true, Eligible: true, Approved: approved.Load(),
				Addresses: []string{"192.168.50.2/24"},
			}}, nil
		},
	}
	manager := screenshare.New()
	listener.EnableScreenSignaling(manager)
	clientConfig, err := clientIdentity(sha256.Sum256(serverPublic), senderKey, screenshare.Protocol)
	if err != nil {
		t.Fatal(err)
	}
	exchange := func(remote string, request screenshare.Request) (screenshare.Reply, error) {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		server, client := net.Pipe()
		defer client.Close()
		limit, _ := ctx.Deadline()
		_ = server.SetDeadline(limit)
		_ = client.SetDeadline(limit)
		go func() {
			defer server.Close()
			conn := tls.Server(server, listener.config)
			if conn.HandshakeContext(ctx) == nil {
				listener.receiveScreenSignal(ctx, conn, netip.MustParseAddr(remote))
			}
		}()
		conn := tls.Client(client, clientConfig)
		var reply screenshare.Reply
		if err := conn.HandshakeContext(ctx); err != nil {
			return reply, err
		}
		if err := json.NewEncoder(conn).Encode(request); err != nil {
			return reply, err
		}
		err := json.NewDecoder(conn).Decode(&reply)
		return reply, err
	}
	offer := screenshare.Request{Action: "offer", ID: strings.Repeat("01", 16), Offer: screenshare.JPEGFormat, CreatedAt: time.Now()}
	approved.Store(true)
	if _, err := exchange("192.168.50.3", offer); err == nil || len(manager.Pending()) != 0 {
		t.Fatal("an untrusted sender could invite")
	}
	trusted.Store(true)
	if _, err := exchange("192.168.60.3", offer); err == nil || len(manager.Pending()) != 0 {
		t.Fatal("an out-of-scope sender could invite")
	}
	if reply, err := exchange("192.168.50.3", offer); err != nil || reply.State != "pending" {
		t.Fatalf("trusted sender could not invite: %+v %v", reply, err)
	}
	if err := manager.Decide(offer.ID, true, screenshare.JPEGFormat); err != nil {
		t.Fatal(err)
	}
	status := screenshare.Request{Action: "status", ID: offer.ID}
	if reply, err := exchange("192.168.50.3", status); err != nil || reply.Answer != screenshare.JPEGFormat {
		t.Fatalf("could not retrieve approved answer: %+v %v", reply, err)
	}
	var data bytes.Buffer
	if err := jpeg.Encode(&data, image.NewRGBA(image.Rect(0, 0, 16, 16)), nil); err != nil {
		t.Fatal(err)
	}
	frame := screenshare.Request{Action: "frame", ID: offer.ID, Frame: data.Bytes(), Sequence: 1}
	if _, err := exchange("192.168.50.3", frame); err != nil {
		t.Fatal(err)
	}
	if got := manager.View(offer.ID, 0, func(string) bool { return true }); !bytes.Equal(got.Frame, frame.Frame) {
		t.Fatal("received frame was not made available to the viewer")
	}
	approved.Store(false)
	if _, err := exchange("192.168.50.3", status); err == nil {
		t.Fatal("adapter revocation did not stop signaling")
	}
}

func TestScreenSignalingOverRegisteredP2PBridge(t *testing.T) {
	serverPublic, serverKey, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	senderPublic, senderKey, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	serverPin := Fingerprint(sha256.Sum256(serverPublic))
	senderPin := Fingerprint(sha256.Sum256(senderPublic))
	var trusted, registered atomic.Bool
	trusted.Store(true)
	registered.Store(true)
	ctx, cancel := context.WithCancel(context.Background())
	listener, err := ListenLoopback(ctx, serverKey, func(pin string) (bool, error) {
		return trusted.Load() && pin == senderPin.String(), nil
	}, nil, nil, nil)
	if err != nil {
		cancel()
		t.Fatal(err)
	}
	manager := screenshare.New()
	listener.EnableScreenSignaling(manager)
	done := make(chan error, 1)
	go func() { done <- listener.Serve(ctx) }()
	t.Cleanup(func() {
		cancel()
		if err := <-done; err != nil {
			t.Error(err)
		}
	})
	endpoint := listener.Addr().(*net.TCPAddr).AddrPort()
	knownEndpoint := func(addr string) bool { return registered.Load() && addr == endpoint.String() }
	exchange := func(request screenshare.Request) (screenshare.Reply, error) {
		return SendScreenSignalLoopback(ctx, endpoint, serverPin, senderKey, request, knownEndpoint)
	}
	offer := screenshare.Request{Action: "offer", ID: strings.Repeat("02", 16), Offer: screenshare.JPEGFormat, CreatedAt: time.Now()}

	registered.Store(false)
	if _, err := exchange(offer); err != ErrPeerScope {
		t.Fatalf("unregistered bridge: got %v, want %v", err, ErrPeerScope)
	}
	registered.Store(true)
	if _, err := SendScreenSignalLoopback(ctx, endpoint, senderPin, senderKey, offer, knownEndpoint); err == nil {
		t.Fatal("bridge with a mismatched server identity accepted signaling")
	}
	slowBridge := func(addr string) bool {
		time.Sleep(2100 * time.Millisecond)
		return knownEndpoint(addr)
	}
	if reply, err := SendScreenSignalLoopback(ctx, endpoint, serverPin, senderKey, offer, slowBridge); err != nil || reply.State != "pending" {
		t.Fatalf("offer: %+v %v", reply, err)
	}

	var data bytes.Buffer
	if err := jpeg.Encode(&data, image.NewRGBA(image.Rect(0, 0, 16, 16)), nil); err != nil {
		t.Fatal(err)
	}
	frame := screenshare.Request{Action: "frame", ID: offer.ID, Frame: data.Bytes(), Sequence: 1}
	if _, err := exchange(frame); err == nil {
		t.Fatal("received a frame before the viewer accepted")
	}
	if err := manager.Decide(offer.ID, true, screenshare.JPEGFormat); err != nil {
		t.Fatal(err)
	}
	if reply, err := exchange(frame); err != nil || reply.State != "accepted" {
		t.Fatalf("frame: %+v %v", reply, err)
	}
	if reply := manager.View(offer.ID, 0, func(pin string) bool { return pin == senderPin.String() }); !bytes.Equal(reply.Frame, frame.Frame) {
		t.Fatal("viewer did not receive the frame")
	}
	status := screenshare.Request{Action: "status", ID: offer.ID}
	if reply, err := exchange(status); err != nil || !reply.Stream || !reply.Binary {
		t.Fatalf("stream capability: %+v %v", reply, err)
	}
	var stream ScreenFrameStream
	t.Cleanup(func() { stream.Stop(offer.ID) })
	frame.Stream = true
	frame.Sequence++
	sendFrame := func() error {
		_, err := stream.Send(ctx, "p2p", endpoint, serverPin, senderKey, frame, nil, knownEndpoint)
		return err
	}
	if err := sendFrame(); err != nil {
		t.Fatal(err)
	}
	stream.mu.Lock()
	firstConnection := stream.conn
	stream.mu.Unlock()
	frame.Sequence++
	if err := sendFrame(); err != nil {
		t.Fatal(err)
	}
	stream.mu.Lock()
	reused := stream.conn == firstConnection
	stream.mu.Unlock()
	if !reused {
		t.Fatal("the next frame opened a new peer connection")
	}
	if got := manager.View(offer.ID, frame.Sequence-1, func(string) bool { return true }); got.Sequence != frame.Sequence {
		t.Fatalf("viewer did not receive the latest frame: %+v", got)
	}
	frame.Binary = true
	frame.Sequence++
	if err := sendFrame(); err != nil {
		t.Fatal(err)
	}
	stream.mu.Lock()
	binaryConnection := stream.conn
	stream.mu.Unlock()
	frame.Sequence++
	if err := sendFrame(); err != nil {
		t.Fatal(err)
	}
	stream.mu.Lock()
	reused = stream.conn != firstConnection && stream.conn == binaryConnection
	stream.mu.Unlock()
	if !reused {
		t.Fatal("binary frames did not share a dedicated connection")
	}
	if got := manager.View(offer.ID, frame.Sequence-1, func(string) bool { return true }); got.Sequence != frame.Sequence || !bytes.Equal(got.Frame, frame.Frame) {
		t.Fatal("viewer did not receive the latest binary frame")
	}
	trusted.Store(false)
	frame.Sequence++
	if err := sendFrame(); err == nil {
		t.Fatal("revoked peer could send a frame using an existing connection")
	}
	if _, err := exchange(status); err == nil {
		t.Fatal("revoked peer could query session status")
	}
	trusted.Store(true)
	if reply, err := exchange(screenshare.Request{Action: "stop", ID: offer.ID}); err != nil || reply.State != "stopped" {
		t.Fatalf("stop: %+v %v", reply, err)
	}
}

func TestScreenInputStream(t *testing.T) {
	serverPublic, serverKey, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	viewerPublic, viewerKey, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	config, err := identityTLS(serverKey)
	if err != nil {
		t.Fatal(err)
	}
	serverPin := Fingerprint(sha256.Sum256(serverPublic))
	viewerPin := Fingerprint(sha256.Sum256(viewerPublic)).String()
	var allowed atomic.Bool
	var received []screenshare.InputEvent
	var recvMu sync.Mutex
	listener := &Listener{
		name: "lo0", index: 0, source: netip.MustParseAddr("127.0.0.1"), config: config,
		trusted:   func(pin string) (bool, error) { return pin == viewerPin, nil },
		inventory: func() ([]networking.Interface, error) { return nil, nil },
	}
	listener.EnableScreenSignaling(screenshare.New())
	listener.EnableScreenInput(func(peer, id string, ev screenshare.InputEvent) bool {
		if !allowed.Load() || peer != viewerPin || id != "session-1" {
			return false
		}
		recvMu.Lock()
		received = append(received, ev)
		recvMu.Unlock()
		return true
	})

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				tc := tls.Server(c, listener.config)
				if tc.HandshakeContext(context.Background()) == nil {
					listener.receiveScreenSignal(context.Background(), tc, netip.MustParseAddr("127.0.0.1"))
				}
			}(conn)
		}
	}()

	endpoint := netip.MustParseAddrPort(ln.Addr().String())
	hasEndpoint := func(ep string) bool { return ep == endpoint.String() }
	var stream ScreenFrameStream
	defer stream.close()

	// Disallowed returns error and forbidden
	_, err = stream.SendInput(context.Background(), "p2p", endpoint, serverPin, viewerKey, "session-1", screenshare.InputEvent{
		Type: "move", X: 0.25, Y: 0.75,
	}, nil, hasEndpoint)
	if err == nil {
		t.Fatal("expected error when remote control is disabled")
	}

	// Allowed returns accepted + ControlAllowed: true and delivers pipelined + discrete events
	allowed.Store(true)
	reply, err := stream.SendInput(context.Background(), "p2p", endpoint, serverPin, viewerKey, "session-1", screenshare.InputEvent{
		Type: "move", X: 0.4, Y: 0.6,
	}, nil, hasEndpoint)
	if err != nil || reply.State != "accepted" || !reply.ControlAllowed {
		t.Fatalf("unexpected move reply: %+v err=%v", reply, err)
	}
	reply, err = stream.SendInput(context.Background(), "p2p", endpoint, serverPin, viewerKey, "session-1", screenshare.InputEvent{
		Type: "move", X: 0.5, Y: 0.5,
	}, nil, hasEndpoint)
	if err != nil || reply.State != "accepted" || !reply.ControlAllowed {
		t.Fatalf("unexpected pipelined move reply: %+v err=%v", reply, err)
	}
	reply, err = stream.SendInput(context.Background(), "p2p", endpoint, serverPin, viewerKey, "session-1", screenshare.InputEvent{
		Type: "scroll", DX: 0, DY: -24,
	}, nil, hasEndpoint)
	if err != nil || reply.State != "accepted" || !reply.ControlAllowed {
		t.Fatalf("unexpected pipelined scroll reply: %+v err=%v", reply, err)
	}
	reply, err = stream.SendInput(context.Background(), "p2p", endpoint, serverPin, viewerKey, "session-1", screenshare.InputEvent{
		Type: "down", Button: "left", X: 0.5, Y: 0.5,
	}, nil, hasEndpoint)
	if err != nil || reply.State != "accepted" || !reply.ControlAllowed {
		t.Fatalf("unexpected down reply: %+v err=%v", reply, err)
	}
	recvMu.Lock()
	gotLen := len(received)
	got0, got1, got2, got3 := "", "", "", ""
	if gotLen == 4 {
		got0, got1, got2, got3 = received[0].Type, received[1].Type, received[2].Type, received[3].Type
	}
	recvMu.Unlock()
	if gotLen != 4 || got0 != "move" || got1 != "move" || got2 != "scroll" || got3 != "down" {
		t.Fatalf("unexpected received events len=%d (%s,%s,%s,%s)", gotLen, got0, got1, got2, got3)
	}
}
