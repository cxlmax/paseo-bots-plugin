package credentialvault

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"filippo.io/age"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func clientCertificate(t *testing.T, ca *x509.Certificate, root ed25519.PrivateKey) (tls.Certificate, Digest) {
	t.Helper()
	pub, priv := signingKeys(t)
	serial := randomID()
	template := &x509.Certificate{SerialNumber: new(big.Int).SetBytes(serial[:]), NotBefore: time.Now().Add(-time.Minute),
		NotAfter: time.Now().Add(time.Hour), KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth}}
	der, err := x509.CreateCertificate(rand.Reader, template, ca, pub, root)
	requireOK(t, err)
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: priv}, sha256.Sum256(der)
}

func TestAuthenticatedRelay(t *testing.T) {
	dir := t.TempDir()
	pub, priv := signingKeys(t)
	startPoint := start()
	ref := startPoint.Reference
	a, b, c, r := device(t), device(t), device(t), device(t)
	writerPath, relayPath := filepath.Join(dir, "writer.db"), filepath.Join(dir, "relay.db")
	open := func(path string) *Journal {
		db, err := OpenJournal(path, ref.Vault, pub)
		requireOK(t, err)
		return db
	}
	local, remote := open(writerPath), open(relayPath)
	defer func() { local.Close(); remote.Close() }()
	root, rootKey := signingKeys(t)
	issuer := &x509.Certificate{SerialNumber: big.NewInt(1), IsCA: true, BasicConstraintsValid: true, NotBefore: time.Now().Add(-time.Minute), NotAfter: time.Now().Add(time.Hour), KeyUsage: x509.KeyUsageCertSign}
	encoded, err := x509.CreateCertificate(rand.Reader, issuer, issuer, root, rootKey)
	requireOK(t, err)
	ca, err := x509.ParseCertificate(encoded)
	requireOK(t, err)
	clients := x509.NewCertPool()
	clients.AddCert(ca)
	manager, managerID := clientCertificate(t, ca, rootKey)
	windows, windowsID := clientCertificate(t, ca, rootKey)
	linux, linuxID := clientCertificate(t, ca, rootKey)
	unknown, _ := clientCertificate(t, ca, rootKey)
	var revoked atomic.Bool
	relay := &Relay{Store: remote, Writer: managerID, Lookup: func(peer Digest) (Digest, bool) {
		switch peer {
		case windowsID:
			return Fingerprint(b.Recipient()), !revoked.Load()
		case linuxID:
			return Fingerprint(c.Recipient()), true
		default:
			return Digest{}, false
		}
	}}
	server := httptest.NewUnstartedServer(relay)
	server.TLS = &tls.Config{MinVersion: tls.VersionTLS13, ClientAuth: tls.RequireAndVerifyClientCert, ClientCAs: clients}
	server.StartTLS()
	defer server.Close()
	trust := x509.NewCertPool()
	trust.AddCert(server.Certificate())
	connect := func(cert tls.Certificate) *Client {
		client, err := Connect(server.URL, &tls.Config{RootCAs: trust, Certificates: []tls.Certificate{cert}})
		requireOK(t, err)
		return client
	}
	writer, first, second, outsider := connect(manager), connect(windows), connect(linux), connect(unknown)
	ctx := context.Background()
	publish := func(row Record) (Checkpoint, error) { return writer.Publish(ctx, row) }
	secret := rand.Text()
	value := Value{Kind: "api", Target: randomID(), Secret: []byte(secret)}
	row, err := Seal(startPoint, priv, a.Recipient(), r.Recipient(), []*age.HybridRecipient{b.Recipient()}, value)
	requireOK(t, err)
	head, err := local.Commit(row)
	requireOK(t, err)
	_, err = first.Publish(ctx, row)
	requireDenied(t, err)
	err = local.Flush(func(row Record) (Checkpoint, error) {
		_, err := publish(row)
		requireOK(t, err)
		return Checkpoint{}, ErrDenied
	})
	requireDenied(t, err)
	requireOK(t, local.Close())
	local = open(writerPath)
	requireOK(t, local.Flush(publish))
	requireOK(t, local.Flush(func(Record) (Checkpoint, error) { t.Fatal("unexpected duplicate"); return Checkpoint{}, ErrDenied }))
	got, record, err := first.Fetch(ctx, ref)
	requireOK(t, err)
	if got != head {
		t.Fatal("divergent head")
	}
	_, err = openCurrent(got, record, pub, b)
	requireOK(t, err)
	for _, reader := range []*Client{second, outsider} {
		_, _, err = reader.Fetch(ctx, ref)
		requireDenied(t, err)
	}
	revoked.Store(true)
	_, _, err = first.Fetch(ctx, ref)
	if !errors.Is(err, ErrRelayDenied) || !errors.Is(err, ErrDenied) {
		t.Fatal("missing authenticated refusal")
	}
	update, err := Seal(head, priv, a.Recipient(), r.Recipient(), []*age.HybridRecipient{c.Recipient()}, value)
	requireOK(t, err)
	next, err := local.Commit(update)
	requireOK(t, err)
	requireOK(t, local.Flush(publish))
	revoked.Store(false)
	_, _, err = first.Fetch(ctx, ref)
	requireDenied(t, err)
	_, err = writer.Publish(ctx, row)
	requireDenied(t, err)
	fresh, _, err := second.Fetch(ctx, ref)
	requireOK(t, err)
	if fresh != next {
		t.Fatal("missing rotated head")
	}
	tombstone, err := Delete(next, priv)
	requireOK(t, err)
	_, err = local.Commit(tombstone)
	requireOK(t, err)
	requireOK(t, local.Flush(publish))
	_, _, err = second.Fetch(ctx, ref)
	requireDenied(t, err)
	server.Close()
	_, _, err = second.Fetch(ctx, ref)
	if !errors.Is(err, ErrRelayTransport) || errors.Is(err, ErrRelayDenied) {
		t.Fatal("unavailable relay counted as a revocation")
	}
	requireOK(t, remote.Close())
	remote = open(relayPath)
	_, err = remote.Publish(update)
	requireDenied(t, err)
	for _, filename := range []string{writerPath, relayPath} {
		raw, err := os.ReadFile(filename)
		requireOK(t, err)
		for _, needle := range []string{secret, base64.StdEncoding.EncodeToString(value.Secret), hex.EncodeToString(value.Secret)} {
			if bytes.Contains(raw, []byte(needle)) {
				t.Fatal("leak in encrypted journal")
			}
		}
	}
}

