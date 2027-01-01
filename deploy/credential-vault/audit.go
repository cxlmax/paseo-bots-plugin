package credentialvault

import (
	"bytes"
	"crypto/ed25519"
	"encoding/binary"
	"encoding/json"
	"os"
	"time"

	bolt "go.etcd.io/bbolt"
)

// RelayAudit contains aggregate results only. The independently retained
// writer point authenticates every record, including its policy generation.
type RelayAudit struct {
	Directory         uint64
	Devices           int
	Live              int
	Deleted           int
	HighestRevision   uint64
	HighestGeneration uint64
	Frozen            bool
}

// AuditRelay opens a stopped relay read-only. It accepts only the relay's
// schema, so writer outboxes, imports and worker observations are rejected.
func AuditRelay(path string, root ed25519.PublicKey, delegation Delegation, point RecoveryPoint) (RelayAudit, error) {
	initial, err := delegation.Initial(root)
	if err != nil || point.Directory.Vault != initial.Vault || point.Inventory == (Digest{}) {
		return RelayAudit{}, ErrDenied
	}
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() == 0 {
		return RelayAudit{}, ErrDenied
	}
	db, err := bolt.Open(path, 0, &bolt.Options{ReadOnly: true, Timeout: time.Second})
	if err != nil {
		return RelayAudit{}, ErrDenied
	}
	defer db.Close()
	var report RelayAudit
	err = db.View(func(tx *bolt.Tx) error {
		// Drain the asynchronous checker before closing the transaction.
		invalid := false
		for range tx.Check() {
			invalid = true
		}
		if invalid {
			return ErrDenied
		}
		a := delegation.Authority
		if err := auditBuckets(tx); err != nil {
			return err
		}
		meta := tx.Bucket([]byte("identity-v1"))
		expected := map[string][]byte{
			"publisher":  append(bytes.Clone(a.Vault[:]), a.Publisher...),
			"delegation": initial.Digest[:],
		}
		if a.Replacement != nil {
			expected[string(restoredKey)] = initial.Digest[:]
		}
		if point.Directory != initial {
			expected["roster-head"] = point.Directory.Digest[:]
		}
		report.Frozen = meta.Get(frozenKey) != nil
		if report.Frozen {
			expected[string(frozenKey)] = point.Inventory[:]
		}
		if err := meta.ForEach(func(k, v []byte) error {
			want, ok := expected[string(k)]
			if !ok || !bytes.Equal(v, want) {
				return ErrDenied
			}
			delete(expected, string(k))
			return nil
		}); err != nil || len(expected) > 0 {
			return ErrDenied
		}
		var backup Backup
		err := tx.Bucket(rosterBucket).ForEach(func(k, v []byte) error {
			var row SignedRoster
			if len(k) != 8 || !exactRow(v, &row) || row.Head().Version != binary.BigEndian.Uint64(k) {
				return ErrDenied
			}
			backup.Rosters = append(backup.Rosters, row)
			report.Devices = len(row.Roster.Members)
			return nil
		})
		if err != nil {
			return err
		}
		err = tx.Bucket(heads).ForEach(func(k, v []byte) error {
			var current publication
			if len(k) != 16 || !exactRow(v, &current) || current.Head.Entry != ID(k) {
				return ErrDenied
			}
			head, err := verifiedHead(current.Record, a)
			if err != nil || head != current.Head {
				return ErrDenied
			}
			backup.Records = append(backup.Records, current.Record)
			if head.Deleted {
				report.Deleted++
			} else {
				report.Live++
			}
			report.HighestRevision = max(report.HighestRevision, head.Revision)
			report.HighestGeneration = max(report.HighestGeneration, head.Generation)
			return nil
		})
		if err != nil {
			return err
		}
		_, err = backup.verify(delegation, root, point)
		return err
	})
	if err != nil {
		return RelayAudit{}, ErrDenied
	}
	report.Directory = point.Directory.Version
	return report, nil
}

func auditBuckets(tx *bolt.Tx) error {
	allowed := map[string]bool{"identity-v1": true, string(heads): true, string(rosterBucket): true, string(outbox): true}
	err := tx.ForEach(func(name []byte, _ *bolt.Bucket) error {
		if !allowed[string(name)] {
			return ErrDenied
		}
		delete(allowed, string(name))
		return nil
	})
	if err != nil || len(allowed) != 0 {
		return ErrDenied
	}
	if k, _ := tx.Bucket(outbox).Cursor().First(); k != nil {
		return ErrDenied
	}
	return nil
}

// All persisted rows use the encoder's exact struct representation. Reject
// extra properties, duplicate fields, case aliases and unparsed trailing data.
func exactRow(data []byte, row any) bool {
	if len(data) > maxWire || decodeMessage(bytes.NewReader(data), row) != nil {
		return false
	}
	encoded, err := json.Marshal(row)
	return err == nil && bytes.Equal(encoded, data)
}
