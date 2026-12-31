package credentialvault

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"filippo.io/age"
)

func randomID() (id ID) { rand.Read(id[:]); return }
func device(t *testing.T) *age.HybridIdentity {
	t.Helper()
	d, err := age.GenerateHybridIdentity()
	if err != nil {
		t.Fatal(err)
	}
	return d
}

func signingKeys(t *testing.T) (ed25519.PublicKey, ed25519.PrivateKey) {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return pub, priv
}

func requireOK(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func requireDenied(t *testing.T, err error) {
	t.Helper()
	if err == nil {
		t.Fatal("unexpected authorization")
	}
}

func start() Checkpoint {
	return Checkpoint{Reference: Reference{Vault: randomID(), Entry: randomID()}}
}

func TestRecordHistory(t *testing.T) {
	a, b, c, recovery := device(t), device(t), device(t), device(t)
	pub, priv := signingKeys(t)
	wrong, _ := signingKeys(t)
	for _, kind := range []string{"login", "api", "ssh", "database"} {
		t.Run(kind, func(t *testing.T) {
			initial := start()
			value := Value{Kind: kind, Target: randomID(), Account: "测试 甲 / 🍃", Secret: []byte("随机多行\n" + rand.Text())}
			if kind == "ssh" {
				_, value.Secret = signingKeys(t)
			}
			record, err := Seal(initial, priv, a.Recipient(), recovery.Recipient(), []*age.HybridRecipient{b.Recipient()}, value)
			requireOK(t, err)
			head, err := Advance(initial, record, pub)
			requireOK(t, err)
			duplicate, err := Advance(head, record, pub)
			requireOK(t, err)
			if duplicate != head {
				t.Fatal("lost receipt created another revision")
			}
			for _, identity := range []*age.HybridIdentity{a, b, recovery} {
				opened, err := openCurrent(head, record, pub, identity)
				requireOK(t, err)
				if !bytes.Equal(opened.Secret, value.Secret) || opened.Account != value.Account {
					t.Fatal("payload mismatch")
				}
				clear(opened.Secret)
			}
			_, err = openCurrent(head, record, pub, c)
			requireDenied(t, err)
			_, err = age.Decrypt(bytes.NewReader(record.Ciphertext), c)
			requireDenied(t, err)
			encoded, err := json.Marshal(record)
			requireOK(t, err)
			for _, needle := range [][]byte{value.Secret, []byte(value.Account), []byte(base64.StdEncoding.EncodeToString(value.Secret)), []byte(hex.EncodeToString(value.Secret))} {
				if bytes.Contains(encoded, needle) {
					t.Fatal("plaintext marker in relay record")
				}
			}
			_, err = Advance(start(), record, pub)
			requireDenied(t, err)
			_, err = Advance(initial, record, wrong)
			requireDenied(t, err)
			altered := record
			altered.Manifest.Deleted = true
			_, err = Advance(initial, altered, pub)
			requireDenied(t, err)
			damaged := bytes.Clone(record.Ciphertext)
			damaged[len(damaged)-1] ^= 1
			for _, body := range [][]byte{damaged, record.Ciphertext[:len(damaged)-1]} {
				forged := sign(record.Manifest.Header, body, priv)
				broken, err := Advance(initial, forged, pub)
				requireOK(t, err)
				_, err = openCurrent(broken, forged, pub, a)
				requireDenied(t, err)
			}
			conflict, err := Seal(initial, priv, a.Recipient(), recovery.Recipient(), nil, value)
			requireOK(t, err)
			_, err = Advance(head, conflict, pub)
			requireDenied(t, err)
			revised, err := Seal(head, priv, a.Recipient(), recovery.Recipient(), []*age.HybridRecipient{c.Recipient()}, value)
			requireOK(t, err)
			_, err = Advance(initial, revised, pub)
			requireDenied(t, err)
			current, err := Advance(head, revised, pub)
			requireOK(t, err)
			_, err = Advance(current, record, pub)
			requireDenied(t, err)
			_, err = openCurrent(current, revised, pub, b)
			requireDenied(t, err)
			_, err = age.Decrypt(bytes.NewReader(revised.Ciphertext), b)
			requireDenied(t, err)
			// Independent recovery checks the complete signed chain in a clean directory.
			dir := t.TempDir()
			restored := initial
			for i, row := range []Record{record, revised} {
				raw, err := json.Marshal(row)
				requireOK(t, err)
				file := filepath.Join(dir, []string{"first", "second"}[i])
				requireOK(t, os.WriteFile(file, raw, 0600))
				raw, err = os.ReadFile(file)
				requireOK(t, err)
				var decoded Record
				requireOK(t, json.Unmarshal(raw, &decoded))
				restored, err = Advance(restored, decoded, pub)
				requireOK(t, err)
			}
			if restored != current {
				t.Fatal("unverified recovery head")
			}
			_, err = openCurrent(restored, revised, pub, recovery)
			requireOK(t, err)
			tombstone, err := Delete(current, priv)
			requireOK(t, err)
			removed, err := Advance(current, tombstone, pub)
			requireOK(t, err)
			_, err = Advance(removed, revised, pub)
			requireDenied(t, err)
			_, err = Seal(removed, priv, a.Recipient(), recovery.Recipient(), nil, value)
			requireDenied(t, err)
		})
	}
}

func TestRecordLimits(t *testing.T) {
	_, signer := signingKeys(t)
	a, r := device(t), device(t)
	v := Value{Kind: "api", Target: randomID(), Secret: make([]byte, maxValue)}
	_, err := Seal(start(), signer, a.Recipient(), r.Recipient(), nil, v)
	requireOK(t, err)
	_, err = Seal(start(), signer, a.Recipient(), a.Recipient(), nil, v)
	requireDenied(t, err)
	for _, secret := range [][]byte{nil, make([]byte, maxValue+1)} {
		v.Secret = secret
		_, err = Seal(start(), signer, a.Recipient(), r.Recipient(), nil, v)
		requireDenied(t, err)
	}
}

func TestControlledHealth(t *testing.T) {
	a, b, c, r := device(t), device(t), device(t), device(t)
	pub, priv := signingKeys(t)
	authority, approver := signingKeys(t)
	binding := Binding{Owner: randomID(), Bot: randomID(), Project: randomID(), Session: randomID(), Task: randomID(), Assignment: randomID(), Target: randomID(), Device: Fingerprint(b.Recipient())}
	secret := rand.Text()
	value := Value{Kind: "api", Secret: []byte(secret), Target: binding.Target}
	initial := start()
	row, err := Seal(initial, priv, a.Recipient(), r.Recipient(), []*age.HybridRecipient{b.Recipient()}, value)
	requireOK(t, err)
	head, err := Advance(initial, row, pub)
	requireOK(t, err)
	var calls atomic.Int32
	var redirect atomic.Bool
	var active atomic.Value
	active.Store(secret)
	service := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		calls.Add(1)
		if req.URL.Path != "/health" || req.Method != "GET" || req.Header.Get("Authorization") != "Bearer "+active.Load().(string) {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		if redirect.Load() {
			http.Redirect(w, req, "/private", http.StatusFound)
			return
		}
		w.WriteHeader(http.StatusOK)
		io.WriteString(w, req.Header.Get("Authorization"))
	}))
	defer service.Close()
	roots := x509.NewCertPool()
	roots.AddCert(service.Certificate())
	online := true
	exec := Executor{Identity: b, RecordSigner: pub, ApprovalSigner: authority, Targets: map[ID]string{binding.Target: service.URL + "/health"},
		Receipts: t.TempDir(), Roots: roots, Current: func(ctx context.Context, info Binding, ref Reference) (Checkpoint, Record, error) {
			if !online || ctx.Err() != nil || ref != head.Reference || info != binding {
				return Checkpoint{}, Record{}, ErrDenied
			}
			return head, row, nil
		}}
	issue := func() SignedPermit {
		p := Permit{Binding: binding, Head: head, Request: randomID(), Issued: time.Now().Unix(), Expires: time.Now().Unix() + 120}
		signed, err := ApproveHealth(p, approver)
		requireOK(t, err)
		return signed
	}
	// The writer and approval keys are absent from the executor and the relay callback.
	ctx := context.Background()
	run := func(s SignedPermit, want int) {
		t.Helper()
		code, err := exec.Health(ctx, binding, s)
		if want == 0 {
			requireDenied(t, err)
		} else {
			requireOK(t, err)
		}
		if code != want {
			t.Fatalf("status %d, expected %d", code, want)
		}
	}
	once := issue()
	run(once, 200)
	restarted := exec
	_, err = restarted.Health(ctx, binding, once)
	requireDenied(t, err)
	online = false
	run(issue(), 0)
	online = true
	wrong := binding
	for _, field := range []*ID{&wrong.Bot, &wrong.Task, &wrong.Project, &wrong.Owner, &wrong.Session, &wrong.Assignment, &wrong.Target} {
		wrong = binding
		*field = randomID()
		_, err = exec.Health(ctx, wrong, issue())
		requireDenied(t, err)
	}
	exec.Identity = c
	run(issue(), 0)
	exec.Identity = b
	invalid := issue()
	invalid.Permit.Request = randomID()
	run(invalid, 0)
	expired := issue().Permit
	expired.Issued -= 240
	expired.Expires -= 240
	_, err = ApproveHealth(expired, approver)
	requireDenied(t, err)
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	_, err = exec.Health(cancelled, binding, issue())
	requireDenied(t, err)
	if calls.Load() != 1 {
		t.Fatal("denied operation reached destination")
	}
	replay := issue()
	var succeeded atomic.Int32
	var group sync.WaitGroup
	for range 6 {
		group.Go(func() {
			if code, err := exec.Health(ctx, binding, replay); err == nil && code == 200 {
				succeeded.Add(1)
			}
		})
	}
	group.Wait()
	if succeeded.Load() != 1 || calls.Load() != 2 {
		t.Fatal("duplicate external execution")
	}
	redirect.Store(true)
	run(issue(), 0)
	if calls.Load() != 3 {
		t.Fatal("redirect followed")
	}
	redirect.Store(false)
	pending := issue()
	// First re-encrypt. Then rotate at the source and verify the former value fails.
	row, err = Seal(head, priv, a.Recipient(), r.Recipient(), []*age.HybridRecipient{c.Recipient()}, value)
	requireOK(t, err)
	head, err = Advance(head, row, pub)
	requireOK(t, err)
	run(pending, 0)
	run(issue(), 0)
	binding.Device = Fingerprint(c.Recipient())
	exec.Identity = c
	run(issue(), 200)
	next := rand.Text()
	active.Store(next)
	run(issue(), 401)
	value.Secret = []byte(next)
	row, err = Seal(head, priv, a.Recipient(), r.Recipient(), []*age.HybridRecipient{c.Recipient()}, value)
	requireOK(t, err)
	head, err = Advance(head, row, pub)
	requireOK(t, err)
	run(issue(), 200)
	files, err := os.ReadDir(exec.Receipts)
	requireOK(t, err)
	for _, file := range files {
		info, err := file.Info()
		requireOK(t, err)
		if info.Size() != 0 || strings.Contains(file.Name(), secret) {
			t.Fatal("receipt contains payload")
		}
	}
}

func TestProxySelection(t *testing.T) {
	for _, key := range []string{"HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "all_proxy", "no_proxy"} {
		t.Setenv(key, "")
	}
	req, _ := http.NewRequest("GET", "https://probe.invalid/health", nil)
	for _, key := range []string{"HTTPS_PROXY", "https_proxy", "http_proxy", "ALL_PROXY", "all_proxy"} {
		t.Setenv(key, "http://proxy.invalid:8123")
		selected, err := proxy(req)
		requireOK(t, err)
		if selected == nil || selected.Host != "proxy.invalid:8123" {
			t.Fatal("proxy bypass")
		}
		t.Setenv("no_proxy", "probe.invalid")
		selected, err = proxy(req)
		requireOK(t, err)
		if selected != nil {
			t.Fatal("exclusion ignored")
		}
		t.Setenv("no_proxy", "")
		t.Setenv(key, "")
	}
	t.Setenv("HTTPS_PROXY", "not a proxy ://")
	_, err := proxy(req)
	requireDenied(t, err)
}
