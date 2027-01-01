package credentialvault

import (
	"context"
	"crypto/ed25519"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"filippo.io/age"
	"golang.org/x/net/http/httpproxy"
)

const permitDomain = "paseo/vault/health/v1"

// Binding must be obtained from a trusted host channel, outside model input.
// Use a fresh assignment ID for every resumed or reassigned task.
type Binding struct {
	Owner      ID
	Bot        ID
	Project    ID
	Session    ID
	Task       ID
	Assignment ID
	Target     ID
	Device     Digest
}

type Permit struct {
	Binding
	Head    Checkpoint
	Request ID
	Issued  int64
	Expires int64
}

type SignedPermit struct {
	Permit    Permit
	Signature []byte
}

func (p Permit) valid(now int64) bool {
	for _, id := range []ID{p.Owner, p.Bot, p.Project, p.Session, p.Task, p.Assignment, p.Target, p.Request, p.Head.Entry, p.Head.Vault} {
		if id == (ID{}) {
			return false
		}
	}
	return p.Device != (Digest{}) && p.Head.Digest != (Digest{}) && !p.Head.Deleted &&
		p.Issued > 0 && p.Issued <= now && now < p.Expires && p.Expires-p.Issued <= 600
}

func ApproveHealth(p Permit, signer ed25519.PrivateKey) (SignedPermit, error) {
	return approve(p, canonical(permitDomain, p), signer)
}

// ApproveHealthAt binds a request to the current service registry entry.
// Use it for mutable registries where an ID could later name another URL.
func ApproveHealthAt(p Permit, destination string, signer ed25519.PrivateKey) (SignedPermit, error) {
	if _, err := healthEndpoint(destination); err != nil {
		return SignedPermit{}, err
	}
	return approve(p, healthMessage(p, destination), signer)
}

func healthMessage(p Permit, destination string) []byte {
	return canonical("paseo/vault/health/v2", struct {
		Permit      Permit
		Destination string
	}{p, destination})
}

func approve(p Permit, message []byte, signer ed25519.PrivateKey) (SignedPermit, error) {
	if len(signer) != ed25519.PrivateKeySize || !p.valid(time.Now().Unix()) {
		return SignedPermit{}, ErrDenied
	}
	return SignedPermit{Permit: p, Signature: ed25519.Sign(signer, message)}, nil
}

// Current returns only a freshly authenticated head and the caller's current
// record. Its implementation has to check cancellation and device revocation.
// An offline or unavailable authority cannot supply a usable response.
type Current func(context.Context, Binding, Reference) (Checkpoint, Record, error)

type Executor struct {
	RecordSigner   ed25519.PublicKey
	ApprovalSigner ed25519.PublicKey
	Identity       *age.HybridIdentity
	Receipts       string
	Observations   *Journal
	Targets        map[ID]string
	SSHHosts       map[ID]SSHHost
	Databases      map[ID]Database
	Roots          *x509.CertPool
	Current        Current
}

func firstEnvironment(names ...string) string {
	for _, name := range names {
		if value := os.Getenv(name); value != "" {
			return value
		}
	}
	return ""
}

func proxy(req *http.Request) (*url.URL, error) {
	config := httpproxy.Config{
		HTTPSProxy: firstEnvironment("https_proxy", "HTTPS_PROXY", "http_proxy", "HTTP_PROXY", "all_proxy", "ALL_PROXY"),
		NoProxy:    firstEnvironment("no_proxy", "NO_PROXY"),
	}
	if config.HTTPSProxy != "" {
		raw := config.HTTPSProxy
		if !strings.Contains(raw, "://") {
			raw = "http://" + raw
		}
		p, err := url.Parse(raw)
		if err != nil || p.Hostname() == "" {
			return nil, ErrDenied
		}
		switch p.Scheme {
		case "http", "https", "socks5", "socks5h":
		default:
			return nil, ErrDenied
		}
		config.HTTPSProxy = raw
	}
	return config.ProxyFunc()(req.URL)
}

// Health consumes one approval before sending the fixed idempotent check.
// An ambiguous transport result requires a new approval. The output excludes
// response text, headers and underlying errors, which can contain credentials.
func (e *Executor) Health(ctx context.Context, binding Binding, signed SignedPermit) (int, error) {
	return e.health(ctx, binding, signed, e.Targets[binding.Target], canonical(permitDomain, signed.Permit))
}

