package peer

import (
	"context"
	"crypto/tls"
	"net"
	"net/netip"
	"time"
)

// dialLoopback dials a local 127.0.0.1 Wi-Fi P2P bridge endpoint registered by the nearby helper.
func dialLoopback(ctx context.Context, endpoint netip.AddrPort, config *tls.Config, hasEndpoint func(string) bool) (net.Conn, error) {
	if endpoint.Addr() != netip.MustParseAddr("127.0.0.1") || endpoint.Port() == 0 ||
		hasEndpoint == nil || !hasEndpoint(endpoint.String()) {
		return nil, ErrPeerScope
	}
	dialCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	dialer := tls.Dialer{Config: config}
	return dialer.DialContext(dialCtx, "tcp4", endpoint.String())
}
