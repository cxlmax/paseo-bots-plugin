package credentialvault

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/json"
	"slices"

	"filippo.io/age"
	bolt "go.etcd.io/bbolt"
)

var frozenKey = []byte("frozen-v1")
var restoredKey = []byte("restored-v1")

// RecoveryPolicy is covered by the offline root's delegation signature.
// A replacement starts with zero enrolled workers and a known record set.
type RecoveryPolicy struct {
	Prior   Digest
	Start   Digest
	Retired []Digest
}

func (p RecoveryPolicy) excludes(key Digest) bool { return slices.Contains(p.Retired, key) }

// RecoveryPoint must be retained independently of the backup and the relay.
type RecoveryPoint struct {
	Directory DirectoryHead
	Inventory Digest
}

type Backup struct {
	Rosters []SignedRoster
	Records []Record
}

type Replacement struct {
	Delegation Delegation
	Records    []Record
}

func (r *Registry) Frozen() bool {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.frozen
}

// Inventory order is the journal's fixed-width entry key order. The signed
// manifest commits to the ciphertext, version, recipients and deletion state.
func inventory(records []Record) Digest {
	digests := make([]Digest, len(records))
	for i, r := range records {
		digests[i] = sha256.Sum256(canonical(recordDomain, r.Manifest))
	}
	return sha256.Sum256(canonical("paseo/vault/inventory/v1", digests))
}

func (j *Journal) currentRecords(tx *bolt.Tx) ([]Record, error) {
	if k, _ := tx.Bucket(outbox).Cursor().First(); k != nil {
		return nil, ErrDenied
	}
	return j.allRecords(tx)
}

func (j *Journal) allRecords(tx *bolt.Tx) ([]Record, error) {
	var rows []Record
	err := tx.Bucket(heads).ForEach(func(k, v []byte) error {
		if len(k) != 16 || len(v) > maxWire {
			return ErrDenied
		}
		row, err := j.decode(v, Reference{Vault: j.vault, Entry: ID(k)})
		if err != nil {
			return err
		}
		rows = append(rows, row.Record)
		return nil
	})
	return rows, err
}

// RecoveryPoint snapshots a fully acknowledged writer. Keep the latest trusted
// directory receipt and this inventory together on independent storage.
func (j *Journal) RecoveryPoint(head DirectoryHead) (RecoveryPoint, error) {
	if head.Vault != j.vault || head.Digest == (Digest{}) {
		return RecoveryPoint{}, ErrDenied
	}
	var point RecoveryPoint
	err := j.db.View(func(tx *bolt.Tx) error {
		rows, err := j.currentRecords(tx)
		if err != nil {
			return err
		}
		point = RecoveryPoint{head, inventory(rows)}
		return nil
	})
	return point, err
}

// FreezeForRecovery is an administrative operation on the isolated receiver.
// It closes every network route atomically with the final snapshot. Repeating
// it with the same point recovers from interruption after the freeze.
func (r *Registry) FreezeForRecovery(point RecoveryPoint) (Backup, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if point.Directory != r.state.head {
		return Backup{}, ErrDenied
	}
	var bundle Backup
	err := r.journal.db.Update(func(tx *bolt.Tx) error {
		rows, err := r.journal.currentRecords(tx)
		if err != nil || inventory(rows) != point.Inventory {
			return ErrDenied
		}
		bundle.Records = rows
		err = tx.Bucket(rosterBucket).ForEach(func(_, data []byte) error {
			var roster SignedRoster
			if decodeMessage(bytes.NewReader(data), &roster) != nil {
				return ErrDenied
			}
			bundle.Rosters = append(bundle.Rosters, roster)
			return nil
		})
		if err != nil {
			return err
		}
		return tx.Bucket([]byte("identity-v1")).Put(frozenKey, point.Inventory[:])
	})
	if err != nil {
		return Backup{}, err
	}
	r.frozen = true
	return bundle, nil
}

