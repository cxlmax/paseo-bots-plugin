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
		for _, name := range [][]byte{heads, outbox} {
			if _, err := tx.CreateBucketIfNotExists(name); err != nil {
				return err
			}
		}
		meta, err := tx.CreateBucketIfNotExists([]byte("identity-v1"))
		if err != nil {
			return err
		}
		expected := append(bytes.Clone(vault[:]), key...)
		if prior := meta.Get([]byte("publisher")); prior != nil && !bytes.Equal(prior, expected) {
			return ErrDenied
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
func (j *Journal) Publish(row Record) (Checkpoint, error) { return j.store(row, false) }
func (j *Journal) Commit(row Record) (Checkpoint, error)  { return j.store(row, true) }

func (j *Journal) store(row Record, enqueue bool) (Checkpoint, error) {
	ref := row.Manifest.Reference
	if ref.Vault != j.vault {
		return Checkpoint{}, ErrDenied
	}
	var next Checkpoint
	err := j.db.Update(func(tx *bolt.Tx) error {
		bucket := tx.Bucket(heads)
		previous := Checkpoint{Reference: ref}
		if old := bucket.Get(ref.Entry[:]); old != nil {
			stored, err := j.decode(old, ref)
			if err != nil {
				return err
			}
			previous = stored.Head
		}
		checked, err := Advance(previous, row, j.key)
		if err != nil {
			return err
		}
		next = checked
		if previous == next {
			return nil
		}
		data, err := json.Marshal(publication{Head: next, Record: row})
		if err != nil {
			return err
		}
		if err = bucket.Put(ref.Entry[:], data); err != nil {
			return err
		}
		if enqueue {
			id := binary.BigEndian.AppendUint64(bytes.Clone(ref.Entry[:]), next.Revision)
			return tx.Bucket(outbox).Put(id, data)
		}
		return nil
	})
	if err != nil {
		return Checkpoint{}, err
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
	j.sending.Lock()
	defer j.sending.Unlock()
	for {
		var key []byte
		var item publication
		err := j.db.View(func(tx *bolt.Tx) error {
			k, v := tx.Bucket(outbox).Cursor().First()
			if k == nil {
				return nil
			}
			if len(k) != 24 {
				return ErrDenied
			}
			key = bytes.Clone(k)
			ref := Reference{Vault: j.vault, Entry: ID(k[:16])}
			p, err := j.decode(v, ref)
			if err != nil || p.Head.Revision != binary.BigEndian.Uint64(k[16:]) {
				return ErrDenied
			}
			item = p
			return nil
		})
		if err != nil || key == nil {
			return err
		}
		ack, err := publish(item.Record)
		if err != nil {
			return err
		}
		if ack != item.Head {
			return ErrDenied
		}
		if err = j.db.Update(func(tx *bolt.Tx) error { return tx.Bucket(outbox).Delete(key) }); err != nil {
			return err
		}
	}
}
