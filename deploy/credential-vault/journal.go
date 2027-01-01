package credentialvault

import (
	"bytes"
	"crypto/ed25519"
	"encoding/binary"
	"encoding/json"
	"slices"
	"sync"
	"time"

	bolt "go.etcd.io/bbolt"
)

var heads = []byte("heads-v1")
var outbox = []byte("publications-v1")

// Journal uses separate databases for the writer and relay. A head and its
// pending ciphertext are committed in the same transaction on the writer.
type Journal struct {
	db      *bolt.DB
	sending sync.Mutex
	linking sync.Mutex
	vault   ID
	key     ed25519.PublicKey
}

type publication struct {
	Head   Checkpoint
	Record Record
}

func OpenJournal(path string, vault ID, key ed25519.PublicKey) (*Journal, error) {
	if vault == (ID{}) || len(key) != ed25519.PublicKeySize {
		return nil, ErrDenied
	}
	db, err := bolt.Open(path, 0600, &bolt.Options{Timeout: time.Second})
	if err != nil {
		return nil, err
	}
	err = db.Update(func(tx *bolt.Tx) error {
		expected := append(bytes.Clone(vault[:]), key...)
		if meta := tx.Bucket([]byte("identity-v1")); meta != nil {
			if !bytes.Equal(meta.Get([]byte("publisher")), expected) || tx.Bucket(heads) == nil || tx.Bucket(outbox) == nil {
				return ErrDenied
			}
			return nil
		}
		if k, _ := tx.Cursor().First(); k != nil {
			return ErrDenied
		}
		for _, name := range [][]byte{heads, outbox} {
			if _, err := tx.CreateBucketIfNotExists(name); err != nil {
				return err
			}
		}
		meta, err := tx.CreateBucketIfNotExists([]byte("identity-v1"))
		if err != nil {
			return err
		}
		return meta.Put([]byte("publisher"), expected)
	})
	if err != nil {
		db.Close()
		return nil, err
	}
	return &Journal{db: db, vault: vault, key: bytes.Clone(key)}, nil
}

func (j *Journal) Close() error { return j.db.Close() }

// Observe pins the first externally approved checkpoint on a new device.
// Later reads must repeat it exactly or advance one signed link. Gaps need
// explicit reconciliation by the owner before this device can resume.
func (j *Journal) Observe(approved Checkpoint, row Record) error {
	if approved.Vault != j.vault || approved.Revision == 0 || approved.Generation != approved.Revision {
		return ErrDenied
	}
	checked, err := Advance(approved, row, j.key)
	if err != nil || checked != approved {
		return ErrDenied
	}
	return j.db.Update(func(tx *bolt.Tx) error {
		bucket, err := tx.CreateBucketIfNotExists([]byte("observations-v1"))
		if err != nil {
			return err
		}
		if old := bucket.Get(approved.Entry[:]); old != nil {
			var prior Checkpoint
			if json.Unmarshal(old, &prior) != nil {
				return ErrDenied
			}
			next, err := Advance(prior, row, j.key)
			if err != nil || next != approved {
				return ErrDenied
			}
			if prior == approved {
				return nil
			}
		}
		data, err := json.Marshal(approved)
		if err != nil {
			return err
		}
		return bucket.Put(approved.Entry[:], data)
	})
}

func (j *Journal) decode(data []byte, ref Reference) (publication, error) {
	var current publication
	if data == nil || json.Unmarshal(data, &current) != nil || current.Head.Reference != ref {
		return publication{}, ErrDenied
	}
	checked, err := Advance(current.Head, current.Record, j.key)
	if err != nil || checked != current.Head {
		return publication{}, ErrDenied
	}
	return current, nil
}

// Publish accepts a signature-verified change at the relay. Commit also
// enqueues the exact bytes for delivery from the writer.
func (j *Journal) Publish(row Record) (Checkpoint, error) { return j.store(row, false, nil) }
func (j *Journal) Commit(row Record) (Checkpoint, error)  { return j.store(row, true, nil) }

func (j *Journal) store(row Record, enqueue bool, link *LinkTarget) (Checkpoint, error) {
	ref := row.Manifest.Reference
	if ref.Vault != j.vault {
		return Checkpoint{}, ErrDenied
	}
	var next Checkpoint
	err := j.db.Update(func(tx *bolt.Tx) error {
		task, ok, err := rotationFor(tx, ref.Entry)
		if err != nil {
			return err
		}
		next, err = j.storeIn(tx, row, enqueue)
		if err != nil {
			return err
		}
		if ok && !next.Deleted && task.Verified == (Checkpoint{}) && next != task.Reencrypted {
			return ErrReview
		}
		if link != nil {
			return bindLink(tx, next, *link)
		}
		return nil
	})
	if err != nil {
		return Checkpoint{}, err
	}
	return next, nil
}