// Check every signature before accepting even a correctly sized archive.
// Replaying the enrollment chain retires old pairings, including removed ones.
func (b Backup) verify(previous Delegation, root ed25519.PublicKey, point RecoveryPoint) ([]Digest, error) {
	initial, err := previous.Initial(root)
	if err != nil || point.Inventory == (Digest{}) || point.Directory.Vault != initial.Vault {
		return nil, ErrDenied
	}
	a := previous.Authority
	state := rosterState{head: initial, retiredKeys: map[string]bool{}, retiredRecipients: map[Digest]bool{}}
	retired := map[Digest]bool{a.Writer: true, a.Recovery: true}
	for _, key := range []ed25519.PublicKey{a.Publisher, a.Registrar, a.WriterTLS} {
		retired[sha256.Sum256(key)] = true
	}
	if a.Replacement != nil {
		for _, fp := range a.Replacement.Retired {
			retired[fp] = true
		}
	}
	for _, roster := range b.Rosters {
		if state.apply(roster, a, root) != nil {
			return nil, ErrDenied
		}
		for auth, fp := range state.active {
			retired[sha256.Sum256([]byte(auth))] = true
			retired[fp] = true
		}
	}
	if state.head != point.Directory || inventory(b.Records) != point.Inventory {
		return nil, ErrDenied
	}
	for i, row := range b.Records {
		if i > 0 && bytes.Compare(b.Records[i-1].Manifest.Entry[:], row.Manifest.Entry[:]) >= 0 {
			return nil, ErrDenied
		}
		if _, err := verifiedHead(row, a); err != nil {
			return nil, err
		}
	}
	keys := make([]Digest, 0, len(retired))
	for fp := range retired {
		keys = append(keys, fp)
	}
	slices.SortFunc(keys, func(a, b Digest) int { return bytes.Compare(a[:], b[:]) })
	return keys, nil
}

func verifiedHead(row Record, a Authority) (Checkpoint, error) {
	m := row.Manifest
	if m.Vault != a.Vault || (!m.Deleted && (len(m.Recipients) < 2 || m.Recipients[0] != a.Writer || m.Recipients[1] != a.Recovery)) {
		return Checkpoint{}, ErrDenied
	}
	head := Checkpoint{Reference: m.Reference, Revision: m.Revision, Generation: m.Generation, Deleted: m.Deleted, Digest: sha256.Sum256(canonical(recordDomain, m))}
	return Advance(head, row, a.Publisher)
}

type ReplacementKeys struct {
	Publisher ed25519.PrivateKey
	WriterTLS ed25519.PublicKey
	Registrar ed25519.PublicKey
	Writer    *age.HybridRecipient
	Recovery  *age.HybridRecipient
}

// Reencrypt changes the recipient set without taking a replacement plaintext.
// The owner supplies readers from the confirmed live roster. Publication
// rechecks their enrollment. Commit rejects edits racing the selected head.
func (j *Journal) Reencrypt(expected Checkpoint, signer ed25519.PrivateKey, writer *age.HybridIdentity, recovery *age.HybridRecipient, readers []*age.HybridRecipient) (Checkpoint, error) {
	if writer == nil || recovery == nil || len(signer) != ed25519.PrivateKeySize ||
		!signer.Public().(ed25519.PublicKey).Equal(j.key) {
		return Checkpoint{}, ErrDenied
	}
	fp := Fingerprint(writer.Recipient())
	head, row, err := j.Read(expected.Reference, fp)
	if err != nil || head != expected || row.Manifest.Recipients[0] != fp ||
		row.Manifest.Recipients[1] != Fingerprint(recovery) {
		return Checkpoint{}, ErrDenied
	}
	next, err := j.reseal(head, row, signer, writer, recovery, readers)
	if err != nil {
		return Checkpoint{}, err
	}
	var updated Checkpoint
	err = j.db.Update(func(tx *bolt.Tx) error {
		var err error
		updated, err = j.storeIn(tx, next, true)
		if err != nil {
			return err
		}
		// A separate grant may follow a restriction before the source value
		// changes. The pending check follows this exact reseal of the same value.
		task, ok, err := rotationFor(tx, head.Entry)
		if err != nil || !ok || task.Verified != (Checkpoint{}) {
			return err
		}
		if task.Reencrypted != head {
			return ErrDenied
		}
		task.Reencrypted = updated
		return saveTask(tx.Bucket(rotationTasks), task)
	})
	if err != nil {
		return Checkpoint{}, err
	}
	return updated, nil
}

