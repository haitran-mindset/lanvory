//go:build !darwin

package media

import "lanvory.local/core/internal/screenshare"

type InputDispatch struct {
	SourceID string                 `json:"sourceId"`
	Event    screenshare.InputEvent `json:"event"`
}

type InputController struct{}

func NewInputController() *InputController { return &InputController{} }

func CheckAccessibility(bool) (bool, error) { return false, ErrUnsupportedPlatform }

func (c *InputController) SetAllowed(string, string, string, bool) (bool, bool, error) {
	return false, false, ErrUnsupportedPlatform
}

func (c *InputController) Send(string, string, screenshare.InputEvent) bool { return false }

func (c *InputController) Subscribe() (<-chan InputDispatch, func()) {
	ch := make(chan InputDispatch)
	close(ch)
	return ch, func() {}
}

func (c *InputController) Stop(string) {}
