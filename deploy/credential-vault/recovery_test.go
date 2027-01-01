package credentialvault

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"filippo.io/age"
)

func TestLostWriterRecovery(t *testing.T) {
	home := t.TempDir()
	ref := start()
	root, emergency := signingKeys(t)
	pub, writerKey := signingKeys(t)
	manager, _ := signingKeys(t)
	registrar, admin := signingKeys(t)
	old, reader, removed, offline := device(t), device(t), device(t), device(t)
	original, err := Delegate(Authority{Vault: ref.Vault, Publisher: pub, WriterTLS: manager, Registrar: registrar,
		Writer: Fingerprint(old.Recipient()), Recovery: Fingerprint(offline.Recipient())}, emergency)
	requireOK(t, err)
	initial, err := original.Initial(root)
	requireOK(t, err)
	path := filepath.Join(home, "original.db")
	source, err := OpenRegistry(path, root, original, initial)
	requireOK(t, err)
	defer func() { source.Close() }()
	oldReader, readerKey := signingKeys(t)
	removedAuth, removedKey := signingKeys(t)
	first := enrollDevice(t, ref.Vault, readerKey, admin, reader)
	second := enrollDevice(t, ref.Vault, removedKey, admin, removed)
	enroll, err := SignRoster(Roster{initial, []Enrollment{first, second}}, admin)
	requireOK(t, err)
	h1, err := source.Update(manager, enroll)
	requireOK(t, err)
	local, err := OpenJournal(filepath.Join(home, "old-writer.db"), ref.Vault, pub)
	requireOK(t, err)
	value := Value{Kind: "api", Target: randomID(), Secret: []byte(rand.Text())}
	seal := func(head Checkpoint) Record {
		row, err := Seal(head, writerKey, old.Recipient(), offline.Recipient(), []*age.HybridRecipient{reader.Recipient()}, value)
		requireOK(t, err)
		return row
	}
	push := func(row Record) Checkpoint {
		h, err := local.Commit(row)
		requireOK(t, err)
		_, err = local.RecoveryPoint(source.Head())
		requireDenied(t, err)
		requireOK(t, local.Flush(func(r Record) (Checkpoint, error) { return source.publish(manager, r) }))
		return h
	}
	row := seal(ref)
	firstHead := push(row)
	target := LinkTarget{Scope: "project:recovery", Purpose: "https_health"}
	_, err = local.CommitLinked(row, target)
	requireOK(t, err)
	requireOK(t, local.FlushLinks(t.Context(), func(_ context.Context, link KCLink, seq uint64) bool {
		return seq == 1 && link.State == "active"
	}))
	stale, err := local.RecoveryPoint(h1)
	requireOK(t, err)
	oldLinks, oldPin, err := local.BackupLinks(stale)
	requireOK(t, err)
	revoke, err := SignRoster(Roster{h1, []Enrollment{first}}, admin)
	requireOK(t, err)
	h2, err := source.Update(manager, revoke)
	requireOK(t, err)
	oldHead := push(seal(firstHead))
	other := Checkpoint{Reference: Reference{Vault: ref.Vault, Entry: randomID()}}
	otherRow := seal(other)
	otherHead := push(otherRow)
	_, err = local.CommitLinked(otherRow, target)
	requireOK(t, err)
	deleted, err := Delete(otherHead, writerKey)
	requireOK(t, err)
	terminal := push(deleted)
	trusted, err := local.RecoveryPoint(h2)
	requireOK(t, err)
	_, _, err = local.BackupLinks(stale)
	requireDenied(t, err)
	requireDenied(t, local.FlushLinks(t.Context(), func(_ context.Context, link KCLink, seq uint64) bool {
		return link.State == "revoked" && seq == 1
	}))
	links, pin, err := local.BackupLinks(trusted)
	requireOK(t, err)
	if bytes.Contains(links, value.Secret) {
		t.Fatal("private value in link snapshot")
	}
	requireOK(t, local.Close())
	_, err = source.FreezeForRecovery(stale)
	requireDenied(t, err)
	_, _, err = source.fetch(oldReader, ref.Reference)
	requireOK(t, err)
	backup, err := source.FreezeForRecovery(trusted)
	requireOK(t, err)
	requireOK(t, source.Close())
	audit, err := AuditRelay(path, root, original, trusted)
	requireOK(t, err)
	if !audit.Frozen || audit.Live != 1 || audit.Deleted != 1 || audit.Directory != h2.Version || audit.Devices != 1 {
		t.Fatal("incorrect frozen inventory")
	}
	_, err = AuditRelay(path, root, original, stale)
	requireDenied(t, err)
	source, err = OpenRegistry(path, root, original, h2)
	requireOK(t, err)
	_, _, err = source.fetch(oldReader, ref.Reference)
	requireDenied(t, err)
	_, err = source.publish(manager, seal(oldHead))
	requireDenied(t, err)
	_, err = source.Update(manager, revoke)
	requireDenied(t, err)
	retry, err := source.FreezeForRecovery(trusted)
	requireOK(t, err)
	if inventory(retry.Records) != trusted.Inventory {
		t.Fatal("freeze retry changed data")
	}
	encoded, err := json.Marshal(backup)
	requireOK(t, err)
	if bytes.Contains(encoded, value.Secret) || bytes.Contains(encoded, []byte(target.Scope)) {
		t.Fatal("private value or project in relay backup")
	}
	scratch := t.TempDir()
	media := filepath.Join(scratch, "encrypted.json")
	requireOK(t, os.WriteFile(media, encoded, 0600))
	var copy Backup
	encoded, err = os.ReadFile(media)
	requireOK(t, err)
	requireOK(t, json.Unmarshal(encoded, &copy))
	_, nextSigner := signingKeys(t)
	newTLS, _ := signingKeys(t)
	nextRegistrar, newAdmin := signingKeys(t)
	next, spare := device(t), device(t)
	keys := ReplacementKeys{nextSigner, newTLS, nextRegistrar, next.Recipient(), spare.Recipient()}
	_, err = copy.Recover(trusted, original, emergency, nil, keys)
	requireDenied(t, err)
	_, err = copy.Recover(trusted, original, emergency, old, keys)
	requireDenied(t, err)
	_, err = copy.Recover(trusted, original, nil, offline, keys)
	requireDenied(t, err)
	_, err = copy.Recover(RecoveryPoint{}, original, emergency, offline, keys)
	requireDenied(t, err)
	_, err = copy.Recover(stale, original, emergency, offline, keys)
	requireDenied(t, err)
	bad := copy
	bad.Rosters = bad.Rosters[:1]
	_, err = bad.Recover(trusted, original, emergency, offline, keys)
	requireDenied(t, err)
	bad = copy
	bad.Records = []Record{row}
	_, err = bad.Recover(trusted, original, emergency, offline, keys)
	requireDenied(t, err)
	badKeys := keys
	badKeys.WriterTLS = manager
	_, err = copy.Recover(trusted, original, emergency, offline, badKeys)
	requireDenied(t, err)
	packageOut, err := copy.Recover(trusted, original, emergency, offline, keys)
	requireOK(t, err)
	anchor, err := packageOut.Delegation.Initial(root)
	requireOK(t, err)
	freshPath := filepath.Join(scratch, "receiver.db")
	writerPath := filepath.Join(scratch, "manager.db")
	_, err = OpenRegistry(freshPath, root, packageOut.Delegation, anchor)
	requireDenied(t, err)
	requireDenied(t, packageOut.Install(freshPath, root, initial))
	tampered := packageOut
	tampered.Records = tampered.Records[:1]
	requireDenied(t, tampered.Install(freshPath, root, anchor))
	requireOK(t, packageOut.Install(freshPath, root, anchor))
	requireOK(t, packageOut.Install(writerPath, root, anchor))
	fresh, err := OpenRegistry(freshPath, root, packageOut.Delegation, anchor)
	requireOK(t, err)
	defer fresh.Close()
	writer, err := OpenJournal(writerPath, ref.Vault, nextSigner.Public().(ed25519.PublicKey))
	requireOK(t, err)
	requireDenied(t, fresh.journal.RestoreLinks(links, pin, packageOut.Delegation, root))
	requireDenied(t, writer.RestoreLinks(oldLinks, oldPin, packageOut.Delegation, root))
	requireDenied(t, writer.RestoreLinks(links[:len(links)-1], pin, packageOut.Delegation, root))
	requireDenied(t, writer.RestoreLinks(links, pin, original, root))
	requireOK(t, writer.RestoreLinks(links, pin, packageOut.Delegation, root))
	checkLinks := func(want int) {
		t.Helper()
		got, err := writer.PendingLinks()
		requireOK(t, err)
		if got != want {
			t.Fatalf("wanted %d pending references, got %d", want, got)
		}
	}
	checkLinks(1)
	var delivered []uint64
	requireOK(t, writer.FlushLinks(t.Context(), func(_ context.Context, link KCLink, seq uint64) bool {
		delivered = append(delivered, seq)
		return link.LinkTarget == target && link.State == "active"
	}))
	if len(delivered) != 2 || delivered[0] != 2 || delivered[1] != 3 {
		t.Fatal("replacement lost the attempted sequence or resurrected a deletion")
	}
	requireOK(t, writer.RestoreLinks(links, pin, packageOut.Delegation, root))
	checkLinks(0)
	head, encrypted, err := writer.Read(ref.Reference, Fingerprint(next.Recipient()))
	requireOK(t, err)
	if head.Revision != oldHead.Revision+1 || encrypted.Manifest.Previous != oldHead.Digest || head.Generation != oldHead.Generation+1 {
		t.Fatal("replacement broke the revision chain")
	}
	newPub := nextSigner.Public().(ed25519.PublicKey)
	for _, identity := range []*age.HybridIdentity{next, spare} {
		restored, err := openCurrent(head, encrypted, newPub, identity)
		requireOK(t, err)
		if !bytes.Equal(restored.Secret, value.Secret) {
			t.Fatal("recovered value changed")
		}
		clear(restored.Secret)
	}
	for _, identity := range []*age.HybridIdentity{old, offline, removed, reader} {
		_, err := openCurrent(head, encrypted, newPub, identity)
		requireDenied(t, err)
	}
	_, err = fresh.publish(manager, encrypted)
	requireDenied(t, err)
	_, err = fresh.publish(newTLS, row)
	requireDenied(t, err)
	for _, peer := range []ed25519.PublicKey{removedAuth, oldReader} {
		_, _, err = fresh.fetch(peer, ref.Reference)
		requireDenied(t, err)
	}
	_, otherAuth := signingKeys(t)
	for _, pair := range []Enrollment{
		enrollDevice(t, ref.Vault, readerKey, newAdmin, device(t)),
		enrollDevice(t, ref.Vault, removedKey, newAdmin, device(t)),
		enrollDevice(t, ref.Vault, otherAuth, newAdmin, removed),
	} {
		roster, err := SignRoster(Roster{anchor, []Enrollment{pair}}, newAdmin)
		requireOK(t, err)
		_, err = fresh.Update(newTLS, roster)
		requireDenied(t, err)
	}
	newReader, newReaderKey := signingKeys(t)
	worker := device(t)
	approved := enrollDevice(t, ref.Vault, newReaderKey, newAdmin, worker)
	roster, err := SignRoster(Roster{anchor, []Enrollment{approved}}, newAdmin)
	requireOK(t, err)
	newDirectory, err := fresh.Update(newTLS, roster)
	requireOK(t, err)
	_, _, err = fresh.fetch(newReader, ref.Reference)
	requireDenied(t, err)
	_, err = writer.Reencrypt(head, nextSigner, next, offline.Recipient(), nil)
	requireDenied(t, err)
	final, err := writer.Reencrypt(head, nextSigner, next, spare.Recipient(), []*age.HybridRecipient{worker.Recipient()})
	requireOK(t, err)
	_, err = writer.Reencrypt(head, nextSigner, next, spare.Recipient(), nil)
	requireDenied(t, err)
	requireOK(t, writer.Flush(func(row Record) (Checkpoint, error) { return fresh.publish(newTLS, row) }))
	checkLinks(1)
	requireOK(t, writer.FlushLinks(t.Context(), func(_ context.Context, link KCLink, seq uint64) bool {
		return link.LinkTarget == target && link.State == "active" && seq == 4
	}))
	checkLinks(0)
	observed, got, err := fresh.fetch(newReader, ref.Reference)
	requireOK(t, err)
	if observed != final {
		t.Fatal("new writer and receiver disagree")
	}
	restored, err := openCurrent(observed, got, newPub, worker)
	requireOK(t, err)
	if !bytes.Equal(restored.Secret, value.Secret) {
		t.Fatal("re-encryption replaced the recovered value")
	}
	clear(restored.Secret)
	_, _, err = fresh.fetch(newReader, terminal.Reference)
	requireDenied(t, err)
	recreated, err := Seal(other, nextSigner, next.Recipient(), spare.Recipient(), nil, value)
	requireOK(t, err)
	_, err = fresh.publish(newTLS, recreated)
	requireDenied(t, err)
	point, err := writer.RecoveryPoint(newDirectory)
	requireOK(t, err)
	requireOK(t, writer.Close())
	requireOK(t, packageOut.Install(writerPath, root, anchor))
	finalBackup, err := fresh.FreezeForRecovery(point)
	requireOK(t, err)
	if len(finalBackup.Records) != 2 {
		t.Fatal("lost deletion")
	}
	for _, r := range finalBackup.Records {
		if r.Manifest.Entry == terminal.Entry {
			recovered, err := verifiedHead(r, packageOut.Delegation.Authority)
			requireOK(t, err)
			if recovered != terminal {
				t.Fatal("incorrect tombstone")
			}
		}
	}
}