func (j *Journal) reseal(head Checkpoint, row Record, signer ed25519.PrivateKey, writer *age.HybridIdentity, recovery *age.HybridRecipient, readers []*age.HybridRecipient) (Record, error) {
	value, err := openCurrent(head, row, j.key, writer)
	if err != nil {
		return Record{}, err
	}
	defer clear(value.Secret)
	return Seal(head, signer, writer.Recipient(), recovery, readers, value)
}

// Recover runs in the isolated recovery process. Only encrypted publications
// and the root's public delegation leave that process.
func (b Backup) Recover(point RecoveryPoint, previous Delegation, root ed25519.PrivateKey, recovery *age.HybridIdentity, keys ReplacementKeys) (Replacement, error) {
	if len(root) != ed25519.PrivateKeySize || recovery == nil || keys.Writer == nil || keys.Recovery == nil ||
		len(keys.Publisher) != ed25519.PrivateKeySize || Fingerprint(recovery.Recipient()) != previous.Authority.Recovery {
		return Replacement{}, ErrDenied
	}
	retired, err := b.verify(previous, root.Public().(ed25519.PublicKey), point)
	if err != nil {
		return Replacement{}, err
	}
	result := Replacement{}
	for _, row := range b.Records {
		if row.Manifest.Deleted {
			// Keep the exact terminal checkpoint under the replacement signer.
			result.Records = append(result.Records, sign(row.Manifest.Header, nil, keys.Publisher))
			continue
		}
		head, err := verifiedHead(row, previous.Authority)
		if err != nil {
			return Replacement{}, err
		}
		value, err := openCurrent(head, row, previous.Authority.Publisher, recovery)
		if err != nil {
			return Replacement{}, err
		}
		fresh, err := Seal(head, keys.Publisher, keys.Writer, keys.Recovery, nil, value)
		clear(value.Secret)
		if err != nil {
			return Replacement{}, err
		}
		result.Records = append(result.Records, fresh)
	}
	policy := &RecoveryPolicy{Prior: sha256.Sum256(canonical("paseo/vault/recovery/v1", point)), Start: inventory(result.Records), Retired: retired}
	authority := Authority{Vault: point.Directory.Vault, Publisher: keys.Publisher.Public().(ed25519.PublicKey),
		WriterTLS: keys.WriterTLS, Registrar: keys.Registrar, Writer: Fingerprint(keys.Writer), Recovery: Fingerprint(keys.Recovery), Replacement: policy}
	delegation, err := Delegate(authority, root)
	if err != nil {
		return Replacement{}, err
	}
	result.Delegation = delegation
	return result, nil
}

// Install seeds a clean replacement writer or receiver from the same package.
// The expected delegation is independently pinned. An exact retry has no effect
// on later records. A different installation cannot overwrite an existing one.
func (p Replacement) Install(path string, root ed25519.PublicKey, expected DirectoryHead) error {
	initial, err := p.Delegation.Initial(root)
	a := p.Delegation.Authority
	if err != nil || initial != expected || a.Replacement == nil || inventory(p.Records) != a.Replacement.Start {
		return ErrDenied
	}
	j, err := OpenJournal(path, a.Vault, a.Publisher)
	if err != nil {
		return err
	}
	defer j.Close()
	return j.db.Update(func(tx *bolt.Tx) error {
		meta := tx.Bucket([]byte("identity-v1"))
		if meta.Get(frozenKey) != nil {
			return ErrDenied
		}
		if old := meta.Get(restoredKey); old != nil {
			if !bytes.Equal(old, initial.Digest[:]) {
				return ErrDenied
			}
			return nil
		}
		records := tx.Bucket(heads)
		if records.Stats().KeyN != 0 || tx.Bucket(outbox).Stats().KeyN != 0 || meta.Get([]byte("delegation")) != nil {
			return ErrDenied
		}
		for _, row := range p.Records {
			head, err := verifiedHead(row, a)
			if err != nil || records.Get(head.Entry[:]) != nil || len(row.Manifest.Recipients) > 2 {
				return ErrDenied
			}
			data, err := json.Marshal(publication{Head: head, Record: row})
			if err != nil {
				return err
			}
			if err = records.Put(head.Entry[:], data); err != nil {
				return err
			}
		}
		return meta.Put(restoredKey, initial.Digest[:])
	})
}
