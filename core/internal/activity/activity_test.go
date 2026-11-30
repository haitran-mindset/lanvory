package activity

import (
	"context"
	"io"
	"net"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestTrackAndRestoreDailyVolumes(t *testing.T) {
	meter := New()
	ctx := WithMeter(context.Background(), meter)
	pin := strings.Repeat("a", 64)
	domestic, remote := net.Pipe()
	defer domestic.Close()
	defer remote.Close()
	done := make(chan error, 1)
	go func() {
		if _, err := io.CopyN(io.Discard, remote, 3); err != nil {
			done <- err
			return
		}
		_, err := io.WriteString(remote, "reply")
		done <- err
	}()
	conn := Track(ctx, domestic, Screen, pin)
	if _, err := io.WriteString(conn, "abc"); err != nil {
		t.Fatal(err)
	}
	if _, err := io.CopyN(io.Discard, conn, 5); err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	for _, feature := range []Feature{Files, Sync, Mount} {
		meter.add(feature, pin, 2, true)
	}
	snapshot := meter.Snapshot()
	want := Volume{Incoming: 5, Outgoing: 9}
	if len(snapshot.Days) != 4 || snapshot.Total != want {
		t.Fatalf("unexpected snapshot: %+v", snapshot)
	}
	path := filepath.Join(t.TempDir(), "activity.json")
	oldDay := time.Now().AddDate(0, 0, -7).Format(time.DateOnly)
	if err := saveHistory(path, append(snapshot.Days, Row{Day: oldDay, Feature: Screen, Peer: pin, Volume: want})); err != nil {
		t.Fatal(err)
	}
	restored := New()
	if err := restored.LoadHistory(path); err != nil {
		t.Fatal(err)
	}
	result := restored.Snapshot()
	if len(result.Days) != 4 || result.Total != (Volume{}) {
		t.Fatalf("expected only current history and fresh live counters: %+v", result)
	}
	for _, row := range result.Days {
		if row.Feature == Screen && (row.Volume != (Volume{Incoming: 5, Outgoing: 3}) || row.Peer != pin) {
			t.Fatalf("unexpected screen row: %+v", row)
		}
	}
}
