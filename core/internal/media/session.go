package media

import (
	"context"
	"sync"
	"sync/atomic"
	"time"
)

const (
	defaultBitrate = 6_000_000
	minBitrate     = 1_500_000
	maxBitrate     = 14_000_000
	slowThreshold  = 65 * time.Millisecond
)

type Sender func(ctx context.Context, payload []byte, seq uint64) error

// Session coordinates one native Engine with a bounded frame queue,
// delta-frame dropping under backpressure, and adaptive bitrate control.
type Session struct {
	engine  Engine
	send    Sender
	maxSize int
	bitrate atomic.Int64
	cancel  context.CancelFunc
	done    chan struct{}
	once    sync.Once
}

func StartSession(ctx context.Context, engine Engine, cfg Config, maxFrameBytes int, send Sender) (*Session, error) {
	if cfg.Bitrate <= 0 {
		cfg.Bitrate = defaultBitrate
	}
	if cfg.FPS <= 0 {
		if cfg.ContentMode == ModeText {
			cfg.FPS = 30
		} else {
			cfg.FPS = 60
		}
	}
	sessionCtx, cancel := context.WithCancel(ctx)
	frames, err := engine.Start(sessionCtx, cfg)
	if err != nil {
		cancel()
		return nil, err
	}
	s := &Session{
		engine:  engine,
		send:    send,
		maxSize: maxFrameBytes,
		cancel:  cancel,
		done:    make(chan struct{}),
	}
	s.bitrate.Store(int64(cfg.Bitrate))
	go s.run(sessionCtx, frames)
	return s, nil
}

func (s *Session) Stop() {
	s.once.Do(func() {
		s.cancel()
		_ = s.engine.Stop()
	})
	<-s.done
}

func (s *Session) run(ctx context.Context, frames <-chan Frame) {
	defer close(s.done)
	// Bounded 2-slot buffer prevents TCP head-of-line queue bloat.
	queue := make(chan Frame, 2)
	var needKeyframe atomic.Bool

	go func() {
		defer close(queue)
		for frame := range frames {
			if needKeyframe.Load() && !frame.Keyframe {
				continue
			}
			if frame.Keyframe {
				needKeyframe.Store(false)
			}
			select {
			case queue <- frame:
			default:
				// Queue full: drop oldest frame if it is a delta, otherwise drop incoming delta.
				if frame.Keyframe {
					select {
					case <-queue:
					default:
					}
					select {
					case queue <- frame:
					default:
					}
				} else {
					needKeyframe.Store(true)
					_ = s.engine.RequestKeyframe()
				}
			}
		}
	}()

	var seq uint64
	var slowStreak int
	var fastStreak int

	for frame := range queue {
		if ctx.Err() != nil {
			return
		}
		payload, err := EncodeLVH1(frame, s.maxSize)
		if err != nil {
			if frame.Keyframe {
				current := int(s.bitrate.Load())
				next := max(minBitrate, current*3/4)
				if next != current {
					s.bitrate.Store(int64(next))
					_ = s.engine.SetBitrate(next)
				}
			}
			needKeyframe.Store(true)
			_ = s.engine.RequestKeyframe()
			continue
		}
		seq++
		started := time.Now()
		if err := s.send(ctx, payload, seq); err != nil {
			return
		}
		elapsed := time.Since(started)
		if elapsed > slowThreshold {
			fastStreak = 0
			slowStreak++
			if slowStreak >= 3 {
				slowStreak = 0
				current := int(s.bitrate.Load())
				next := max(minBitrate, current*3/4)
				if next != current {
					s.bitrate.Store(int64(next))
					_ = s.engine.SetBitrate(next)
				}
			}
		} else if elapsed < slowThreshold/2 {
			slowStreak = 0
			fastStreak++
			if fastStreak >= 45 {
				fastStreak = 0
				current := int(s.bitrate.Load())
				next := min(maxBitrate, current+1_000_000)
				if next != current {
					s.bitrate.Store(int64(next))
					_ = s.engine.SetBitrate(next)
				}
			}
		} else {
			slowStreak = 0
			fastStreak = 0
		}
	}
}
