package credentialvault

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"os"
	"path/filepath"
	"testing"

	"filippo.io/age"
	bolt "go.etcd.io/bbolt"
)

func enrollDevice(t *testing.T, vault ID, auth, registrar ed25519.PrivateKey, identity *age.HybridIdentity) Enrollment {
	t.Helper()
	d := Device{Vault: vault, Authentication: auth.Public().(ed25519.PublicKey), Recipient: identity.Recipient().String()}
	pending, challenge, err := BeginPairing(d, d.Fingerprint())
	requireOK(t, err)
	proof, err := ProvePairing(challenge, vault, auth, identity)
	requireOK(t, err)
	member, err := pending.Approve(proof, registrar)
	requireOK(t, err)
	return member
}

func TestPersistentRoster(t *testing.T) {
	ref := start()
	dir := t.TempDir()
	file := filepath.Join(dir, "relay.db")
	root, offline := signingKeys(t)
	publisher, sign := signingKeys(t)
	manager, _ := signingKeys(t)
	registrar, admin := signingKeys(t)
	keyB, authB := signingKeys(t)
	keyC, authC := signingKeys(t)
	a, b, c, recovery := device(t), device(t), device(t), device(t)
	authority := Authority{Vault: ref.Vault, Publisher: publisher, WriterTLS: manager, Registrar: registrar,
		Writer: Fingerprint(a.Recipient()), Recovery: Fingerprint(recovery.Recipient())}
	delegation, err := Delegate(authority, offline)
	requireOK(t, err)
	initial, err := delegation.Initial(root)
	requireOK(t, err)
	_, err = delegation.Initial(keyB)
	requireDenied(t, err)
	mixed := authority
	mixed.WriterTLS = registrar
	_, err = Delegate(mixed, offline)
	requireDenied(t, err)
	relay, err := OpenRegistry(file, root, delegation, initial)
	requireOK(t, err)
	defer func() {
		if relay != nil {
			relay.Close()
		}
	}()
	first := enrollDevice(t, ref.Vault, authB, admin, b)
	second := enrollDevice(t, ref.Vault, authC, admin, c)
	roster := func(head DirectoryHead, members ...Enrollment) SignedRoster {
		row, err := SignRoster(Roster{head, members}, admin)
		requireOK(t, err)
		return row
	}
	add := roster(initial, first)
	_, err = relay.Update(keyB, add)
	requireDenied(t, err)
	_, err = relay.Update(manager, roster(initial, first, first))
	requireDenied(t, err)
	broken := roster(initial, second)
	broken.Signature[0] ^= 1
	_, err = relay.Update(manager, broken)
	requireDenied(t, err)
	h1, err := relay.Update(manager, add)
	requireOK(t, err)
	_, err = relay.Update(manager, add)
	requireOK(t, err)
	_, err = relay.Update(manager, roster(initial, second))
	requireDenied(t, err)
	bad := h1
	bad.Version++
	_, err = relay.Update(manager, roster(bad, second))
	requireDenied(t, err)
	wrongKey := enrollDevice(t, ref.Vault, authB, admin, c)
	_, err = relay.Update(manager, roster(h1, wrongKey))
	requireDenied(t, err)
	wrongRecipient := enrollDevice(t, ref.Vault, authC, admin, b)
	_, err = relay.Update(manager, roster(h1, wrongRecipient))
	requireDenied(t, err)
	seal := func(head Checkpoint, who *age.HybridIdentity) Record {
		row, err := Seal(head, sign, a.Recipient(), recovery.Recipient(), []*age.HybridRecipient{who.Recipient()}, Value{Kind: "api", Target: randomID(), Secret: []byte(rand.Text())})
		requireOK(t, err)
		return row
	}
	_, err = relay.publish(manager, seal(ref, c))
	requireDenied(t, err)
	record := seal(ref, b)
	_, err = relay.publish(keyB, record)
	requireDenied(t, err)
	receipt, err := relay.publish(manager, record)
	requireOK(t, err)
	_, _, err = relay.fetch(keyB, ref.Reference)
	requireOK(t, err)
	_, _, err = relay.fetch(keyC, ref.Reference)
	requireDenied(t, err)
	requireOK(t, relay.Close())
	old, err := os.ReadFile(file)
	requireOK(t, err)
	relay, err = OpenRegistry(file, root, delegation, h1)
	requireOK(t, err)
	h2, err := relay.Update(manager, roster(h1, second))
	requireOK(t, err)
	replayed, err := relay.publish(manager, record)
	requireOK(t, err)
	if replayed != receipt {
		t.Fatal("lost acknowledgment after revocation")
	}
	_, _, err = relay.fetch(keyB, ref.Reference)
	requireDenied(t, err)
	_, err = relay.publish(manager, seal(receipt, b))
	requireDenied(t, err)
	replacement := seal(receipt, c)
	newHead, err := relay.publish(manager, replacement)
	requireOK(t, err)
	workerFile := filepath.Join(dir, "worker.db")
	cache, err := OpenJournal(workerFile, ref.Vault, publisher)
	requireOK(t, err)
	requireOK(t, cache.Observe(receipt, record))
	requireOK(t, cache.Observe(newHead, replacement))
	requireOK(t, cache.Close())
	cache, err = OpenJournal(workerFile, ref.Vault, publisher)
	requireOK(t, err)
	defer cache.Close()
	requireDenied(t, cache.Observe(receipt, record))
	requireDenied(t, cache.Observe(newHead, record))
	requireOK(t, cache.Observe(newHead, replacement))
	removed, err := Delete(newHead, sign)
	requireOK(t, err)
	deleted, err := Advance(newHead, removed, publisher)
	requireOK(t, err)
	requireOK(t, cache.Observe(deleted, removed))
	requireDenied(t, cache.Observe(newHead, replacement))
	requireOK(t, relay.Close())
	relay, err = OpenRegistry(file, root, delegation, h2)
	requireOK(t, err)
	if relay.Head() != h2 {
		t.Fatal("roster lost")
	}
	for _, row := range []SignedRoster{add, roster(h2, first), roster(h2, wrongKey), roster(h2, wrongRecipient)} {
		_, err = relay.Update(manager, row)
		requireDenied(t, err)
	}
	got, _, err := relay.fetch(keyC, ref.Reference)
	requireOK(t, err)
	if got != newHead {
		t.Fatal("publication lost")
	}
	_, _, err = relay.fetch(keyB, ref.Reference)
	requireDenied(t, err)
	requireOK(t, relay.Close())
	relay = nil
	point := RecoveryPoint{Directory: h2, Inventory: inventory([]Record{replacement})}
	audit, err := AuditRelay(file, root, delegation, point)
	requireOK(t, err)
	if audit.HighestRevision != newHead.Revision || audit.HighestGeneration != newHead.Generation ||
		audit.Frozen || audit.Live != 1 || audit.Deleted != 0 || audit.Devices != 1 {
		t.Fatal("incorrect receiver audit")
	}
	original, err := os.ReadFile(file)
	requireOK(t, err)
	for name, mutate := range map[string]func(*bolt.Tx) error{
		"extra-bucket": func(tx *bolt.Tx) error {
			_, err := tx.CreateBucket([]byte("worker"))
			return err
		},
		"unexpected-metadata": func(tx *bolt.Tx) error {
			return tx.Bucket([]byte("identity-v1")).Put([]byte("label"), []byte("unexpected"))
		},
		"outbox": func(tx *bolt.Tx) error {
			return tx.Bucket(outbox).Put([]byte("writer"), []byte("unexpected"))
		},
		"extra-property": func(tx *bolt.Tx) error {
			b := tx.Bucket(heads)
			k, v := b.Cursor().First()
			return b.Put(k, bytes.Replace(v, []byte("{"), []byte(`{"label":"unexpected",`), 1))
		},
		"duplicate-property": func(tx *bolt.Tx) error {
			b := tx.Bucket(rosterBucket)
			k, v := b.Cursor().First()
			return b.Put(k, bytes.Replace(v, []byte("{"), []byte(`{"Signature":null,`), 1))
		},
	} {
		copyPath := filepath.Join(dir, name+".db")
		requireOK(t, os.WriteFile(copyPath, original, 0600))
		copyDB, err := bolt.Open(copyPath, 0600, nil)
		requireOK(t, err)
		requireOK(t, copyDB.Update(mutate))
		requireOK(t, copyDB.Close())
		_, err = AuditRelay(copyPath, root, delegation, point)
		requireDenied(t, err)
	}
	snapshot := filepath.Join(dir, "stale.db")
	requireOK(t, os.WriteFile(snapshot, old, 0600))
	_, err = OpenRegistry(snapshot, root, delegation, h2)
	requireDenied(t, err)
	db, err := bolt.Open(file, 0600, nil)
	requireOK(t, err)
	requireOK(t, db.Update(func(tx *bolt.Tx) error {
		bucket := tx.Bucket(rosterBucket)
		k, _ := bucket.Cursor().First()
		return bucket.Delete(k)
	}))
	requireOK(t, db.Close())
	_, err = OpenRegistry(file, root, delegation, initial)
	requireDenied(t, err)
}
