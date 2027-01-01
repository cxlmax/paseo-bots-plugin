package credentialvault

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/json"

	bolt "go.etcd.io/bbolt"
)

type savedLink struct {
	Head   Checkpoint
	Cursor linkCursor
}

type linkSnapshot struct {
	Point RecoveryPoint
	Links []savedLink
}

// BackupLinks is a writer-only companion to the encrypted relay snapshot.
// Keep the returned digest with the independently protected recovery point.
// Never send the project bindings or the cursor file to the relay.
func (j *Journal) BackupLinks(point RecoveryPoint) ([]byte, Digest, error) {
	snapshot := linkSnapshot{Point: point}
	err := j.db.View(func(tx *bolt.Tx) error {
		b := tx.Bucket(linkTargets)
		if b == nil || point.Directory.Vault != j.vault || point.Directory.Digest == (Digest{}) {
			return ErrDenied
		}
		rows, err := j.currentRecords(tx)
		if err != nil || inventory(rows) != point.Inventory {
			return ErrDenied
		}
		return b.ForEach(func(k, _ []byte) error {
			if len(k) != len(ID{}) {
				return ErrDenied
			}
			head, cursor, err := j.linkAt(tx, ID(k))
			if err != nil {
				return err
			}
			snapshot.Links = append(snapshot.Links, savedLink{Head: head, Cursor: cursor})
			return nil
		})
	})
	if err != nil || len(snapshot.Links) == 0 {
		return nil, Digest{}, ErrDenied
	}
	data, err := json.Marshal(snapshot)
	if err != nil {
		return nil, Digest{}, err
	}
	return data, sha256.Sum256(data), nil
}

// RestoreLinks accepts the independently pinned writer snapshot only on the
// corresponding replacement. Import the cursor before pairing any new worker.
// The replacement revision is pending and will advance the existing KC link.
func (j *Journal) RestoreLinks(data []byte, expected Digest, replacement Delegation, root ed25519.PublicKey) error {
	initial, err := replacement.Initial(root)
	policy := replacement.Authority.Replacement
	if err != nil || policy == nil || initial.Vault != j.vault || !j.key.Equal(replacement.Authority.Publisher) ||
		sha256.Sum256(data) != expected {
		return ErrDenied
	}
	var snapshot linkSnapshot
	if json.Unmarshal(data, &snapshot) != nil || len(snapshot.Links) == 0 || snapshot.Point.Directory.Vault != j.vault ||
		sha256.Sum256(canonical("paseo/vault/recovery/v1", snapshot.Point)) != policy.Prior {
		return ErrDenied
	}
	return j.db.Update(func(tx *bolt.Tx) error {
		meta := tx.Bucket([]byte("identity-v1"))
		if tx.Bucket(rosterBucket) != nil || meta.Get(frozenKey) != nil || !bytes.Equal(meta.Get(restoredKey), initial.Digest[:]) {
			return ErrDenied
		}
		stamp := []byte("restored-links-v1")
		if prior := meta.Get(stamp); prior != nil {
			if !bytes.Equal(prior, expected[:]) || tx.Bucket(linkTargets) == nil {
				return ErrDenied
			}
			return nil
		}
		rows, err := j.currentRecords(tx)
		if err != nil || inventory(rows) != policy.Start || tx.Bucket(linkTargets) != nil {
			return ErrDenied
		}
		b, err := tx.CreateBucket(linkTargets)
		if err != nil {
			return err
		}
		for _, link := range snapshot.Links {
			head := link.Head
			p, err := j.decode(tx.Bucket(heads).Get(head.Entry[:]), head.Reference)
			if err != nil || head.Vault != j.vault || b.Get(head.Entry[:]) != nil || !link.Cursor.valid(head.Revision) {
				return ErrDenied
			}
			if head.Deleted {
				if p.Head != head {
					return ErrDenied
				}
			} else if p.Head.Deleted || p.Head.Revision != head.Revision+1 || p.Record.Manifest.Previous != head.Digest {
				return ErrDenied
			}
			if err := link.Cursor.save(b, head.Entry); err != nil {
				return err
			}
		}
		return meta.Put(stamp, expected[:])
	})
}
