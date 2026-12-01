// Package media defines Lanvory's cross-platform screen capture and H.264
// media engine contract. OS-specific backends emit H.264 frames in a uniform
// format that Go Core relays over scoped mTLS TCP.
package media

import (
	"context"
	"encoding/binary"
	"errors"
)

const (
	LVH1Magic      = "LVH1"
	LVH1HeaderSize = 11
)

var (
	ErrUnsupportedPlatform = errors.New("native media engine is not available on this platform")
	ErrInvalidFrame        = errors.New("invalid H.264 media frame")
)

type ContentMode string

const (
	ModeAuto   ContentMode = "auto"
	ModeText   ContentMode = "text"
	ModeMotion ContentMode = "motion"
)

type Config struct {
	SourceID    string      `json:"sourceId"`
	Width       int         `json:"width,omitempty"`
	Height      int         `json:"height,omitempty"`
	FPS         int         `json:"fps,omitempty"`
	Bitrate     int         `json:"bitrate,omitempty"`
	ContentMode ContentMode `json:"contentMode,omitempty"`
}

// Frame is one encoded H.264 access unit emitted by an OS media engine.
// Description holds ISO BMFF avcC extradata (SPS/PPS) on keyframes.
// Data holds AVCC length-prefixed NAL units.
type Frame struct {
	Keyframe    bool
	Width       uint16
	Height      uint16
	TimestampUs int64
	Description []byte
	Data        []byte
}

// Engine is the cross-platform interface implemented by macOS (ScreenCaptureKit
// + VideoToolbox), Windows (WGC + Media Foundation), and Linux (PipeWire + VA-API).
type Engine interface {
	Start(ctx context.Context, cfg Config) (<-chan Frame, error)
	SetBitrate(bps int) error
	RequestKeyframe() error
	Stop() error
}

// EncodeLVH1 packs an H.264 Frame into Lanvory's binary LVH1 wire format.
func EncodeLVH1(frame Frame, maxBytes int) ([]byte, error) {
	if frame.Width == 0 || frame.Height == 0 || frame.Width > 3840 || frame.Height > 2160 {
		return nil, ErrInvalidFrame
	}
	if len(frame.Data) == 0 || len(frame.Description) > 0xffff {
		return nil, ErrInvalidFrame
	}
	total := LVH1HeaderSize + len(frame.Description) + len(frame.Data)
	if maxBytes > 0 && total > maxBytes {
		return nil, ErrInvalidFrame
	}
	packet := make([]byte, total)
	copy(packet[0:4], LVH1Magic)
	if frame.Keyframe {
		packet[4] = 0x01
	}
	binary.BigEndian.PutUint16(packet[5:7], frame.Width)
	binary.BigEndian.PutUint16(packet[7:9], frame.Height)
	binary.BigEndian.PutUint16(packet[9:11], uint16(len(frame.Description)))
	copy(packet[LVH1HeaderSize:], frame.Description)
	copy(packet[LVH1HeaderSize+len(frame.Description):], frame.Data)
	return packet, nil
}
