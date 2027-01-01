package credentialvault

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"filippo.io/age"
)

func TestRemoveReadersAndVerifyRotation(t *testing.T) {
	dir := t.TempDir()
	pub, signer := signingKeys(t)
	root, offline := signingKeys(t)
	registrar, admin := signingKeys(t)
	clientRoot, clientSigner := signingKeys(t)
	issuerCA := &x509.Certificate{SerialNumber: big.NewInt(1), IsCA: true, BasicConstraintsValid: true, NotBefore: time.Now().Add(-time.Minute), NotAfter: time.Now().Add(time.Hour), KeyUsage: x509.KeyUsageCertSign}
	der, err := x509.CreateCertificate(rand.Reader, issuerCA, issuerCA, clientRoot, clientSigner)
	requireOK(t, err)
	ca, err := x509.ParseCertificate(der)
	requireOK(t, err)
	cert, _ := clientCertificate(t, ca, clientSigner)
	manager := cert.PrivateKey.(ed25519.PrivateKey).Public().(ed25519.PublicKey)
	approval, issuer := signingKeys(t)
	keyB, authB := signingKeys(t)
	keyC, authC := signingKeys(t)
	writer, backup, b, c := device(t), device(t), device(t), device(t)
	initial := start()
	a := Authority{Vault: initial.Vault, Publisher: pub, Registrar: registrar, WriterTLS: manager,
		Writer: Fingerprint(writer.Recipient()), Recovery: Fingerprint(backup.Recipient())}
	delegation, err := Delegate(a, offline)
	requireOK(t, err)
	floor, err := delegation.Initial(root)
	requireOK(t, err)
	relay, err := OpenRegistry(filepath.Join(dir, "receiver.db"), root, delegation, floor)
	requireOK(t, err)
	defer relay.Close()
	listener := httptest.NewUnstartedServer(Relay{Registry: relay})
	pool := x509.NewCertPool()
	pool.AddCert(ca)
	listener.TLS = &tls.Config{MinVersion: tls.VersionTLS13, ClientAuth: tls.RequireAndVerifyClientCert, ClientCAs: pool}
	listener.StartTLS()
	defer listener.Close()
	trust := x509.NewCertPool()
	trust.AddCert(listener.Certificate())
	client, err := Connect(listener.URL, &tls.Config{RootCAs: trust, Certificates: []tls.Certificate{cert}})
	requireOK(t, err)
	first := enrollDevice(t, a.Vault, authB, admin, b)
	second := enrollDevice(t, a.Vault, authC, admin, c)
	before, err := SignRoster(Roster{floor, []Enrollment{first, second}}, admin)
	requireOK(t, err)
	active, err := relay.Update(manager, before)
	requireOK(t, err)
	after, err := SignRoster(Roster{active, []Enrollment{second}}, admin)
	requireOK(t, err)
	path := filepath.Join(dir, "publisher.db")
	local, err := OpenJournal(path, a.Vault, pub)
	requireOK(t, err)
	defer func() { local.Close() }()
	keys := WriterKeys{signer, writer, backup.Recipient(), registrar}
	old, fresh := rand.Text(), rand.Text()
	target := randomID()
	seal := func(head Checkpoint, secret string, readers ...*age.HybridIdentity) Record {
		var recipients []*age.HybridRecipient
		for _, reader := range readers {
			recipients = append(recipients, reader.Recipient())
		}
		row, err := Seal(head, signer, writer.Recipient(), backup.Recipient(), recipients, Value{Kind: "api", Target: target, Secret: []byte(secret)})
		requireOK(t, err)
		return row
	}
	newEntry := func() Checkpoint { return Checkpoint{Reference: Reference{Vault: a.Vault, Entry: randomID()}} }
	original := seal(initial, old, b, c)
	firstHead, err := local.Commit(original)
	requireOK(t, err)
	onlyC, err := local.Commit(seal(newEntry(), rand.Text(), c))
	requireOK(t, err)
	publish := func(row Record) (Checkpoint, error) { return relay.publish(manager, row) }
	requireOK(t, local.Flush(publish))
	// This entry has never reached the receiver when the owner revokes B.
	onlyB, err := local.Commit(seal(newEntry(), rand.Text(), b))
	requireOK(t, err)
	update := func(row SignedRoster) (DirectoryHead, error) { return client.UpdateRoster(context.Background(), row) }
	// Losing the receipt must leave B blocked before new ciphertext exists.
	_, err = local.RemoveReaders(keys, before, after, func(row SignedRoster) (DirectoryHead, error) {
		_, err := update(row)
		requireOK(t, err)
		return DirectoryHead{}, ErrRelayTransport
	})
	if !errors.Is(err, ErrRelayTransport) {
		t.Fatal("unexpected restriction response")
	}
	_, _, err = relay.fetch(keyB, initial.Reference)
	requireDenied(t, err)
	stillOld, _, err := relay.fetch(keyC, initial.Reference)
	requireOK(t, err)
	if stillOld != firstHead {
		t.Fatal("changed the record before the restriction was acknowledged")
	}
	confirmed, err := local.RemoveReaders(keys, before, after, update)
	requireOK(t, err)
	if confirmed != after.Head() {
		t.Fatal("incorrect directory receipt")
	}
	_, err = local.RemoveReaders(keys, before, after, update)
	requireOK(t, err)
	tasks, err := local.Rotations()
	requireOK(t, err)
	if len(tasks) != 2 {
		t.Fatal("lost or duplicated a rotation task")
	}
	for _, task := range tasks {
		if task.RevokedAt != confirmed || task.Reencrypted.Revision != 2 || task.Verified != (Checkpoint{}) {
			t.Fatal("incorrect rotation state")
		}
	}
	requireDenied(t, local.Flush(publish))
	err = local.flush(publish, func(rows []Record) (Checkpoint, error) {
		if len(rows) != 2 || rows[0].Manifest.Entry != onlyB.Entry {
			t.Fatal("wrong offline batch")
		}
		_, err := relay.reconcile(keyB, rows)
		requireDenied(t, err)
		_, err = relay.reconcile(manager, []Record{rows[0], original})
		requireDenied(t, err)
		_, err = relay.reconcile(manager, rows)
		requireOK(t, err)
		return Checkpoint{}, ErrRelayTransport
	})
	if !errors.Is(err, ErrRelayTransport) {
		t.Fatal("expected lost batch receipt")
	}
	requireOK(t, client.Sync(context.Background(), local))
	requireOK(t, client.Sync(context.Background(), local))
	_, err = local.RecoveryPoint(confirmed)
	requireOK(t, err)
	h, _, err := relay.fetch(keyC, initial.Reference)
	requireOK(t, err)
	if h.Revision != 2 || h.Generation != 2 {
		t.Fatal("failed to rekey affected record")
	}
	unchanged, _, err := relay.fetch(keyC, onlyC.Reference)
	requireOK(t, err)
	if unchanged != onlyC {
		t.Fatal("changed unrelated record")
	}
	_, _, err = relay.fetch(keyC, onlyB.Reference)
	requireDenied(t, err)
	_, err = local.Commit(seal(h, old, b, c))
	requireDenied(t, err)
	_, err = local.Commit(seal(h, fresh, c))
	if !errors.Is(err, ErrReview) {
		t.Fatal("ordinary write bypassed pending source verification")
	}
	h, err = local.Reencrypt(h, signer, writer, backup.Recipient(), []*age.HybridRecipient{c.Recipient()})
	requireOK(t, err)
	requireOK(t, client.Sync(context.Background(), local))
	retained, err := openCurrent(firstHead, original, pub, b)
	requireOK(t, err)
	if string(retained.Secret) != old {
		t.Fatal("lost old ciphertext fixture")
	}
	clear(retained.Secret)

	var switched atomic.Bool
	var calls atomic.Int32
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		expected := old
		if switched.Load() {
			expected = fresh
		}
		if r.Header.Get("Authorization") != "Bearer "+expected {
			w.WriteHeader(401)
			return
		}
		w.WriteHeader(200)
		w.Write([]byte(expected))
	}))
	defer server.Close()
	roots := x509.NewCertPool()
	roots.AddCert(server.Certificate())
	url := server.URL + "/health"
	binding := Binding{Device: a.Writer, Target: target, Session: randomID(), Owner: randomID(), Bot: randomID(), Project: randomID(), Assignment: randomID(), Task: randomID()}
	executor := &Executor{Identity: writer, RecordSigner: pub, ApprovalSigner: approval, Roots: roots, Targets: map[ID]string{target: url}, Receipts: t.TempDir(),
		Current: func(ctx context.Context, actual Binding, ref Reference) (Checkpoint, Record, error) {
			if actual != binding || ctx.Err() != nil || relay.Head() != confirmed {
				return Checkpoint{}, Record{}, ErrDenied
			}
			return local.Read(ref, a.Writer)
		}}
	replacement := seal(h, fresh, c)
	next, err := Advance(h, replacement, pub)
	requireOK(t, err)
	issue := func() SignedPermit {
		p := Permit{Binding: binding, Request: randomID(), Head: h, Issued: time.Now().Unix(), Expires: time.Now().Unix() + 120}
		s, err := ApproveRotation(p, next, url, issuer)
		requireOK(t, err)
		return s
	}
	ctx := context.Background()
	proof := issue()
	_, err = local.VerifyRotation(ctx, executor, binding, proof, seal(h, fresh, c))
	requireDenied(t, err)
	failed, err := local.VerifyRotation(ctx, executor, binding, proof, replacement)
	requireOK(t, err)
	if failed.Result != "retry" || calls.Load() != 1 {
		t.Fatal("old credential still works")
	}
	requireOK(t, local.Close())
	local, err = OpenJournal(path, a.Vault, pub)
	requireOK(t, err)
	got, err := local.RotationResult(proof.Permit.Request)
	requireOK(t, err)
	if got != failed {
		t.Fatal("missing failure receipt after restart")
	}
	_, err = local.VerifyRotation(ctx, executor, binding, proof, replacement)
	requireDenied(t, err)
	switched.Store(true)
	confirmedProof := issue()
	success, err := local.VerifyRotation(ctx, executor, binding, confirmedProof, replacement)
	requireOK(t, err)
	if calls.Load() != 3 || success.Result != "verified" || success.Candidate != next {
		t.Fatal("source rotation was not verified")
	}
	_, err = local.RecoveryPoint(confirmed)
	requireDenied(t, err)
	requireOK(t, local.Flush(publish))
	latest, encrypted, err := relay.fetch(keyC, initial.Reference)
	requireOK(t, err)
	if latest != next {
		t.Fatal("new ciphertext missing")
	}
	opened, err := openCurrent(latest, encrypted, pub, c)
	requireOK(t, err)
	if string(opened.Secret) != fresh {
		t.Fatal("new value unavailable to C")
	}
	clear(opened.Secret)
	_, _, err = relay.fetch(keyB, initial.Reference)
	requireDenied(t, err)
	tasks, err = local.Rotations()
	requireOK(t, err)
	var done int
	for _, task := range tasks {
		if task.Verified == next {
			done++
		}
	}
	if done != 1 || len(tasks) != 2 {
		t.Fatal("unrelated task cleared")
	}
	requireOK(t, local.Close())
	raw, err := os.ReadFile(path)
	requireOK(t, err)
	if bytes.Contains(raw, []byte(old)) || bytes.Contains(raw, []byte(fresh)) {
		t.Fatal("plaintext in rotation history")
	}
}
