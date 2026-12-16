//go:build darwin || linux

package local

import (
	"context"
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"sync"
	"time"

	"lanvory.local/core/internal/media"
	"lanvory.local/core/internal/networking"
	"lanvory.local/core/internal/peer"
	"lanvory.local/core/internal/screenshare"
	"lanvory.local/core/internal/storage"
)

const screenRoute = "/v1/screen-signaling"
const screenViewLimit = screenshare.MaxMessage

type screenCommand struct {
	Adapter     string                  `json:"adapter"`
	Endpoint    string                  `json:"endpoint"`
	Fingerprint string                  `json:"fingerprint"`
	Signal      screenshare.Request     `json:"signal"`
	ID          string                  `json:"id"`
	Accept      bool                    `json:"accept"`
	After       uint64                  `json:"after"`
	Answer      string                  `json:"answer"`
	Wait        bool                    `json:"wait,omitempty"`
	SourceID    string                  `json:"sourceId,omitempty"`
	ContentMode string                  `json:"contentMode,omitempty"`
	Allow       bool                    `json:"allow,omitempty"`
	Prompt      bool                    `json:"prompt,omitempty"`
	Input       *screenshare.InputEvent `json:"input,omitempty"`
}

func WithScreenSignaling(next http.Handler, manager *screenshare.Manager, device Device, dir string, key ed25519.PrivateKey, hasP2PEndpoint func(string) bool) http.Handler {
	return WithScreenSignalingInput(next, manager, device, dir, key, hasP2PEndpoint, nil)
}

