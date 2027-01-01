package credentialvault

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"path/filepath"
	"sync"
	"testing"

	bolt "go.etcd.io/bbolt"
)

func TestLinkRecovery(t *testing.T) {
	pub, signer := signingKeys(t)
	writer, recovery := device(t), device(t)
	base := start()
	path := filepath.Join(t.TempDir(), "writer.db")
	open := func() *Journal {
		j, err := OpenJournal(path, base.Vault, pub)
		requireOK(t, err)
		return j
	}
	j := open()
	defer func() { j.Close() }()
	target := LinkTarget{Scope: "project:巡查-1", Purpose: "https_health"}
	seal := func(head Checkpoint) Record {
		row, err := Seal(head, signer, writer.Recipient(), recovery.Recipient(), nil,
			Value{Kind: "api", Target: randomID(), Secret: []byte(rand.Text())})
		requireOK(t, err)
		return row
	}
	pending := func(want int) {
		t.Helper()
		got, err := j.PendingLinks()
		requireOK(t, err)
		if got != want {
			t.Fatalf("expected %d pending links, got %d", want, got)
		}
	}
	row := seal(base)
	for _, bad := range []LinkTarget{{Scope: "personal:owner", Purpose: target.Purpose},
		{Scope: "project:../private", Purpose: target.Purpose}, {Scope: target.Scope, Purpose: "command"}} {
		_, err := j.CommitLinked(row, bad)
		requireDenied(t, err)
	}
	_, _, err := j.Read(base.Reference, Fingerprint(writer.Recipient()))
	requireDenied(t, err)
	requireOK(t, j.Flush(func(Record) (Checkpoint, error) {
		t.Fatal("transaction leaked into the relay outbox")
		return Checkpoint{}, ErrDenied
	}))
	head, err := j.CommitLinked(row, target)
	requireOK(t, err)
	_, err = j.CommitLinked(row, target)
	requireOK(t, err)
	updated := seal(head)
	for _, bad := range []LinkTarget{{Scope: "project:other", Purpose: target.Purpose},
		{Scope: target.Scope, Purpose: "ssh_status"}} {
		_, err := j.CommitLinked(updated, bad)
		requireDenied(t, err)
	}
	got, _, err := j.Read(base.Reference, Fingerprint(writer.Recipient()))
	requireOK(t, err)
	if got != head {
		t.Fatal("failed rebinding changed the ciphertext")
	}
	pending(1)
	expected := KCLink{LinkTarget: target, Ref: hex.EncodeToString(base.Entry[:]), State: "active"}
	var deliveries int
	commit := func(_ context.Context, link KCLink, seq uint64) bool {
		deliveries++
		if link != expected || seq != 1 {
			t.Fatal("unexpected projection")
		}
		return false
	}
	cancelled, cancel := context.WithCancel(t.Context())
	cancel()
	requireDenied(t, j.FlushLinks(cancelled, commit))
	if deliveries != 0 {
		t.Fatal("delivered a canceled operation")
	}
	requireDenied(t, j.FlushLinks(t.Context(), commit))
	requireOK(t, j.Close())
	j = open()
	pending(1)
	head, err = j.Commit(updated)
	requireOK(t, err)
	var sequences []uint64
	requireOK(t, j.FlushLinks(t.Context(), func(_ context.Context, link KCLink, seq uint64) bool {
		sequences = append(sequences, seq)
		if seq == 2 {
			deletion, err := Delete(head, signer)
			requireOK(t, err)
			_, err = j.Commit(deletion)
			requireOK(t, err)
		}
		if seq == 3 {
			expected.State = "revoked"
		}
		if seq != uint64(len(sequences)) || link != expected {
			t.Fatal("lost receipt or concurrent deletion changed the stream")
		}
		return true
	}))
	if len(sequences) != 3 || deliveries != 1 {
		t.Fatal("incomplete replay")
	}
	requireOK(t, j.Close())
	j = open()
	requireOK(t, j.FlushLinks(t.Context(), commit))
	pending(0)
	if deliveries != 1 {
		t.Fatal("acknowledged projection retried")
	}
	_, err = j.CommitLinked(row, target)
	requireDenied(t, err)
	// Corruption of a private link cursor must not produce a public callback.
	requireOK(t, j.db.Update(func(tx *bolt.Tx) error {
		return tx.Bucket(linkTargets).Put(base.Entry[:], []byte("{}"))
	}))
	requireDenied(t, j.FlushLinks(t.Context(), commit))
	if deliveries != 1 {
		t.Fatal("bad cursor was delivered")
	}
}

func TestIndependentLinkDelivery(t *testing.T) {
	pub, signer := signingKeys(t)
	a, r := device(t), device(t)
	base := start()
	j, err := OpenJournal(filepath.Join(t.TempDir(), "writer.db"), base.Vault, pub)
	requireOK(t, err)
	defer j.Close()
	for i, purpose := range []string{"ssh_status", "database_check"} {
		base.Entry = ID{byte(i + 1)}
		row, err := Seal(base, signer, a.Recipient(), r.Recipient(), nil,
			Value{Kind: []string{"ssh", "database"}[i], Target: randomID(), Secret: []byte(rand.Text())})
		requireOK(t, err)
		head, err := j.Commit(row)
		requireOK(t, err)
		_, err = j.CommitLinked(row, LinkTarget{Scope: "project:example", Purpose: purpose})
		requireOK(t, err)
		if i == 1 {
			deletion, err := Delete(head, signer)
			requireOK(t, err)
			_, err = j.Commit(deletion)
			requireOK(t, err)
		}
	}
	count := 0
	requireDenied(t, j.FlushLinks(t.Context(), func(_ context.Context, link KCLink, seq uint64) bool {
		if seq != 1 {
			t.Fatal("expected initial public revision")
		}
		if link.Purpose == "ssh_status" {
			return false
		}
		if link.State != "revoked" {
			t.Fatal("published an already deleted entry")
		}
		count++
		return true
	}))
	if count != 1 {
		t.Fatal("failed project blocked unrelated withdrawal")
	}
	var group sync.WaitGroup
	for range 4 {
		group.Go(func() {
			err := j.FlushLinks(t.Context(), func(_ context.Context, link KCLink, seq uint64) bool {
				if seq != 1 || link.Purpose != "ssh_status" || link.State != "active" {
					t.Error("unexpected replay")
				}
				count++
				return true
			})
			if err != nil {
				t.Error(err)
			}
		})
	}
	group.Wait()
	if count != 2 {
		t.Fatal("overlapping flushes duplicated an acknowledgment")
	}
}
