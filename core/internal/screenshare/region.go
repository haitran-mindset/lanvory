package screenshare

import (
	"bytes"
	"encoding/binary"
	"image"
	"image/jpeg"
	"image/png"
)

const regionHeaderSize = 20

// A region is a JPEG rectangle relative to the last full frame, never another
// region. That makes every update independently decodable after its base.
type Region struct {
	Base uint64 `json:"base"`
	X    int    `json:"x"`
	Y    int    `json:"y"`
	W    int    `json:"w"`
	H    int    `json:"h"`
}

func decodeRegion(payload, base []byte, baseSequence uint64) (Region, []byte, bool) {
	if len(payload) <= regionHeaderSize || string(payload[:4]) != "LVR1" ||
		len(base)+len(payload) > MaxUHDFrame {
		return Region{}, nil, false
	}
	r := Region{
		Base: binary.BigEndian.Uint64(payload[4:12]),
		X:    int(binary.BigEndian.Uint16(payload[12:14])),
		Y:    int(binary.BigEndian.Uint16(payload[14:16])),
		W:    int(binary.BigEndian.Uint16(payload[16:18])),
		H:    int(binary.BigEndian.Uint16(payload[18:20])),
	}
	if r.Base == 0 || r.Base != baseSequence || r.W == 0 || r.H == 0 {
		return Region{}, nil, false
	}
	var config image.Config
	var err error
	if bytes.HasPrefix(base, []byte("\x89PNG\r\n\x1a\n")) {
		config, err = png.DecodeConfig(bytes.NewReader(base))
	} else {
		config, err = jpeg.DecodeConfig(bytes.NewReader(base))
	}
	if err != nil || r.X+r.W > config.Width || r.Y+r.H > config.Height {
		return Region{}, nil, false
	}
	frame := payload[regionHeaderSize:]
	if !validFrame(frame, UHDJPEGFormat) || bytes.HasPrefix(frame, []byte("\x89PNG")) {
		return Region{}, nil, false
	}
	patchConfig, err := jpeg.DecodeConfig(bytes.NewReader(frame))
	if err != nil || r.W != patchConfig.Width || r.H != patchConfig.Height {
		return Region{}, nil, false
	}
	return r, frame, true
}
