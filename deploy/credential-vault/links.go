package credentialvault

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"regexp"

	bolt "go.etcd.io/bbolt"
)

var linkTargets = []byte("kc-links-v1")
var projectScope = regexp.MustCompile(`^project:[\p{L}\p{N}][\p{L}\p{N}_.-]{0,79}$`)

// LinkTarget is the owner-approved public metadata. Keep it in the private
// writer journal. The relay receives only the ordinary encrypted publication.
type LinkTarget struct {
	Scope   string `json:"scope"`
	Purpose string `json:"purpose"`
}

func (t LinkTarget) valid() bool {
	switch t.Purpose {
	case "https_health", "ssh_status", "database_check":
		return projectScope.MatchString(t.Scope)
	}
	return false
}

// KCLink is the complete public body accepted by the plugin's subscription.
type KCLink struct {
	LinkTarget
	Ref   string `json:"ref"`
	State string `json:"state"`
}

// A revision newer than Delivered is pending. Persist the attempted revision
// before calling KC so a lost reply can only retry the same public sequence.
type linkCursor struct {
	Target    LinkTarget
	Sequence  uint64
	Delivered uint64
	Attempt   uint64
}

func (c linkCursor) save(b *bolt.Bucket, entry ID) error {
	data, err := json.Marshal(c)
	if err != nil {
		return err
	}
	return b.Put(entry[:], data)
}

func readCursor(b *bolt.Bucket, head Checkpoint) (linkCursor, error) {
	var c linkCursor
	if b == nil || !exactRow(b.Get(head.Entry[:]), &c) || !c.valid(head.Revision) {
		return linkCursor{}, ErrDenied
	}
	return c, nil
}

func (c linkCursor) valid(revision uint64) bool {
	return c.Target.valid() && c.Sequence <= c.Delivered && (c.Delivered == 0) == (c.Sequence == 0) &&
		c.Delivered <= revision && (c.Attempt == 0 || c.Attempt > c.Delivered && c.Attempt <= revision)
}

// CommitLinked enrolls a new or already committed signed record after owner
// review. The ciphertext, relay outbox and first pending link commit together.
func (j *Journal) CommitLinked(row Record, target LinkTarget) (Checkpoint, error) {
	return j.store(row, true, &target)
}

func bindLink(tx *bolt.Tx, head Checkpoint, target LinkTarget) error {
	if head.Deleted || !target.valid() || tx.Bucket(rosterBucket) != nil {
		return ErrDenied
	}
	b, err := tx.CreateBucketIfNotExists(linkTargets)
	if err != nil {
		return err
	}
	if b.Get(head.Entry[:]) == nil {
		return (linkCursor{Target: target}).save(b, head.Entry)
	}
	current, err := readCursor(b, head)
	if err != nil || current.Target != target {
		return ErrDenied
	}
	return nil
}

func (j *Journal) linkAt(tx *bolt.Tx, entry ID) (Checkpoint, linkCursor, error) {
	p, err := j.decode(tx.Bucket(heads).Get(entry[:]), Reference{Vault: j.vault, Entry: entry})
	if err != nil || tx.Bucket([]byte("identity-v1")).Get(frozenKey) != nil {
		return Checkpoint{}, linkCursor{}, ErrDenied
	}
	c, err := readCursor(tx.Bucket(linkTargets), p.Head)
	return p.Head, c, err
}

// PendingLinks reports only the number of unsynchronized references.
func (j *Journal) PendingLinks() (int, error) {
	entries, err := j.pendingLinks()
	return len(entries), err
}

func (j *Journal) pendingLinks() ([]ID, error) {
	var pending []ID
	err := j.db.View(func(tx *bolt.Tx) error {
		b := tx.Bucket(linkTargets)
		if b == nil {
			return nil
		}
		return b.ForEach(func(k, _ []byte) error {
			if len(k) != len(ID{}) {
				return ErrDenied
			}
			head, c, err := j.linkAt(tx, ID(k))
			if err != nil {
				return err
			}
			if c.Delivered != head.Revision {
				pending = append(pending, head.Entry)
			}
			return nil
		})
	})
	if err != nil {
		return nil, err
	}
	return pending, nil
}

// FlushLinks sends only the approved projection. The transport returns true
// after a durable KC commit, including an identical retry. A failed project
// must not prevent unrelated revocations from reaching KC.
func (j *Journal) FlushLinks(ctx context.Context, commit func(context.Context, KCLink, uint64) bool) error {
	if commit == nil {
		return ErrDenied
	}
	j.linking.Lock()
	defer j.linking.Unlock()
	pending, err := j.pendingLinks()
	if err != nil {
		return err
	}
	var result error
	for _, entry := range pending {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := j.flushLink(ctx, entry, commit); err != nil {
			result = err
		}
	}
	return result
}

func (j *Journal) flushLink(ctx context.Context, entry ID, commit func(context.Context, KCLink, uint64) bool) error {
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		var sent linkCursor
		var link KCLink
		err := j.db.Update(func(tx *bolt.Tx) error {
			head, c, err := j.linkAt(tx, entry)
			if err != nil || head.Revision == c.Delivered {
				return err
			}
			if c.Sequence >= (1<<53)-1 {
				return ErrDenied
			}
			if c.Attempt == 0 {
				c.Attempt = head.Revision
				if err := c.save(tx.Bucket(linkTargets), entry); err != nil {
					return err
				}
			}
			sent = c
			link = KCLink{LinkTarget: c.Target, Ref: hex.EncodeToString(entry[:]), State: "active"}
			if head.Deleted && c.Attempt == head.Revision {
				link.State = "revoked"
			}
			return nil
		})
		if err != nil || sent.Attempt == 0 {
			return err
		}
		if !commit(ctx, link, sent.Sequence+1) {
			return ErrReview
		}
		if err := j.db.Update(func(tx *bolt.Tx) error {
			_, current, err := j.linkAt(tx, entry)
			if err != nil || current != sent {
				return ErrDenied
			}
			current.Sequence++
			current.Delivered = sent.Attempt
			current.Attempt = 0
			return current.save(tx.Bucket(linkTargets), entry)
		}); err != nil {
			return err
		}
	}
}