func WithScreenSignalingInput(next http.Handler, manager *screenshare.Manager, device Device, dir string, key ed25519.PrivateKey, hasP2PEndpoint func(string) bool, inputCtrl *media.InputController) http.Handler {
	if manager == nil {
		return next
	}
	if inputCtrl == nil {
		inputCtrl = media.NewInputController()
	}
	trusted := func(fingerprint string) bool {
		ok, err := storage.IsTrustedPeer(dir, device.ID, fingerprint)
		return err == nil && ok
	}
	mux := http.NewServeMux()
	var stream peer.ScreenFrameStream
	var inputStream peer.ScreenFrameStream
	var nativeMu sync.Mutex
	var nativeSession *media.Session
	var nativeID string
	stopNative := func(id string) {
		nativeMu.Lock()
		active := nativeSession
		if active != nil && (id == "" || nativeID == id) {
			nativeSession = nil
			nativeID = ""
		} else {
			active = nil
		}
		nativeMu.Unlock()
		if active != nil {
			active.Stop()
		}
	}
	inventory := func() ([]networking.Interface, error) { return approvedInventory(dir) }
	mux.HandleFunc("GET "+screenRoute+"/pending", func(w http.ResponseWriter, _ *http.Request) {
		pending := manager.Pending()
		visible := pending[:0]
		for _, invite := range pending {
			if trusted(invite.Peer) {
				visible = append(visible, invite)
			}
		}
		writeJSON(w, visible)
	})
	mux.HandleFunc("GET "+screenRoute+"/input-stream", func(w http.ResponseWriter, r *http.Request) {
		ch, cancel := inputCtrl.Subscribe()
		defer cancel()
		w.Header().Set("Content-Type", "application/x-ndjson")
		w.Header().Set("Cache-Control", "no-store")
		response := http.NewResponseController(w)
		w.WriteHeader(http.StatusOK)
		if err := response.Flush(); err != nil {
			return
		}
		enc := json.NewEncoder(w)
		for {
			// The viewer can remain idle indefinitely. Bound each write separately.
			if err := response.SetWriteDeadline(time.Time{}); err != nil {
				return
			}
			select {
			case <-r.Context().Done():
				return
			case dispatch, ok := <-ch:
				if !ok {
					return
				}
				if err := response.SetWriteDeadline(time.Now().Add(3 * time.Second)); err != nil {
					return
				}
				if err := enc.Encode(dispatch); err != nil {
					return
				}
				if err := response.Flush(); err != nil {
					return
				}
			}
		}
	})
	mux.HandleFunc("POST "+screenRoute+"/{action}", func(w http.ResponseWriter, r *http.Request) {
		var command screenCommand
		decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, screenshare.MaxMessage))
		decoder.DisallowUnknownFields()
		if decoder.Decode(&command) != nil || decoder.Decode(new(any)) != io.EOF {
			http.Error(w, "Invalid screen signaling request", http.StatusBadRequest)
			return
		}
		switch r.PathValue("action") {
		case "send":
			p2pOffer := command.Adapter == "p2p" && command.Signal.Action == "offer"
			if !trusted(command.Fingerprint) {
				stopNative(command.Signal.ID)
				stream.Stop(command.Signal.ID)
				if p2pOffer {
					writeJSON(w, screenshare.Reply{State: "peer-not-trusted"})
					return
				}
				http.Error(w, "Screen signaling requires a trusted peer", http.StatusForbidden)
				return
			}
			if len(command.Signal.Offer) > screenshare.MaxDescription {
				http.Error(w, "Invalid screen invitation", http.StatusBadRequest)
				return
			}
			endpoint, pin, err := verificationInput(command.Adapter, command.Endpoint, command.Fingerprint)
			if err != nil {
				http.Error(w, "Invalid peer target", http.StatusBadRequest)
				return
			}
			var reply screenshare.Reply
			if command.Signal.Action == "stop" {
				stopNative(command.Signal.ID)
				stream.Stop(command.Signal.ID)
			}
			if command.Signal.Action == "frame" && command.Signal.Stream {
				reply, err = stream.Send(r.Context(), command.Adapter, endpoint, pin, key, command.Signal, inventory, hasP2PEndpoint)
			} else if command.Adapter == "p2p" {
				if p2pOffer {
					_ = http.NewResponseController(w).SetWriteDeadline(time.Now().Add(7 * time.Second))
				}
				reply, err = peer.SendScreenSignalLoopback(r.Context(), endpoint, pin, key, command.Signal, hasP2PEndpoint)
			} else {
				reply, err = peer.SendScreenSignal(r.Context(), command.Adapter, endpoint, pin, key, command.Signal, inventory)
			}
			if err != nil {
				if p2pOffer {
					state := "peer-unreachable"
					var networkError net.Error
					switch {
					case errors.Is(err, peer.ErrPeerScope):
						state = "p2p-route-expired"
					case errors.Is(err, peer.ErrPeerIdentity):
						state = "peer-identity-mismatch"
					case errors.Is(err, screenshare.ErrUnavailable):
						state = "peer-invitation-unavailable"
					case errors.As(err, &networkError) && networkError.Timeout():
						state = "p2p-timeout"
					}
					writeJSON(w, screenshare.Reply{State: state})
					return
				}
				http.Error(w, "Screen signaling unavailable on this peer", http.StatusBadGateway)
				return
			}
			writeJSON(w, reply)
		case "view":
			if command.Wait {
				ctx, cancel := context.WithTimeout(r.Context(), 120*time.Millisecond)
				defer cancel()
				writeJSON(w, manager.WaitView(ctx, command.ID, command.After, trusted))
			} else {
				writeJSON(w, manager.View(command.ID, command.After, trusted))
			}
		case "decide":
			for _, invitation := range manager.Pending() {
				if invitation.ID != command.ID || !trusted(invitation.Peer) {
					continue
				}
				if manager.Decide(command.ID, command.Accept, command.Answer) == nil {
					w.WriteHeader(http.StatusNoContent)
					return
				}
			}
			http.Error(w, screenshare.ErrUnavailable.Error(), http.StatusConflict)
		case "stop":
			stopNative(command.ID)
			inputCtrl.Stop(command.ID)
			inputStream.Stop(command.ID)
			if manager.Stop(command.ID) != nil {
				http.Error(w, screenshare.ErrUnavailable.Error(), http.StatusConflict)
				return
			}
			w.WriteHeader(http.StatusNoContent)
		case "native-start":
			if !trusted(command.Fingerprint) || command.ID == "" || command.SourceID == "" {
				writeJSON(w, map[string]any{"started": false, "reason": "invalid-request"})
				return
			}
			endpoint, pin, err := verificationInput(command.Adapter, command.Endpoint, command.Fingerprint)
			if err != nil {
				writeJSON(w, map[string]any{"started": false, "reason": "invalid-target"})
				return
			}
			stopNative("")
			engine, err := media.NewEngine("")
			if err != nil {
				writeJSON(w, map[string]any{"started": false, "reason": err.Error()})
				return
			}
			session, err := media.StartSession(
				context.Background(),
				engine,
				media.Config{
					SourceID:    command.SourceID,
					ContentMode: media.ContentMode(command.ContentMode),
				},
				screenshare.MaxUHDFrame,
				func(sendCtx context.Context, payload []byte, seq uint64) error {
					reply, sendErr := stream.Send(sendCtx, command.Adapter, endpoint, pin, key, screenshare.Request{
						Action:   "frame",
						ID:       command.ID,
						Sequence: seq,
						Frame:    payload,
						Stream:   true,
						Binary:   true,
					}, inventory, hasP2PEndpoint)
					if sendErr != nil {
						return sendErr
					}
					if reply.State != "accepted" {
						return screenshare.ErrUnavailable
					}
					return nil
				},
			)
			if err != nil {
				writeJSON(w, map[string]any{"started": false, "reason": err.Error()})
				return
			}
			nativeMu.Lock()
			nativeSession = session
			nativeID = command.ID
			nativeMu.Unlock()
			writeJSON(w, map[string]any{"started": true})
		case "native-stop":
			stopNative(command.ID)
			inputCtrl.Stop(command.ID)
			inputStream.Stop(command.ID)
			stream.Stop(command.ID)
			w.WriteHeader(http.StatusNoContent)
		case "control-check":
			ok, err := media.CheckAccessibility(command.Prompt)
			if err != nil {
				writeJSON(w, map[string]any{"accessibility": false, "unsupported": true})
				return
			}
			writeJSON(w, map[string]any{"accessibility": ok})
		case "control-allow":
			if !trusted(command.Fingerprint) || command.ID == "" {
				writeJSON(w, map[string]any{"allowed": false, "accessibility": false})
				return
			}
			allowed, accessibility, _ := inputCtrl.SetAllowed(command.ID, command.Fingerprint, command.SourceID, command.Allow)
			if command.Adapter != "" && command.Endpoint != "" {
				if endpoint, pin, err := verificationInput(command.Adapter, command.Endpoint, command.Fingerprint); err == nil {
					req := screenshare.Request{Action: "status", ID: command.ID, Control: &allowed}
					if command.Adapter == "p2p" {
						_, _ = peer.SendScreenSignalLoopback(r.Context(), endpoint, pin, key, req, hasP2PEndpoint)
					} else {
						_, _ = peer.SendScreenSignal(r.Context(), command.Adapter, endpoint, pin, key, req, inventory)
					}
				}
			}
			writeJSON(w, map[string]any{"allowed": allowed, "accessibility": accessibility})
		case "input":
			if !trusted(command.Fingerprint) || command.ID == "" || command.Input == nil {
				writeJSON(w, map[string]any{"ok": false})
				return
			}
			endpoint, pin, err := verificationInput(command.Adapter, command.Endpoint, command.Fingerprint)
			if err != nil {
				writeJSON(w, map[string]any{"ok": false})
				return
			}
			reply, sendErr := inputStream.SendInput(r.Context(), command.Adapter, endpoint, pin, key, command.ID, *command.Input, inventory, hasP2PEndpoint)
			if sendErr != nil {
				writeJSON(w, map[string]any{"ok": false, "controlAllowed": false})
				return
			}
			writeJSON(w, map[string]any{"ok": reply.State == "accepted", "controlAllowed": reply.ControlAllowed})
		default:
			http.NotFound(w, r)
		}
	})
	mux.Handle("/", next)
	return mux
}

