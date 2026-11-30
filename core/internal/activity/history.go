package activity

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"time"
)

const maxHistoryBytes = 2 * 1024 * 1024

// LoadHistory restores daily aggregates while keeping live counters session-scoped.
func (m *Meter) LoadHistory(path string) error {
	file, err := os.Open(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, maxHistoryBytes+1))
	if err != nil {
		return err
	}
	if len(data) > maxHistoryBytes {
		return errors.New("activity history is too large")
	}
	var rows []Row
	if err := json.Unmarshal(data, &rows); err != nil {
		return err
	}
	now := time.Now()
	today := now.Format(time.DateOnly)
	oldest := now.AddDate(0, 0, -6).Format(time.DateOnly)
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, row := range rows {
		if _, err := time.Parse(time.DateOnly, row.Day); err != nil || row.Day < oldest || row.Day > today {
			continue
		}
		switch row.Feature {
		case Files, Sync, Mount, Screen:
		default:
			continue
		}
		if row.Peer != "" {
			if _, err := hex.DecodeString(row.Peer); len(row.Peer) != 64 || err != nil {
				continue
			}
		}
		if len(m.rows) >= 4124 {
			break
		}
		m.rows[key{row.Day, row.Feature, row.Peer}] = row.Volume
	}
	return nil
}

// Persist periodically checkpoints aggregates. The returned function stops the
// worker and flushes once more after callers have stopped serving connections.
func (m *Meter) Persist(ctx context.Context, path string, onError func(error)) func() {
	stop := make(chan struct{})
	done := make(chan struct{})
	var saved Volume
	var lastDay string
	flush := func() {
		snapshot := m.Snapshot()
		day := time.Now().Format(time.DateOnly)
		if snapshot.Total == saved && day == lastDay {
			return
		}
		if err := saveHistory(path, snapshot.Days); err != nil {
			onError(err)
			return
		}
		saved, lastDay = snapshot.Total, day
	}
	go func() {
		defer close(done)
		ticker := time.NewTicker(30 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ticker.C:
				flush()
			case <-stop:
				return
			case <-ctx.Done():
				return
			}
		}
	}()
	return func() {
		close(stop)
		<-done
		flush()
	}
}

func saveHistory(path string, rows []Row) error {
	file, err := os.CreateTemp(filepath.Dir(path), ".activity-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	writeErr := json.NewEncoder(file).Encode(rows)
	closeErr := file.Close()
	if err := errors.Join(writeErr, closeErr); err != nil {
		return err
	}
	return os.Rename(file.Name(), path)
}
