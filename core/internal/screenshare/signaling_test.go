package screenshare

import (
	"bytes"
	"context"
	"errors"
	"image"
	"image/jpeg"
	"image/png"
	"strings"
	"testing"
	"time"
)

func TestInvitationLifecycle(t *testing.T) {
	m := New()
	now := time.Date(2026, 11, 27, 0, 0, 0, 0, time.UTC)
	m.now = func() time.Time { return now }
	offer := Request{Action: "offer", ID: strings.Repeat("01", 16), Offer: "video offer", CreatedAt: now}
	status := Request{Action: "status", ID: offer.ID}
	if reply, err := m.Handle("sender", offer); err != nil || reply.State != "pending" {
		t.Fatalf("offer: %+v %v", reply, err)
	}
	if replay, err := m.Handle("sender", offer); err != nil || replay.State != "pending" || len(m.Pending()) != 1 {
		t.Fatalf("retry created a duplicate: %+v %v", replay, err)
	}
	for _, action := range []string{"offer", "status", "stop"} {
		spoof := status
		spoof.Action = action
		if _, err := m.Handle("different sender", spoof); !errors.Is(err, ErrUnavailable) {
			t.Fatalf("unexpected result for mismatched peer: %v", err)
		}
	}
	if err := m.Decide(offer.ID, true, "video answer"); err != nil {
		t.Fatal(err)
	}
	if len(m.Pending()) != 0 {
		t.Fatal("accepted invitation remained pending")
	}
	if reply, err := m.Handle("sender", status); err != nil || reply.State != "accepted" || reply.Answer != "video answer" {
		t.Fatalf("status: %+v %v", reply, err)
	}
	if err := m.Stop(offer.ID); err != nil {
		t.Fatal(err)
	}
	if reply, err := m.Handle("sender", status); err != nil || reply.State != "stopped" || reply.Answer != "" {
		t.Fatalf("stop: %+v %v", reply, err)
	}
	now = now.Add(time.Minute)
	if _, err := m.Handle("sender", offer); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("expired offer was replayed: %v", err)
	}
}

func TestInvitationExpiresAndValidatesInput(t *testing.T) {
	m := New()
	now := time.Now()
	m.now = func() time.Time { return now }
	offer := Request{Action: "offer", ID: strings.Repeat("02", 16), Offer: "sdp", CreatedAt: now}
	bad := offer
	bad.Offer = strings.Repeat("x", MaxDescription+1)
	if _, err := m.Handle("sender", bad); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("oversized offer was accepted: %v", err)
	}
	if _, err := m.Handle("sender", offer); err != nil {
		t.Fatal(err)
	}
	now = now.Add(inviteLifetime)
	if err := m.Decide(offer.ID, true, "answer"); !errors.Is(err, ErrUnavailable) || len(m.Pending()) != 0 {
		t.Fatalf("expired invitation was accepted: %v", err)
	}
}

func TestScreenFramesRequireConsentAndStopOnRevocation(t *testing.T) {
	m := New()
	now := time.Now()
	m.now = func() time.Time { return now }
	var data bytes.Buffer
	if err := jpeg.Encode(&data, image.NewRGBA(image.Rect(0, 0, 16, 16)), nil); err != nil {
		t.Fatal(err)
	}
	id := strings.Repeat("03", 16)
	offer := Request{Action: "offer", ID: id, Offer: JPEGFormat, CreatedAt: now}
	frame := Request{Action: "frame", ID: id, Frame: data.Bytes(), Sequence: 1}
	trusted := func(peer string) bool { return peer == "sender" }
	if _, err := m.Handle("sender", offer); err != nil {
		t.Fatal(err)
	}
	if _, err := m.Handle("sender", frame); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("frame accepted before local consent: %v", err)
	}
	if err := m.Decide(id, true, JPEGFormat); err != nil {
		t.Fatal(err)
	}
	bad := frame
	bad.Frame = []byte("not a picture")
	if _, err := m.Handle("sender", bad); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("invalid JPEG was accepted: %v", err)
	}
	if _, err := m.Handle("sender", frame); err != nil {
		t.Fatal(err)
	}
	if got := m.View(id, 0, trusted); got.Sequence != 1 || !bytes.Equal(got.Frame, frame.Frame) {
		t.Fatalf("view returned wrong frame: %+v", got)
	}
	if got := m.View(id, 1, trusted); len(got.Frame) != 0 {
		t.Fatal("previous frame delivered twice")
	}
	if _, err := m.Handle("sender", frame); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("out-of-order frame was accepted: %v", err)
	}
	if got := m.View(id, 0, func(string) bool { return false }); got.State != "stopped" || len(got.Frame) != 0 {
		t.Fatal("revoked sender still visible")
	}
	now = now.Add(4 * time.Second)
	if got := m.View(id, 0, trusted); len(got.Frame) != 0 {
		t.Fatal("stale frame was returned")
	}
	if err := m.Stop(id); err != nil {
		t.Fatal(err)
	}
	frame.Sequence++
	if _, err := m.Handle("sender", frame); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("frame accepted after stop: %v", err)
	}
	if got := m.View(id, 0, trusted); got.State != "stopped" || len(got.Frame) != 0 {
		t.Fatal("stopped session still visible")
	}
}

