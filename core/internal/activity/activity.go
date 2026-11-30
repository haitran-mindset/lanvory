// Package activity records local application-protocol traffic without retaining payloads.
package activity

import (
	"context"
	"net"
	"sync"
	"time"
)

type Feature string

const (
	Files  Feature = "files"
	Sync   Feature = "sync"
	Mount  Feature = "mount"
	Screen Feature = "screen"
)

type Volume struct {
	Incoming uint64 `json:"incoming"`
	Outgoing uint64 `json:"outgoing"`
}

type Row struct {
	Day     string  `json:"day"`
	Feature Feature `json:"feature"`
	Peer    string  `json:"peer"`
	Volume
}

type Snapshot struct {
	Epoch string `json:"epoch"`
	Total Volume `json:"total"`
	Days  []Row  `json:"days"`
}

type key struct {
	day     string
	feature Feature
	peer    string
}

type Meter struct {
	mu    sync.Mutex
	epoch string
	total Volume
	rows  map[key]Volume
}

func New() *Meter {
	return &Meter{epoch: time.Now().UTC().Format(time.RFC3339Nano), rows: make(map[key]Volume)}
}

func (m *Meter) Snapshot() Snapshot {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.prune(time.Now())
	s := Snapshot{Epoch: m.epoch, Total: m.total, Days: make([]Row, 0, len(m.rows))}
	for k, v := range m.rows {
		s.Days = append(s.Days, Row{Day: k.day, Feature: k.feature, Peer: k.peer, Volume: v})
	}
	return s
}

func (m *Meter) prune(now time.Time) {
	oldest := now.AddDate(0, 0, -6).Format(time.DateOnly)
	for k := range m.rows {
		if k.day < oldest {
			delete(m.rows, k)
		}
	}
}

func (m *Meter) add(feature Feature, peer string, n int, outgoing bool) {
	if n <= 0 {
		return
	}
	now := time.Now()
	k := key{day: now.Format(time.DateOnly), feature: feature, peer: peer}
	m.mu.Lock()
	defer m.mu.Unlock()
	v, exists := m.rows[k]
	if !exists && len(m.rows) >= 4096 {
		m.prune(now)
		// Keep aggregate totals even if many distinct peers have rotated through.
		k.peer = ""
		v = m.rows[k]
	}
	if outgoing {
		v.Outgoing += uint64(n)
		m.total.Outgoing += uint64(n)
	} else {
		v.Incoming += uint64(n)
		m.total.Incoming += uint64(n)
	}
	m.rows[k] = v
}

type contextKey struct{}

func WithMeter(ctx context.Context, meter *Meter) context.Context {
	if meter == nil {
		return ctx
	}
	return context.WithValue(ctx, contextKey{}, meter)
}

func FromContext(ctx context.Context) *Meter {
	meter, _ := ctx.Value(contextKey{}).(*Meter)
	return meter
}

func Track(ctx context.Context, conn net.Conn, feature Feature, peer string) net.Conn {
	if meter := FromContext(ctx); meter != nil {
		return &meteredConn{Conn: conn, meter: meter, feature: feature, peer: peer}
	}
	return conn
}

type meteredConn struct {
	net.Conn
	meter   *Meter
	feature Feature
	peer    string
}

func (c *meteredConn) Read(p []byte) (int, error) {
	n, err := c.Conn.Read(p)
	c.meter.add(c.feature, c.peer, n, false)
	return n, err
}

func (c *meteredConn) Write(p []byte) (int, error) {
	n, err := c.Conn.Write(p)
	c.meter.add(c.feature, c.peer, n, true)
	return n, err
}

// CloseWrite preserves the graceful FIN used by QUIC and TCP resource streams.
func (c *meteredConn) CloseWrite() error {
	if conn, ok := c.Conn.(interface{ CloseWrite() error }); ok {
		return conn.CloseWrite()
	}
	return c.Conn.Close()
}
