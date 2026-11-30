package screenshare

import (
	"bytes"
	"encoding/binary"
	"image"
	"image/jpeg"
	"strings"
	"testing"
	"time"
)

func TestRegionUsesFullFrameAsIndependentBase(t *testing.T) {
	makeJPEG := func(width, height int) []byte {
		t.Helper()
		var encoded bytes.Buffer
		if err := jpeg.Encode(&encoded, image.NewGray(image.Rect(0, 0, width, height)), nil); err != nil {
			t.Fatal(err)
		}
		return encoded.Bytes()
	}
	manager := New()
	id := strings.Repeat("7a", 16)
	if _, err := manager.Handle("test-peer", Request{Action: "offer", ID: id, Offer: JPEGFormat, UHD: true, CreatedAt: time.Now()}); err != nil {
		t.Fatal(err)
	}
	if err := manager.Decide(id, true, UHDJPEGFormat); err != nil {
		t.Fatal(err)
	}
	base := makeJPEG(64, 48)
	update := Request{Action: "frame", ID: id, Frame: base, Sequence: 1}
	if _, err := manager.Handle("test-peer", update); err != nil {
		t.Fatal(err)
	}
	var header [regionHeaderSize]byte
	copy(header[:], "LVR1")
	binary.BigEndian.PutUint64(header[4:12], 1)
	binary.BigEndian.PutUint16(header[12:14], 60)
	binary.BigEndian.PutUint16(header[16:18], 8)
	binary.BigEndian.PutUint16(header[18:20], 8)
	patch := makeJPEG(8, 8)
	update.Binary = true
	update.Sequence = 2
	update.Frame = append(header[:], patch...)
	if _, err := manager.Handle("test-peer", update); err == nil {
		t.Fatal("accepted an out-of-bounds patch")
	}
	binary.BigEndian.PutUint16(header[12:14], 15)
	update.Frame = append(header[:], patch...)
	if _, err := manager.Handle("test-peer", update); err != nil {
		t.Fatal(err)
	}
	update.Sequence = 3
	if _, err := manager.Handle("test-peer", update); err != nil {
		t.Fatal(err)
	}
	got := manager.View(id, 1, func(string) bool { return true })
	if got.Sequence != 3 || got.Region == nil || got.Region.Base != 1 ||
		!bytes.Equal(got.BaseFrame, base) || !bytes.Equal(got.Frame, patch) {
		t.Fatal("viewer that skipped a region could not reconstruct the next update")
	}
	binary.BigEndian.PutUint64(header[4:12], 3)
	update.Sequence = 4
	update.Frame = append(header[:], patch...)
	if _, err := manager.Handle("test-peer", update); err == nil {
		t.Fatal("accepted another region as the base")
	}
}