func TestStalledScreenSessionReleasesInviteSlot(t *testing.T) {
	m := New()
	now := time.Now()
	m.now = func() time.Time { return now }
	offer := Request{Action: "offer", ID: strings.Repeat("04", 16), Offer: JPEGFormat, CreatedAt: now}
	if _, err := m.Handle("sender", offer); err != nil {
		t.Fatal(err)
	}
	if err := m.Decide(offer.ID, true, JPEGFormat); err != nil {
		t.Fatal(err)
	}
	now = now.Add(frameTimeout)
	if reply, err := m.Handle("sender", offer); err != nil || reply.State != "stopped" {
		t.Fatalf("stalled session should stop without replaying the invitation: %+v %v", reply, err)
	}
	offer.ID, offer.CreatedAt = strings.Repeat("05", 16), now
	if reply, err := m.Handle("next sender", offer); err != nil || reply.State != "pending" {
		t.Fatalf("stalled session blocked a new invitation: %+v %v", reply, err)
	}
}

func TestScreenHDRequiresBothPeersAndKeepsLegacyLimits(t *testing.T) {
	m := New()
	now := time.Now()
	m.now = func() time.Time { return now }
	offer := Request{Action: "offer", ID: strings.Repeat("06", 16), Offer: JPEGFormat, CreatedAt: now}
	if _, err := m.Handle("sender", offer); err != nil {
		t.Fatal(err)
	}
	if err := m.Decide(offer.ID, true, HDJPEGFormat); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("legacy sender unexpectedly negotiated HD: %v", err)
	}
	if err := m.Decide(offer.ID, true, JPEGFormat); err != nil {
		t.Fatal(err)
	}
	var jpegData bytes.Buffer
	if err := jpeg.Encode(&jpegData, image.NewRGBA(image.Rect(0, 0, 1920, 1080)), nil); err != nil {
		t.Fatal(err)
	}
	// A valid JPEG comment segment makes the fixture exceed the legacy byte cap.
	frameBytes := append([]byte{0xff, 0xd8, 0xff, 0xfe, 0xc0, 0x02}, make([]byte, 0xc000)...)
	frameBytes = append(frameBytes, jpegData.Bytes()[2:]...)
	frame := Request{Action: "frame", ID: offer.ID, Frame: frameBytes, Sequence: 1}
	if _, err := m.Handle("sender", frame); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("legacy session accepted an HD frame: %v", err)
	}
	if err := m.Stop(offer.ID); err != nil {
		t.Fatal(err)
	}
	offer.ID, offer.HD = strings.Repeat("07", 16), true
	if _, err := m.Handle("sender", offer); err != nil {
		t.Fatal(err)
	}
	if pending := m.Pending(); len(pending) != 1 || !pending[0].HD {
		t.Fatalf("viewer did not receive HD capability: %+v", pending)
	}
	if err := m.Decide(offer.ID, true, HDJPEGFormat); err != nil {
		t.Fatal(err)
	}
	frame.ID = offer.ID
	if reply, err := m.Handle("sender", frame); err != nil || reply.Answer != HDJPEGFormat {
		t.Fatalf("HD session rejected a valid large frame: %+v %v", reply, err)
	}
	if got := m.View(offer.ID, 0, func(string) bool { return true }); !bytes.Equal(got.Frame, frameBytes) {
		t.Fatal("HD frame was not passed to the viewer")
	}
}

