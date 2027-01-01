package credentialvault

import (
	"bufio"
	"context"
	"crypto/tls"
	"encoding/base64"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"

	xproxy "golang.org/x/net/proxy"
)

var ErrTargetProxy = errors.New("credential target proxy path failed")

// SSH and PostgreSQL use the same encrypted-target proxy policy as HTTPS.
// Hand the original host to the proxy so local DNS cannot change the route.
func dialTarget(ctx context.Context, address string) (net.Conn, error) {
	route, err := proxy(&http.Request{URL: &url.URL{Scheme: "https", Host: address}})
	if err != nil {
		return nil, ErrTargetProxy
	}
	dialer := &net.Dialer{}
	if route == nil {
		return dialer.DialContext(ctx, "tcp", address)
	}
	if route.Scheme == "socks5" || route.Scheme == "socks5h" {
		var auth *xproxy.Auth
		if route.User != nil {
			password, _ := route.User.Password()
			auth = &xproxy.Auth{User: route.User.Username(), Password: password}
		}
		tunnel, err := xproxy.SOCKS5("tcp", proxyAddress(route, "1080"), auth, dialer)
		d, ok := tunnel.(xproxy.ContextDialer)
		if err != nil || !ok {
			return nil, ErrTargetProxy
		}
		stream, err := d.DialContext(ctx, "tcp", address)
		if err != nil {
			return nil, ErrTargetProxy
		}
		return stream, nil
	}
	stream, err := connectTunnel(ctx, dialer, route, address)
	if err != nil {
		return nil, ErrTargetProxy
	}
	return stream, nil
}

func proxyAddress(route *url.URL, defaultPort string) string {
	if route.Port() != "" {
		return route.Host
	}
	return net.JoinHostPort(route.Hostname(), defaultPort)
}

type bufferedTunnel struct {
	net.Conn
	reader io.Reader
}

func (t *bufferedTunnel) Read(p []byte) (int, error) { return t.reader.Read(p) }

func connectTunnel(ctx context.Context, dialer *net.Dialer, route *url.URL, address string) (net.Conn, error) {
	var conn net.Conn
	var err error
	switch route.Scheme {
	case "https":
		d := tls.Dialer{NetDialer: dialer, Config: &tls.Config{MinVersion: tls.VersionTLS12}}
		conn, err = d.DialContext(ctx, "tcp", proxyAddress(route, "443"))
	case "http":
		conn, err = dialer.DialContext(ctx, "tcp", proxyAddress(route, "80"))
	default:
		return nil, ErrTargetProxy
	}
	if err != nil {
		return nil, ErrTargetProxy
	}
	stop := context.AfterFunc(ctx, func() { conn.Close() })
	defer stop()
	req := &http.Request{Method: http.MethodConnect, URL: &url.URL{Opaque: address}, Host: address, Header: http.Header{}}
	if route.User != nil {
		password, _ := route.User.Password()
		basic := base64.StdEncoding.EncodeToString([]byte(route.User.Username() + ":" + password))
		req.Header.Set("Proxy-Authorization", "Basic "+basic)
	}
	if err := req.Write(conn); err != nil {
		conn.Close()
		return nil, ErrTargetProxy
	}
	reader := bufio.NewReader(io.LimitReader(conn, 16<<10))
	response, err := http.ReadResponse(reader, req)
	if err != nil || response.StatusCode != http.StatusOK || ctx.Err() != nil {
		conn.Close()
		return nil, ErrTargetProxy
	}
	// SSH servers may send their banner in the same packet as the CONNECT response.
	if n := reader.Buffered(); n > 0 {
		return &bufferedTunnel{conn, io.MultiReader(io.LimitReader(reader, int64(n)), conn)}, nil
	}
	return conn, nil
}

func validHost(host string) bool {
	if net.ParseIP(host) != nil {
		return true
	}
	if host == "" || len(host) > 253 {
		return false
	}
	for _, label := range strings.Split(host, ".") {
		if label == "" || len(label) > 63 || label[0] == '-' || label[len(label)-1] == '-' {
			return false
		}
		for _, ch := range label {
			if !(ch >= 'a' && ch <= 'z' || ch >= 'A' && ch <= 'Z' || ch >= '0' && ch <= '9' || ch == '-') {
				return false
			}
		}
	}
	return true
}