// HealthAt accepts only approvals for the exact URL registered on this device.
func (e *Executor) HealthAt(ctx context.Context, binding Binding, signed SignedPermit) (int, error) {
	destination := e.Targets[binding.Target]
	return e.health(ctx, binding, signed, destination, healthMessage(signed.Permit, destination))
}

func healthEndpoint(destination string) (*url.URL, error) {
	endpoint, err := url.Parse(destination)
	if err != nil || endpoint.Scheme != "https" || endpoint.Hostname() == "" || endpoint.User != nil ||
		endpoint.EscapedPath() != "/health" || endpoint.RawQuery != "" || endpoint.ForceQuery || strings.Contains(destination, "#") {
		return nil, ErrDenied
	}
	return endpoint, nil
}

func (e *Executor) health(ctx context.Context, binding Binding, signed SignedPermit, destination string, message []byte) (int, error) {
	endpoint, err := healthEndpoint(destination)
	if err != nil {
		return 0, ErrDenied
	}
	var status int
	err = e.execute(ctx, binding, signed, message, "api", func(ctx context.Context, value Value) error {
		var err error
		status, err = e.requestHealth(ctx, endpoint, value)
		return err
	})
	return status, err
}

// The callback is private to the service. Every protocol shares a single
// replay namespace and the same two live assignment and roster checks.
func (e *Executor) execute(ctx context.Context, binding Binding, signed SignedPermit, message []byte, kind string, run func(context.Context, Value) error) error {
	p := signed.Permit
	if ctx.Err() != nil || e.Identity == nil || e.Current == nil || !filepath.IsAbs(e.Receipts) ||
		len(e.ApprovalSigner) != ed25519.PublicKeySize || e.ApprovalSigner.Equal(e.RecordSigner) ||
		!p.valid(time.Now().Unix()) || p.Binding != binding || p.Device != Fingerprint(e.Identity.Recipient()) ||
		!ed25519.Verify(e.ApprovalSigner, message, signed.Signature) {
		return ErrDenied
	}
	ctx, cancel := context.WithDeadline(ctx, time.Unix(p.Expires, 0))
	defer cancel()
	head, record, err := e.Current(ctx, binding, p.Head.Reference)
	if err != nil || head != p.Head {
		return ErrDenied
	}
	if e.Observations != nil && e.Observations.Observe(p.Head, record) != nil {
		return ErrDenied
	}
	value, err := openCurrent(head, record, e.RecordSigner, e.Identity)
	if err != nil {
		return ErrDenied
	}
	defer clear(value.Secret)
	if value.Target != p.Target || value.Kind != kind || ctx.Err() != nil {
		return ErrDenied
	}
	name := filepath.Join(e.Receipts, hex.EncodeToString(p.Request[:]))
	file, err := os.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return ErrDenied
	}
	synced := file.Sync()
	if file.Close() != nil || synced != nil || !p.valid(time.Now().Unix()) || ctx.Err() != nil {
		return ErrDenied
	}
	// The operation also checks the live binding immediately before execution.
	latest, _, err := e.Current(ctx, binding, p.Head.Reference)
	if err != nil || latest != head || ctx.Err() != nil || !p.valid(time.Now().Unix()) {
		return ErrDenied
	}
	call, stop := context.WithTimeout(ctx, 8*time.Second)
	defer stop()
	return run(call, value)
}

func (e *Executor) requestHealth(ctx context.Context, endpoint *url.URL, value Value) (int, error) {
	for _, b := range value.Secret {
		if b < 33 || b > 126 {
			return 0, ErrDenied
		}
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint.String(), nil)
	if err != nil {
		return 0, ErrDenied
	}
	route, err := proxy(req)
	if err != nil {
		return 0, ErrTargetProxy
	}
	transport := &http.Transport{Proxy: proxy, TLSClientConfig: &tls.Config{MinVersion: tls.VersionTLS12, RootCAs: e.Roots}, DisableKeepAlives: true}
	client := &http.Client{Transport: transport, Timeout: 8 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	req.Header.Set("Authorization", "Bearer "+string(value.Secret))
	response, err := client.Do(req)
	if err != nil {
		if route != nil && ctx.Err() == nil {
			return 0, ErrTargetProxy
		}
		return 0, ErrDenied
	}
	defer response.Body.Close()
	if response.StatusCode >= 300 && response.StatusCode < 400 {
		return 0, ErrDenied
	}
	return response.StatusCode, nil
}