func TestUHDFramesRequireUHDNegotiation(t *testing.T) {
	m := New()
	offer := Request{Action: "offer", ID: strings.Repeat("08", 16), Offer: JPEGFormat, HD: true, CreatedAt: time.Now()}
	if _, err := m.Handle("sender", offer); err != nil {
		t.Fatal(err)
	}
	if err := m.Decide(offer.ID, true, UHDJPEGFormat); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("HD-only sender negotiated UHD: %v", err)
	}
	if err := m.Stop(offer.ID); err != nil {
		t.Fatal(err)
	}
	offer.ID, offer.UHD = strings.Repeat("09", 16), true
	if _, err := m.Handle("sender", offer); err != nil {
		t.Fatal(err)
	}
	if err := m.Decide(offer.ID, true, UHDJPEGFormat); err != nil {
		t.Fatal(err)
	}
	var data bytes.Buffer
	if err := jpeg.Encode(&data, image.NewGray(image.Rect(0, 0, 3840, 2160)), nil); err != nil {
		t.Fatal(err)
	}
	if validFrame(data.Bytes(), HDJPEGFormat) {
		t.Fatal("HD validated an image with UHD dimensions")
	}
	frame := Request{Action: "frame", ID: offer.ID, Frame: data.Bytes(), Sequence: 1}
	if reply, err := m.Handle("sender", frame); err != nil || reply.Answer != UHDJPEGFormat {
		t.Fatalf("UHD frame rejected: %+v %v", reply, err)
	}
	if got := m.View(offer.ID, 0, func(string) bool { return true }); !bytes.Equal(got.Frame, frame.Frame) {
		t.Fatal("UHD frame was not passed to the viewer")
	}
}

func TestWaitViewWakesForNextFrameAndStop(t *testing.T) {
	m := New()
	offer := Request{Action: "offer", ID: strings.Repeat("05", 16), Offer: JPEGFormat, CreatedAt: time.Now()}
	if _, err := m.Handle("sender", offer); err != nil {
		t.Fatal(err)
	}
	if err := m.Decide(offer.ID, true, JPEGFormat); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	check := func(after uint64, update func(), wantState string, wantSequence uint64) {
		t.Helper()
		started := make(chan struct{}, 1)
		done := make(chan View, 1)
		go func() {
			done <- m.WaitView(ctx, offer.ID, after, func(string) bool {
				select {
				case started <- struct{}{}:
				default:
				}
				return true
			})
		}()
		select {
		case <-started:
		case <-ctx.Done():
			t.Fatal("viewer did not begin waiting")
		}
		update()
		select {
		case got := <-done:
			if got.State != wantState || got.Sequence != wantSequence {
				t.Fatalf("got state %q and sequence %d", got.State, got.Sequence)
			}
		case <-ctx.Done():
			t.Fatal("viewer did not wake after the update")
		}
	}
	var data bytes.Buffer
	if err := jpeg.Encode(&data, image.NewGray(image.Rect(0, 0, 16, 16)), nil); err != nil {
		t.Fatal(err)
	}
	check(0, func() {
		if _, err := m.Handle("sender", Request{Action: "frame", ID: offer.ID, Frame: data.Bytes(), Sequence: 1}); err != nil {
			t.Fatal(err)
		}
	}, "accepted", 1)
	check(1, func() {
		if err := m.Stop(offer.ID); err != nil {
			t.Fatal(err)
		}
	}, "stopped", 0)
}

func TestStillScreenFrameKeepsLastImageWithoutNewSequence(t *testing.T) {
	m := New()
	now := time.Now()
	m.now = func() time.Time { return now }
	id := strings.Repeat("be", 16)
	offer := Request{Action: "offer", ID: id, Offer: JPEGFormat, CreatedAt: now}
	if _, err := m.Handle("sender", offer); err != nil {
		t.Fatal(err)
	}
	if err := m.Decide(id, true, JPEGFormat); err != nil {
		t.Fatal(err)
	}
	still := Request{Action: "status", ID: id, Still: true}
	if _, err := m.Handle("sender", still); err == nil {
		t.Fatal("still status was accepted before any image")
	}
	var data bytes.Buffer
	if err := jpeg.Encode(&data, image.NewGray(image.Rect(0, 0, 8, 8)), nil); err != nil {
		t.Fatal(err)
	}
	frame := Request{Action: "frame", ID: id, Frame: data.Bytes(), Sequence: 1}
	if _, err := m.Handle("sender", frame); err != nil {
		t.Fatal(err)
	}
	trusted := func(pin string) bool { return pin == "sender" }
	for range 4 {
		now = now.Add(5 * time.Second)
		if _, err := m.Handle("sender", still); err != nil {
			t.Fatal(err)
		}
	}
	if reply := m.View(id, 1, trusted); !reply.Still || len(reply.Frame) != 0 {
		t.Fatalf("still viewer got unexpected update: %+v", reply)
	}
	if reply := m.View(id, 0, trusted); !bytes.Equal(reply.Frame, frame.Frame) || reply.Sequence != 1 {
		t.Fatal("the last image was not available to a new viewer")
	}
	frame.Sequence++
	if _, err := m.Handle("sender", frame); err != nil {
		t.Fatal(err)
	}
	if reply := m.View(id, 1, trusted); reply.Still || reply.Sequence != 2 {
		t.Fatalf("new frame did not end the still state: %+v", reply)
	}
	now = now.Add(frameTimeout)
	if reply := m.View(id, 0, trusted); reply.State != "stopped" {
		t.Fatal("inactive session did not expire")
	}
}

