//go:build darwin

package media

import (
	"sync"

	"lanvory.local/core/internal/screenshare"
)

type InputDispatch struct {
	SourceID string                 `json:"sourceId"`
	Event    screenshare.InputEvent `json:"event"`
}

type InputController struct {
	mu      sync.Mutex
	id      string
	peer    string
	source  string
	allowed bool
	sub     chan InputDispatch
}

func NewInputController() *InputController {
	return &InputController{}
}

func CheckAccessibility(bool) (bool, error) {
	return true, nil
}

func (c *InputController) publishLocked(dispatch InputDispatch) {
	if c.sub == nil {
		return
	}
	select {
	case c.sub <- dispatch:
	default:
		select {
		case <-c.sub:
		default:
		}
		select {
		case c.sub <- dispatch:
		default:
		}
	}
}

func (c *InputController) SetAllowed(id, peer, sourceID string, allow bool) (allowed bool, accessibility bool, err error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !allow {
		c.publishLocked(InputDispatch{
			SourceID: c.source,
			Event:    screenshare.InputEvent{Type: "release_all"},
		})
		c.allowed = false
		c.id = id
		c.peer = peer
		c.source = sourceID
		return false, true, nil
	}
	c.id = id
	c.peer = peer
	c.source = sourceID
	c.allowed = true
	return true, true, nil
}

func (c *InputController) Send(peer, id string, ev screenshare.InputEvent) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.allowed || c.id != id || c.peer != peer {
		return false
	}
	c.publishLocked(InputDispatch{
		SourceID: c.source,
		Event:    ev,
	})
	return true
}

func (c *InputController) Subscribe() (<-chan InputDispatch, func()) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.sub != nil {
		close(c.sub)
	}
	ch := make(chan InputDispatch, 128)
	c.sub = ch
	cancel := func() {
		c.mu.Lock()
		defer c.mu.Unlock()
		if c.sub == ch {
			close(ch)
			c.sub = nil
		}
	}
	return ch, cancel
}

func (c *InputController) Stop(id string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if id == "" || c.id == id {
		c.publishLocked(InputDispatch{
			SourceID: c.source,
			Event:    screenshare.InputEvent{Type: "release_all"},
		})
		c.allowed = false
		c.id = ""
		c.peer = ""
		c.source = ""
	}
}