func (j *Journal) storeIn(tx *bolt.Tx, row Record, enqueue bool) (Checkpoint, error) {
	ref := row.Manifest.Reference
	if ref.Vault != j.vault || tx.Bucket([]byte("identity-v1")).Get(frozenKey) != nil {
		return Checkpoint{}, ErrDenied
	}
	bucket := tx.Bucket(heads)
	previous := Checkpoint{Reference: ref}
	if old := bucket.Get(ref.Entry[:]); old != nil {
		stored, err := j.decode(old, ref)
		if err != nil {
			return Checkpoint{}, err
		}
		previous = stored.Head
	}
	next, err := Advance(previous, row, j.key)
	if err != nil {
		return Checkpoint{}, err
	}
	if previous == next {
		return next, nil
	}
	if !enqueue && tx.Bucket(linkTargets) != nil && tx.Bucket(linkTargets).Get(ref.Entry[:]) != nil {
		return Checkpoint{}, ErrDenied
	}
	if hasRetiredReader(tx, row) {
		return Checkpoint{}, ErrDenied
	}
	data, err := json.Marshal(publication{Head: next, Record: row})
	if err != nil {
		return Checkpoint{}, err
	}
	if err = bucket.Put(ref.Entry[:], data); err != nil {
		return Checkpoint{}, err
	}
	if enqueue {
		id := binary.BigEndian.AppendUint64(bytes.Clone(ref.Entry[:]), next.Revision)
		if err = tx.Bucket(outbox).Put(id, data); err != nil {
			return Checkpoint{}, err
		}
	}
	return next, nil
}

// Read requires a fingerprint derived from the caller's authenticated device.
// A signed deletion keeps the head in storage while closing the read path.
func (j *Journal) Read(ref Reference, device Digest) (Checkpoint, Record, error) {
	if ref.Vault != j.vault || device == (Digest{}) {
		return Checkpoint{}, Record{}, ErrDenied
	}
	var data publication
	err := j.db.View(func(tx *bolt.Tx) error {
		p, err := j.decode(tx.Bucket(heads).Get(ref.Entry[:]), ref)
		if err != nil || p.Head.Deleted || !slices.Contains(p.Record.Manifest.Recipients, device) {
			return ErrDenied
		}
		data = p
		return nil
	})
	return data.Head, data.Record, err
}

// Flush sends a single ordered stream. Every acknowledgment must match the
// corresponding signed revision before it can clear that outbox entry.
func (j *Journal) Flush(publish func(Record) (Checkpoint, error)) error {
	return j.flush(publish, nil)
}

func (j *Journal) flush(publish func(Record) (Checkpoint, error), reconcile func([]Record) (Checkpoint, error)) error {
	j.sending.Lock()
	defer j.sending.Unlock()
	for {
		var keys [][]byte
		var batch []Record
		var expected Checkpoint
		err := j.db.View(func(tx *bolt.Tx) error {
			cursor := tx.Bucket(outbox).Cursor()
			for k, v := cursor.First(); k != nil; k, v = cursor.Next() {
				if len(k) != 24 || len(batch) >= maxReconcileRows {
					return ErrDenied
				}
				ref := Reference{Vault: j.vault, Entry: ID(k[:16])}
				p, err := j.decode(v, ref)
				if err != nil || p.Head.Revision != binary.BigEndian.Uint64(k[16:]) || len(batch) > 0 && expected.Reference != ref {
					return ErrDenied
				}
				keys = append(keys, bytes.Clone(k))
				batch = append(batch, p.Record)
				expected = p.Head
				if reconcile == nil || !hasRetiredReader(tx, p.Record) {
					return nil
				}
			}
			if len(batch) != 0 {
				return ErrDenied
			}
			return nil
		})
		if err != nil || len(batch) == 0 {
			return err
		}
		var ack Checkpoint
		if len(batch) == 1 {
			ack, err = publish(batch[0])
		} else {
			ack, err = reconcile(batch)
		}
		if err != nil {
			return err
		}
		if ack != expected {
			return ErrDenied
		}
		if err = j.db.Update(func(tx *bolt.Tx) error {
			for _, key := range keys {
				if err := tx.Bucket(outbox).Delete(key); err != nil {
					return err
				}
			}
			return nil
		}); err != nil {
			return err
		}
	}
}