func TestLosslessScreenFramesAreBoundedAndRequireUHD(t *testing.T) {
	var data bytes.Buffer
	img := image.NewRGBA(image.Rect(0, 0, 512, 384))
	if err := png.Encode(&data, img); err != nil {
		t.Fatal(err)
	}
	frame := data.Bytes()
	if !validFrame(frame, UHDJPEGFormat) || validFrame(frame, HDJPEGFormat) || validFrame(frame, JPEGFormat) {
		t.Fatal("lossless image was not restricted to UHD sessions")
	}
	if validFrame(frame[:len(frame)-1], UHDJPEGFormat) {
		t.Fatal("accepted a truncated PNG")
	}
	data.Reset()
	if err := png.Encode(&data, image.NewGray(image.Rect(0, 0, 3841, 2))); err != nil {
		t.Fatal(err)
	}
	if validFrame(data.Bytes(), UHDJPEGFormat) {
		t.Fatal("accepted a PNG outside the UHD dimension limit")
	}
}

func TestH264ScreenFramesAndActiveState(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	m := New()
	m.now = func() time.Time { return now }
	trusted := func(peer string) bool { return peer == "sender" }
	id := "0123456789abcdef0123456789abcdef"
	if m.Active() {
		t.Fatal("expected inactive manager before session")
	}
	if _, err := m.Handle("sender", Request{Action: "offer", ID: id, Offer: JPEGFormat, HD: true, UHD: true, CreatedAt: now}); err != nil {
		t.Fatal(err)
	}
	if err := m.Decide(id, true, UHDJPEGFormat); err != nil {
		t.Fatal(err)
	}
	if !m.Active() {
		t.Fatal("expected active manager after acceptance")
	}
	keyFrame := append([]byte("LVH1\x01\x07\x80\x04\x38\x00\x02\xaa\xbb"), []byte{0x01, 0x02, 0x03}...)
	if _, err := m.Handle("sender", Request{Action: "frame", ID: id, Sequence: 1, Frame: keyFrame, Stream: true, Binary: true}); err != nil {
		t.Fatal(err)
	}
	deltaFrame := append([]byte("LVH1\x00\x07\x80\x04\x38\x00\x00"), []byte{0x04, 0x05}...)
	if _, err := m.Handle("sender", Request{Action: "frame", ID: id, Sequence: 2, Frame: deltaFrame, Stream: true, Binary: true}); err != nil {
		t.Fatal(err)
	}
	deltaFrame2 := append([]byte("LVH1\x00\x07\x80\x04\x38\x00\x00"), []byte{0x06, 0x07}...)
	if _, err := m.Handle("sender", Request{Action: "frame", ID: id, Sequence: 3, Frame: deltaFrame2, Stream: true, Binary: true}); err != nil {
		t.Fatal(err)
	}
	view1 := m.View(id, 0, trusted)
	if !bytes.Equal(view1.Frame, keyFrame) || view1.Sequence != 1 {
		t.Fatalf("expected keyframe seq 1 first, got seq=%d", view1.Sequence)
	}
	view2 := m.View(id, 1, trusted)
	if !bytes.Equal(view2.Frame, deltaFrame) || view2.Sequence != 2 || !bytes.Equal(view2.BaseFrame, keyFrame) {
		t.Fatalf("expected delta frame seq 2 with keyframe BaseFrame, got %+v", view2)
	}
	view3 := m.View(id, 2, trusted)
	if !bytes.Equal(view3.Frame, deltaFrame2) || view3.Sequence != 3 {
		t.Fatalf("expected delta frame seq 3, got seq=%d", view3.Sequence)
	}
	if _, ok := validH264Frame([]byte("LVH1\x01\x00\x00\x04\x38\x00\x00\x01")); ok {
		t.Fatal("accepted zero-width H264 frame")
	}
	now = now.Add(frameTimeout + time.Second)
	if m.Active() {
		t.Fatal("expected inactive manager after frame timeout")
	}
}
