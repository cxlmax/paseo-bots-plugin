package credentialvault

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"time"
)

// Relay maps a verified TLS leaf certificate to its enrolled age recipient.
// Its HTTP server must require and verify client certificates. Enrollments
// come from an independently approved directory, never request JSON.
type Relay struct {
	Registry *Registry
	Store    *Journal
	Writer   Digest
	Lookup   func(Digest) (Digest, bool)
}

const publishPath = "/v1/publish"
const reconcilePath = "/v1/reconcile"
const currentPath = "/v1/current"
const rosterPath = "/v1/roster"
const maxWire = 2 * maxEnvelope

// Only an authenticated HTTP response can attest to an access refusal.
// Transport errors can include the proxy URL or response text. Never surface them.
var (
	ErrRelayDenied    = fmt.Errorf("relay refused access: %w", ErrDenied)
	ErrRelayTransport = errors.New("credential relay connection failed")
	ErrRelayProxy     = errors.New("credential relay proxy connection failed")
	ErrRelayProtocol  = errors.New("invalid credential relay response")
)

func decodeMessage(body io.Reader, value any) error {
	return decodeLimited(body, value, maxWire)
}

func decodeLimited(body io.Reader, value any, limit int) error {
	data, err := io.ReadAll(io.LimitReader(body, int64(limit)+1))
	if err != nil || len(data) > limit {
		return ErrDenied
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if decoder.Decode(value) != nil || decoder.Decode(&struct{}{}) != io.EOF {
		return ErrDenied
	}
	return nil
}

func (r Relay) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "application/json")
	if (r.Registry == nil && r.Store == nil) || req.Method != http.MethodPost || req.TLS == nil || len(req.TLS.VerifiedChains) == 0 ||
		len(req.TLS.VerifiedChains[0]) == 0 || req.URL.RawQuery != "" || req.URL.ForceQuery {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	leaf := req.TLS.VerifiedChains[0][0]
	peer := sha256.Sum256(leaf.Raw)
	key, ok := leaf.PublicKey.(ed25519.PublicKey)
	if r.Registry != nil && (!ok || leaf.IsCA || !time.Now().Before(leaf.NotAfter)) {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	switch req.URL.EscapedPath() {
	case reconcilePath:
		var batch []Record
		if r.Registry == nil || !key.Equal(r.Registry.authority.WriterTLS) || decodeLimited(req.Body, &batch, maxReconcileWire) != nil {
			break
		}
		head, err := r.Registry.reconcile(key, batch)
		if err != nil {
			break
		}
		json.NewEncoder(w).Encode(head)
		return
	case rosterPath:
		var row SignedRoster
		if r.Registry == nil || !key.Equal(r.Registry.authority.WriterTLS) || decodeMessage(req.Body, &row) != nil {
			break
		}
		head, err := r.Registry.Update(key, row)
		if err != nil {
			break
		}
		json.NewEncoder(w).Encode(head)
		return
	case publishPath:
		var row Record
		if r.Registry != nil && !key.Equal(r.Registry.authority.WriterTLS) || r.Registry == nil && peer != r.Writer || decodeMessage(req.Body, &row) != nil {
			break
		}
		var checkpoint Checkpoint
		var err error
		if r.Registry != nil {
			checkpoint, err = r.Registry.publish(key, row)
		} else {
			checkpoint, err = r.Store.Publish(row)
		}
		if err != nil {
			break
		}
		json.NewEncoder(w).Encode(checkpoint)
		return
	case currentPath:
		var ref Reference
		if decodeMessage(req.Body, &ref) != nil {
			break
		}
		var head Checkpoint
		var row Record
		var err error
		if r.Registry != nil {
			head, row, err = r.Registry.fetch(key, ref)
		} else if r.Lookup != nil {
			device, allowed := r.Lookup(peer)
			if !allowed {
				break
			}
			head, row, err = r.Store.Read(ref, device)
		} else {
			break
		}
		if err != nil {
			break
		}
		json.NewEncoder(w).Encode(publication{Head: head, Record: row})
		return
	}
	w.WriteHeader(http.StatusForbidden)
}

// Client requires a dedicated trust store, a client identity and a fixed
// HTTPS origin. Relay transport never uses coordinator synchronization keys.
type Client struct {
	origin string
	http   *http.Client
}

func Connect(origin string, config *tls.Config) (*Client, error) {
	u, err := url.Parse(origin)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.Path != "" || u.User != nil ||
		u.RawQuery != "" || u.Fragment != "" || u.ForceQuery || config == nil || config.InsecureSkipVerify ||
		config.RootCAs == nil || len(config.Certificates) != 1 || (config.ServerName != "" && config.ServerName != u.Hostname()) {
		return nil, ErrDenied
	}
	secure := config.Clone()
	secure.MinVersion = tls.VersionTLS13
	transport := &http.Transport{TLSClientConfig: secure, Proxy: proxy, DisableKeepAlives: true}
	client := &http.Client{Transport: transport, Timeout: 8 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	return &Client{origin: origin, http: client}, nil
}

func (c *Client) post(ctx context.Context, path string, input, output any) error {
	limit := maxWire
	if path == reconcilePath {
		limit = maxReconcileWire
	}
	data, err := json.Marshal(input)
	if err != nil || len(data) > limit {
		return ErrDenied
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.origin+path, bytes.NewReader(data))
	if err != nil {
		return ErrDenied
	}
	req.Header.Set("Content-Type", "application/json")
	route, err := proxy(req)
	if err != nil {
		return ErrRelayProxy
	}
	response, err := c.http.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if route != nil {
			return ErrRelayProxy
		}
		return ErrRelayTransport
	}
	defer response.Body.Close()
	if response.StatusCode == http.StatusForbidden {
		return ErrRelayDenied
	}
	if response.StatusCode != http.StatusOK || decodeMessage(response.Body, output) != nil {
		return ErrRelayProtocol
	}
	return nil
}

func (c *Client) Publish(ctx context.Context, row Record) (Checkpoint, error) {
	var head Checkpoint
	err := c.post(ctx, publishPath, row, &head)
	return head, err
}

func (c *Client) UpdateRoster(ctx context.Context, row SignedRoster) (DirectoryHead, error) {
	var head DirectoryHead
	if err := c.post(ctx, rosterPath, row, &head); err != nil {
		return DirectoryHead{}, err
	}
	if head != row.Head() {
		return DirectoryHead{}, ErrRelayProtocol
	}
	return head, nil
}

// Fetch returns encrypted data. Before use, require the signed permit's head
// and a fresh host-side check of the task binding.
func (c *Client) Fetch(ctx context.Context, ref Reference) (Checkpoint, Record, error) {
	var item publication
	err := c.post(ctx, currentPath, ref, &item)
	if err != nil {
		return Checkpoint{}, Record{}, err
	}
	if item.Head.Reference != ref || item.Record.Manifest.Reference != ref {
		return Checkpoint{}, Record{}, ErrRelayProtocol
	}
	return item.Head, item.Record, nil
}
