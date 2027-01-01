package credentialvault

import (
	"context"
	"crypto/ed25519"
	"maps"
	"slices"

	bolt "go.etcd.io/bbolt"
)

const maxReconcileRows = 64
const maxReconcileWire = 16 << 20

func hasRetiredReader(tx *bolt.Tx, row Record) bool {
	banned := tx.Bucket(retiredReaders)
	if banned == nil {
		return false
	}
	for _, fp := range row.Manifest.Recipients {
		if banned.Get(fp[:]) != nil {
			return true
		}
	}
	return false
}

// Sync uses ordinary publication for a current recipient set. A writer that
// went offline before a revocation can have queued revisions naming the lost
// device. Commit those together with the first safe successor, never alone.
func (c *Client) Sync(ctx context.Context, writer *Journal) error {
	return writer.flush(func(row Record) (Checkpoint, error) {
		return c.Publish(ctx, row)
	}, func(rows []Record) (Checkpoint, error) {
		var ack Checkpoint
		err := c.post(ctx, reconcilePath, rows, &ack)
		return ack, err
	})
}

func (r *Registry) reconcile(peer ed25519.PublicKey, rows []Record) (Checkpoint, error) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	a := r.authority
	if r.frozen || !peer.Equal(a.WriterTLS) || len(rows) < 2 || len(rows) > maxReconcileRows {
		return Checkpoint{}, ErrDenied
	}
	active := slices.Collect(maps.Values(r.state.active))
	var last Checkpoint
	for i, row := range rows {
		head, err := verifiedHead(row, a)
		if err != nil || (i > 0 && (last.Deleted || last.Reference != head.Reference || last.Revision+1 != head.Revision || row.Manifest.Previous != last.Digest)) {
			return Checkpoint{}, ErrDenied
		}
		retired := false
		if !head.Deleted {
			for k, fp := range row.Manifest.Recipients[2:] {
				if slices.Contains(row.Manifest.Recipients[:k+2], fp) {
					return Checkpoint{}, ErrDenied
				}
				if r.state.retiredRecipients[fp] {
					retired = true
				} else if !slices.Contains(active, fp) {
					return Checkpoint{}, ErrDenied
				}
			}
		}
		if retired != (i < len(rows)-1) {
			return Checkpoint{}, ErrDenied
		}
		last = head
	}
	err := r.journal.db.Update(func(tx *bolt.Tx) error {
		if data := tx.Bucket(heads).Get(last.Entry[:]); data != nil {
			current, err := r.journal.decode(data, last.Reference)
			if err != nil {
				return err
			}
			if current.Head == last {
				return nil
			}
		}
		for _, row := range rows {
			if _, err := r.journal.storeIn(tx, row, false); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return Checkpoint{}, err
	}
	return last, nil
}
