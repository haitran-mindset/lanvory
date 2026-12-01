//go:build darwin

package media

import (
	"bufio"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
)

const helperHeaderSize = 20

type darwinEngine struct {
	helperPath string

	mu    sync.Mutex
	cmd   *exec.Cmd
	stdin io.WriteCloser
}

func NewEngine(helperDir string) (Engine, error) {
	candidates := []string{}
	if helperDir != "" {
		candidates = append(candidates, filepath.Join(helperDir, "lanvory-screen-capture"))
	}
	if exe, err := os.Executable(); err == nil {
		candidates = append(candidates, filepath.Join(filepath.Dir(exe), "lanvory-screen-capture"))
	}
	for _, candidate := range candidates {
		if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
			return &darwinEngine{helperPath: candidate}, nil
		}
	}
	return nil, ErrUnsupportedPlatform
}

func (e *darwinEngine) Start(ctx context.Context, cfg Config) (<-chan Frame, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.cmd != nil {
		return nil, errors.New("media engine already running")
	}
	cmd := exec.CommandContext(ctx, e.helperPath)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		_ = stdin.Close()
		return nil, err
	}
	startPayload, err := json.Marshal(struct {
		Start Config `json:"start"`
	}{Start: cfg})
	if err != nil {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		return nil, err
	}
	if _, err := stdin.Write(append(startPayload, '\n')); err != nil {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		return nil, err
	}
	e.cmd = cmd
	e.stdin = stdin

	frames := make(chan Frame, 4)
	go func() {
		defer close(frames)
		defer func() {
			_ = cmd.Wait()
			e.mu.Lock()
			if e.cmd == cmd {
				e.cmd = nil
				e.stdin = nil
			}
			e.mu.Unlock()
		}()

		reader := bufio.NewReaderSize(stdout, 256*1024)
		var hdr [helperHeaderSize]byte
		for {
			if _, err := io.ReadFull(reader, hdr[:]); err != nil {
				return
			}
			if hdr[0] != 'L' {
				return
			}
			keyframe := hdr[1]&0x01 != 0
			width := binary.BigEndian.Uint16(hdr[2:4])
			height := binary.BigEndian.Uint16(hdr[4:6])
			ts := int64(binary.BigEndian.Uint64(hdr[6:14]))
			descLen := int(binary.BigEndian.Uint16(hdr[14:16]))
			dataLen := int(binary.BigEndian.Uint32(hdr[16:20]))
			if dataLen == 0 || descLen > 64*1024 || dataLen > 2*1024*1024 {
				return
			}
			var desc []byte
			if descLen > 0 {
				desc = make([]byte, descLen)
				if _, err := io.ReadFull(reader, desc); err != nil {
					return
				}
			}
			data := make([]byte, dataLen)
			if _, err := io.ReadFull(reader, data); err != nil {
				return
			}
			frame := Frame{
				Keyframe:    keyframe,
				Width:       width,
				Height:      height,
				TimestampUs: ts,
				Description: desc,
				Data:        data,
			}
			select {
			case frames <- frame:
			case <-ctx.Done():
				return
			}
		}
	}()
	return frames, nil
}

func (e *darwinEngine) sendControl(payload any) error {
	raw, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	e.mu.Lock()
	stdin := e.stdin
	e.mu.Unlock()
	if stdin == nil {
		return nil
	}
	_, err = stdin.Write(append(raw, '\n'))
	return err
}

func (e *darwinEngine) SetBitrate(bps int) error {
	return e.sendControl(struct {
		Bitrate int `json:"bitrate"`
	}{Bitrate: bps})
}

func (e *darwinEngine) RequestKeyframe() error {
	return e.sendControl(struct {
		Keyframe bool `json:"keyframe"`
	}{Keyframe: true})
}

func (e *darwinEngine) Stop() error {
	_ = e.sendControl(struct {
		Stop bool `json:"stop"`
	}{Stop: true})
	e.mu.Lock()
	stdin := e.stdin
	cmd := e.cmd
	e.stdin = nil
	e.mu.Unlock()
	if stdin != nil {
		_ = stdin.Close()
	}
	if cmd != nil && cmd.Process != nil {
		_ = cmd.Process.Kill()
	}
	return nil
}
