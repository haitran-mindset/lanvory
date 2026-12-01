//go:build !darwin

package media

func NewEngine(_ string) (Engine, error) {
	return nil, ErrUnsupportedPlatform
}