func TestRelayRejectingProxy(t *testing.T) {
	for _, key := range []string{"HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "all_proxy", "no_proxy"} {
		t.Setenv(key, "")
	}
	var connects atomic.Int32
	proxyServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if req.Method == http.MethodConnect {
			connects.Add(1)
		}
		w.WriteHeader(http.StatusForbidden)
	}))
	defer proxyServer.Close()
	t.Setenv("ALL_PROXY", proxyServer.URL)
	client, err := Connect("https://relay.invalid", &tls.Config{RootCAs: x509.NewCertPool(), Certificates: []tls.Certificate{{}}})
	requireOK(t, err)
	_, _, err = client.Fetch(context.Background(), start().Reference)
	if !errors.Is(err, ErrRelayProxy) || connects.Load() != 1 {
		t.Fatal("proxy rejection misclassified")
	}
	t.Setenv("NO_PROXY", "relay.invalid")
	req, err := http.NewRequest("POST", client.origin+currentPath, nil)
	requireOK(t, err)
	selected, err := client.http.Transport.(*http.Transport).Proxy(req)
	requireOK(t, err)
	if selected != nil {
		t.Fatal("missing explicit exclusion")
	}
}

func TestConcurrentEdit(t *testing.T) {
	pub, priv := signingKeys(t)
	a, r := device(t), device(t)
	initial := start()
	db, err := OpenJournal(filepath.Join(t.TempDir(), "writer.db"), initial.Vault, pub)
	requireOK(t, err)
	defer db.Close()
	var group sync.WaitGroup
	var committed atomic.Int32
	for range 4 {
		row, err := Seal(initial, priv, a.Recipient(), r.Recipient(), nil, Value{Kind: "api", Target: randomID(), Secret: []byte(rand.Text())})
		requireOK(t, err)
		group.Go(func() {
			if _, err := db.Commit(row); err == nil {
				committed.Add(1)
			}
		})
	}
	group.Wait()
	if committed.Load() != 1 {
		t.Fatal("concurrent edits accepted")
	}
}
