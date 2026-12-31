package credentialvault

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"time"
)

// Relay maps a verified TLS leaf certificate to its enrolled age recipient.
// Its HTTP server must require and verify client certificates. Enrollments
// come from an independently approved directory, never request JSON.
type Relay struct {
	Store  *Journal
	Writer Digest
	Lookup func(Digest) (Digest, bool)
}

const publishPath = "/v1/publish"
const currentPath = "/v1/current"
const maxWire = 2 * maxEnvelope

func decodeMessage(body io.Reader, value any) error {
	data, err := io.ReadAll(io.LimitReader(body, maxWire+1))
	if err != nil || len(data) > maxWire {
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
	if r.Store == nil || req.Method != http.MethodPost || req.TLS == nil || len(req.TLS.VerifiedChains) == 0 ||
		len(req.TLS.VerifiedChains[0]) == 0 || req.URL.RawQuery != "" || req.URL.ForceQuery {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	peer := sha256.Sum256(req.TLS.VerifiedChains[0][0].Raw)
	switch req.URL.EscapedPath() {
	case publishPath:
		var row Record
		if peer != r.Writer || decodeMessage(req.Body, &row) != nil {
			break
		}
		checkpoint, err := r.Store.Publish(row)
		if err != nil {
			break
		}
		json.NewEncoder(w).Encode(checkpoint)
		return
	case currentPath:
		if r.Lookup == nil {
			break
		}
		device, allowed := r.Lookup(peer)
		var ref Reference
		if !allowed || decodeMessage(req.Body, &ref) != nil {
			break
		}
		head, row, err := r.Store.Read(ref, device)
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
	data, err := json.Marshal(input)
	if err != nil || len(data) > maxWire {
		return ErrDenied
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.origin+path, bytes.NewReader(data))
	if err != nil {
		return ErrDenied
	}
	req.Header.Set("Content-Type", "application/json")
	response, err := c.http.Do(req)
	if err != nil {
		return ErrDenied
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return ErrDenied
	}
	return decodeMessage(response.Body, output)
}

func (c *Client) Publish(ctx context.Context, row Record) (Checkpoint, error) {
	var head Checkpoint
	err := c.post(ctx, publishPath, row, &head)
	return head, err
}

// Fetch returns encrypted data. Before use, require the signed permit's head
// and a fresh host-side check of the task binding.
func (c *Client) Fetch(ctx context.Context, ref Reference) (Checkpoint, Record, error) {
	var item publication
	err := c.post(ctx, currentPath, ref, &item)
	if err != nil || item.Head.Reference != ref || item.Record.Manifest.Reference != ref {
		return Checkpoint{}, Record{}, ErrDenied
	}
	return item.Head, item.Record, nil
}
