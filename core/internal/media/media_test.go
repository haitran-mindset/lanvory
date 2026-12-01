package media

import (
	"bytes"
	"context"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type fakeEngine struct {
	frames       chan Frame
	bitrates     []int
	keyframeReqs atomic.Int32
	mu           sync.Mutex
	stopped      bool
}

func (f *fakeEngine) Start(_ context.Context, _ Config) (<-chan Frame, error) {
	return f.frames, nil
}

func (f *fakeEngine) SetBitrate(bps int) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.bitrates = append(f.bitrates, bps)
	return nil
}

func (f *fakeEngine) RequestKeyframe() error {
	f.keyframeReqs.Add(1)
	return nil
}

func (f *fakeEngine) Stop() error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if !f.stopped {
		f.stopped = true
		close(f.frames)
	}
	return nil
}

func TestEncodeLVH1(t *testing.T) {
	packet, err := EncodeLVH1(Frame{
		Keyframe:    true,
		Width:       1920,
		Height:      1080,
		Description: []byte{0x01, 0x42},
		Data:        []byte{0x00, 0x00, 0x00, 0x01, 0x65},
	}, 640*1024)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.HasPrefix(packet, []byte("LVH1\x01")) {
		t.Fatalf("unexpected header: %x", packet[:11])
	}
	if _, err := EncodeLVH1(Frame{Width: 0, Height: 1080, Data: []byte{1}}, 640*1024); err == nil {
		t.Fatal("expected error for zero width")
	}
	if _, err := EncodeLVH1(Frame{Width: 1920, Height: 1080, Data: make([]byte, 100)}, 50); err == nil {
		t.Fatal("expected error when frame exceeds maxBytes")
	}
}

func TestSessionAdaptiveBitrateAndDropRecovery(t *testing.T) {
	engine := &fakeEngine{frames: make(chan Frame, 16)}
	var sent [][]byte
	var mu sync.Mutex

	session, err := StartSession(
		context.Background(),
		engine,
		Config{SourceID: "screen:0", Bitrate: 8_000_000, ContentMode: ModeMotion},
		640*1024,
		func(_ context.Context, payload []byte, _ uint64) error {
			time.Sleep(slowThreshold + 15*time.Millisecond)
			mu.Lock()
			sent = append(sent, payload)
			mu.Unlock()
			return nil
		},
	)
	if err != nil {
		t.Fatal(err)
	}

	engine.frames <- Frame{Keyframe: true, Width: 1280, Height: 720, Description: []byte{1}, Data: []byte{2}}
	for i := 0; i < 6; i++ {
		engine.frames <- Frame{Keyframe: false, Width: 1280, Height: 720, Data: []byte{byte(i + 3)}}
	}
	// Give the sender goroutine time to process at least 3 slow frames.
	time.Sleep(350 * time.Millisecond)
	session.Stop()

	engine.mu.Lock()
	bitrates := append([]int(nil), engine.bitrates...)
	engine.mu.Unlock()
	if len(bitrates) == 0 || bitrates[0] >= 8_000_000 {
		t.Fatalf("expected adaptive bitrate step-down, got %v", bitrates)
	}
	if engine.keyframeReqs.Load() == 0 {
		t.Fatal("expected keyframe request when bounded queue dropped delta frames")
	}
	mu.Lock()
	count := len(sent)
	mu.Unlock()
	if count == 0 {
		t.Fatal("expected at least one sent LVH1 frame")
	}
}
