package credentialvault

import (
	"crypto/ed25519"
	"encoding/json"
	"errors"

	bolt "go.etcd.io/bbolt"
)

// A source is a stable random identifier from the protected source map.
// Preview accepts dispositions and opaque identifiers only. Archived material
// is excluded before resolving a source or preparing any ciphertext.
type Disposition string

const (
	Available     Disposition = "available"
	Expired       Disposition = "expired"
	FalsePositive Disposition = "false-positive"
	Unassigned    Disposition = "unassigned"
	Archived      Disposition = "archived"
)

type Candidate struct {
	Source  ID
	Version uint64
	State   Disposition
}

type Preview struct {
	Candidate
	Imported  bool
	Withdrawn bool
	Conflict  bool
}

type ImportReceipt struct {
	Source    ID
	Version   uint64
	Batch     ID
	Created   Checkpoint
	Withdrawn bool
}

var imports = []byte("imports-v1")
var ErrReview = errors.New("credential review required")

func (j *Journal) receipt(tx *bolt.Tx, source ID) (ImportReceipt, error) {
	b := tx.Bucket(imports)
	if b == nil || b.Get(source[:]) == nil {
		return ImportReceipt{}, nil
	}
	var r ImportReceipt
	if json.Unmarshal(b.Get(source[:]), &r) != nil || r.Source != source || r.Batch == (ID{}) || r.Version == 0 ||
		r.Created.Vault != j.vault || r.Created.Revision != 1 || r.Created.Deleted {
		return ImportReceipt{}, ErrDenied
	}
	return r, nil
}

func (j *Journal) PreviewImport(candidate Candidate) (Preview, error) {
	view := Preview{Candidate: candidate}
	switch candidate.State {
	case Archived, Expired, FalsePositive, Unassigned:
		return view, nil
	case Available:
		if candidate.Source == (ID{}) || candidate.Version == 0 {
			return Preview{}, ErrDenied
		}
	default:
		return Preview{}, ErrDenied
	}
	err := j.db.View(func(tx *bolt.Tx) error {
		previous, err := j.receipt(tx, candidate.Source)
		if err != nil {
			return err
		}
		view.Imported = previous.Source != (ID{})
		view.Withdrawn = previous.Withdrawn
		view.Conflict = view.Imported && previous.Version != candidate.Version
		return nil
	})
	return view, err
}

// An owner approval is for one exact source version, batch and sealed head.
// A changed source needs separate review. Replaying a committed source can
// only return the original receipt, including after withdrawal.
type ImportApproval struct {
	Candidate Candidate
	Batch     ID
	Head      Checkpoint
	Signature []byte
}

const importDomain = "paseo/vault/import/v1"

func ApproveImport(candidate Candidate, batch ID, head Checkpoint, owner ed25519.PrivateKey) (ImportApproval, error) {
	if candidate.State != Available || candidate.Source == (ID{}) || candidate.Version == 0 || batch == (ID{}) ||
		head.Vault == (ID{}) || head.Entry == (ID{}) || head.Revision != 1 || head.Deleted || head.Digest == (Digest{}) || len(owner) != ed25519.PrivateKeySize {
		return ImportApproval{}, ErrDenied
	}
	a := ImportApproval{Candidate: candidate, Batch: batch, Head: head}
	a.Signature = ed25519.Sign(owner, canonical(importDomain, a))
	return a, nil
}

// The caller pins the independent owner key in the local service configuration.
func (j *Journal) Import(a ImportApproval, row Record, owner ed25519.PublicKey) (ImportReceipt, error) {
	signature := a.Signature
	a.Signature = nil
	c := a.Candidate
	if len(owner) != ed25519.PublicKeySize || owner.Equal(j.key) || !ed25519.Verify(owner, canonical(importDomain, a), signature) ||
		c.State != Available || c.Source == (ID{}) || c.Version == 0 || a.Batch == (ID{}) || a.Head.Vault != j.vault || a.Head.Revision != 1 || a.Head.Deleted {
		return ImportReceipt{}, ErrDenied
	}
	expected, err := Advance(Checkpoint{Reference: a.Head.Reference}, row, j.key)
	if err != nil || expected != a.Head {
		return ImportReceipt{}, ErrDenied
	}
	var receipt ImportReceipt
	err = j.db.Update(func(tx *bolt.Tx) error {
		prior, err := j.receipt(tx, c.Source)
		if err != nil {
			return err
		}
		if prior.Source != (ID{}) {
			if prior.Version != c.Version || prior.Withdrawn {
				return ErrReview
			}
			receipt = prior
			return nil
		}
		if tx.Bucket(heads).Get(expected.Entry[:]) != nil {
			return ErrReview
		}
		head, err := j.storeIn(tx, row, true)
		if err != nil {
			return err
		}
		receipt = ImportReceipt{Source: c.Source, Version: c.Version, Batch: a.Batch, Created: head}
		bucket, err := tx.CreateBucketIfNotExists(imports)
		if err != nil {
			return err
		}
		return saveReceipt(bucket, receipt)
	})
	if err != nil {
		return ImportReceipt{}, err
	}
	return receipt, nil
}

func saveReceipt(b *bolt.Bucket, r ImportReceipt) error {
	data, err := json.Marshal(r)
	if err != nil {
		return err
	}
	return b.Put(r.Source[:], data)
}

// WithdrawBatch tombstones only unchanged entries created by this batch.
// A later edit survives and is reported for review. All writes share a
// transaction with their receipts and publication events.
func (j *Journal) WithdrawBatch(batch ID, signer ed25519.PrivateKey) (removed, review int, err error) {
	if batch == (ID{}) || len(signer) != ed25519.PrivateKeySize || !signer.Public().(ed25519.PublicKey).Equal(j.key) {
		return 0, 0, ErrDenied
	}
	err = j.db.Update(func(tx *bolt.Tx) error {
		bucket := tx.Bucket(imports)
		if bucket == nil {
			return nil
		}
		var selected []ImportReceipt
		err := bucket.ForEach(func(k, _ []byte) error {
			if len(k) != 16 {
				return ErrDenied
			}
			r, err := j.receipt(tx, ID(k))
			if err != nil {
				return err
			}
			if r.Batch == batch && !r.Withdrawn {
				selected = append(selected, r)
			}
			return nil
		})
		if err != nil {
			return err
		}
		for _, item := range selected {
			head := item.Created
			current, err := j.decode(tx.Bucket(heads).Get(head.Entry[:]), head.Reference)
			if err != nil {
				return err
			}
			if current.Head != head {
				review++
				continue
			}
			row, err := Delete(head, signer)
			if err != nil {
				return err
			}
			if _, err = j.storeIn(tx, row, true); err != nil {
				return err
			}
			item.Withdrawn = true
			if err = saveReceipt(bucket, item); err != nil {
				return err
			}
			removed++
		}
		return nil
	})
	if err != nil {
		return 0, 0, err
	}
	return removed, review, nil
}
