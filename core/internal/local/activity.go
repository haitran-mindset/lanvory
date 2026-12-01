//go:build darwin || linux

package local

import (
	"context"
	"crypto/ed25519"
	"errors"
	"net"
	"net/http"
	"sync"
	"time"

	"lanvory.local/core/internal/activity"
	"lanvory.local/core/internal/networking"
	"lanvory.local/core/internal/peer"
	"lanvory.local/core/internal/storage"
)

func WithActivity(next http.Handler, meter *activity.Meter, device Device, dir string, key ed25519.PrivateKey, hasEndpoint func(string) bool) http.Handler {
	mux := http.NewServeMux()
	mux.Handle("/", next)
	mux.HandleFunc("GET /v1/activity", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, meter.Snapshot())
	})
	var latencyMu sync.Mutex
	mux.HandleFunc("POST /v1/activity/latency", func(w http.ResponseWriter, r *http.Request) {
		query := r.URL.Query()
		adapter := query.Get("interface")
		endpoint, pin, err := verificationInput(adapter, query.Get("endpoint"), query.Get("fingerprint"))
		if err != nil {
			http.Error(w, "Invalid peer target", http.StatusBadRequest)
			return
		}
		fail := func(message string) {
			writeJSON(w, map[string]any{"verified": false, "error": message})
		}
		trusted, err := storage.IsTrustedPeer(dir, device.ID, pin.String())
		if err != nil {
			fail("Could not read paired devices. Restart Lanvory and try again.")
			return
		}
		if !trusted {
			fail("Pair with this device before measuring latency.")
			return
		}
		if !latencyMu.TryLock() {
			fail("A latency measurement is already in progress.")
			return
		}
		defer latencyMu.Unlock()
		_ = http.NewResponseController(w).SetWriteDeadline(time.Now().Add(6 * time.Second))
		sample, err := peer.MeasureLatency(r.Context(), adapter, endpoint, pin, key, func() ([]networking.Interface, error) {
			return approvedInventory(dir)
		}, hasEndpoint)
		if err != nil {
			var timeout net.Error
			switch {
			case errors.Is(err, peer.ErrPeerScope) && adapter == "p2p":
				fail("The Wi-Fi P2P connection expired. Reconnect to this device in Devices.")
			case errors.Is(err, peer.ErrPeerScope):
				fail("This address is outside the approved LAN route. Turn on Local Network and reconnect in Devices.")
			case errors.Is(err, peer.ErrPairingRejected):
				writeJSON(w, map[string]any{
					"verified": false, "pairingRejected": true,
					"error": "The other device rejected this pairing. Pair again to restore access.",
				})
			case errors.Is(err, peer.ErrPeerIdentity):
				fail("Could not verify this device at its saved address. Reconnect in Devices.")
			case errors.Is(err, context.DeadlineExceeded) || (errors.As(err, &timeout) && timeout.Timeout()):
				fail("The device did not respond in time. Check that Lanvory is open on the other device.")
			default:
				fail("Could not reach this device. Check that Lanvory is open on the other device and reconnect in Devices.")
			}
			return
		}
		writeJSON(w, struct {
			Verified  bool    `json:"verified"`
			LatencyMS float64 `json:"latencyMs"`
			Handshake bool    `json:"handshake"`
		}{true, float64(sample.Elapsed) / float64(time.Millisecond), sample.Handshake})
	})
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mux.ServeHTTP(w, r.WithContext(activity.WithMeter(r.Context(), meter)))
	})
}
