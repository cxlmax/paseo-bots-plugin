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
	if len(signer) != ed25519.PrivateKeySize || !p.valid(time.Now().Unix()) {
		return SignedPermit{}, ErrDenied
	}
	return SignedPermit{Permit: p, Signature: ed25519.Sign(signer, canonical(permitDomain, p))}, nil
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
	p := signed.Permit
	if e.Identity == nil || e.Current == nil || !filepath.IsAbs(e.Receipts) ||
		len(e.ApprovalSigner) != ed25519.PublicKeySize || e.ApprovalSigner.Equal(e.RecordSigner) ||
		!p.valid(time.Now().Unix()) || p.Binding != binding || p.Device != Fingerprint(e.Identity.Recipient()) ||
		!ed25519.Verify(e.ApprovalSigner, canonical(permitDomain, p), signed.Signature) {
		return 0, ErrDenied
	}
	endpoint, err := url.Parse(e.Targets[p.Target])
	if err != nil || endpoint.Scheme != "https" || endpoint.Hostname() == "" || endpoint.User != nil ||
		endpoint.EscapedPath() != "/health" || endpoint.RawQuery != "" || endpoint.ForceQuery || endpoint.Fragment != "" {
		return 0, ErrDenied
	}
	ctx, cancel := context.WithDeadline(ctx, time.Unix(p.Expires, 0))
	defer cancel()
	head, record, err := e.Current(ctx, binding, p.Head.Reference)
	if err != nil || head != p.Head {
		return 0, ErrDenied
	}
	if e.Observations != nil && e.Observations.Observe(p.Head, record) != nil {
		return 0, ErrDenied
	}
	value, err := openCurrent(head, record, e.RecordSigner, e.Identity)
	if err != nil {
		return 0, ErrDenied
	}
	defer clear(value.Secret)
	if value.Target != p.Target || value.Kind != "api" || ctx.Err() != nil {
		return 0, ErrDenied
	}
	for _, b := range value.Secret {
		if b < 33 || b > 126 {
			return 0, ErrDenied
		}
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint.String(), nil)
	if err != nil {
		return 0, ErrDenied
	}
	name := filepath.Join(e.Receipts, hex.EncodeToString(p.Request[:]))
	file, err := os.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return 0, ErrDenied
	}
	synced := file.Sync()
	if file.Close() != nil || synced != nil || !p.valid(time.Now().Unix()) || ctx.Err() != nil {
		return 0, ErrDenied
	}
	// The operation also checks the live binding immediately before execution.
	latest, _, err := e.Current(ctx, binding, p.Head.Reference)
	if err != nil || latest != head || ctx.Err() != nil {
		return 0, ErrDenied
	}
	transport := &http.Transport{Proxy: proxy, TLSClientConfig: &tls.Config{MinVersion: tls.VersionTLS12, RootCAs: e.Roots}, DisableKeepAlives: true}
	client := &http.Client{Transport: transport, Timeout: 8 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	req.Header.Set("Authorization", "Bearer "+string(value.Secret))
	response, err := client.Do(req)
	if err != nil {
		return 0, ErrDenied
	}
	defer response.Body.Close()
	if response.StatusCode >= 300 && response.StatusCode < 400 {
		return 0, ErrDenied
	}
	return response.StatusCode, nil
}