func ScreenSignaling(ctx context.Context, dir, action string, body io.Reader, result any) error {
	switch action {
	case "pending":
		return requestLocal(ctx, dir, http.MethodGet, screenRoute+"/pending", result)
	case "send", "native-start", "control-check", "control-allow", "input":
		return requestLocalTimedBody(ctx, dir, http.MethodPost, screenRoute+"/"+action, body, result, 8*time.Second)
	case "view":
		return requestLocalBody(ctx, dir, http.MethodPost, screenRoute+"/"+action, body, result)
	case "decide", "stop", "native-stop":
		return requestLocalBody(ctx, dir, http.MethodPost, screenRoute+"/"+action, body, nil)
	default:
		return screenshare.ErrUnavailable
	}
}

// OpenScreenMedia creates a same-user daemon client for one serial media worker.
func OpenScreenMedia(dir string) (request func(context.Context, string, io.Reader, *json.RawMessage) error, closeIdle func()) {
	client := newLocalClient(dir, 3*time.Second)
	return func(ctx context.Context, action string, body io.Reader, result *json.RawMessage) error {
		if action != "send" && action != "view" && action != "input" {
			return screenshare.ErrUnavailable
		}
		if err := checkPrivateDir(dir); err != nil {
			client.CloseIdleConnections()
			return err
		}
		return requestWithLocalClient(ctx, client, http.MethodPost, screenRoute+"/"+action, body, result)
	}, client.CloseIdleConnections
}

func ScreenInputStream(ctx context.Context, dir string, out io.Writer) error {
	if err := checkPrivateDir(dir); err != nil {
		return err
	}
	client := newLocalClient(dir, 0)
	defer client.CloseIdleConnections()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://lanvory.local"+screenRoute+"/input-stream", nil)
	if err != nil {
		return err
	}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return screenshare.ErrUnavailable
	}
	_, err = io.Copy(out, resp.Body)
	return err
}
