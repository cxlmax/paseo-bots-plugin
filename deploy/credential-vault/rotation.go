package credentialvault

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"slices"
	"time"

	"filippo.io/age"
	bolt "go.etcd.io/bbolt"
)

var retiredReaders = []byte("retired-readers-v1")
var rotationTasks = []byte("rotation-tasks-v1")
var rotationAttempts = []byte("rotation-attempts-v1")

// RotationTask tracks source retirement separately from roster revocation and
// the new ciphertext. Only opaque service identifiers enter the writer journal.
type RotationTask struct {
	RevokedAt   DirectoryHead
	Reencrypted Checkpoint
	Verified    Checkpoint
}

type RotationReceipt struct {
	Request   ID
	Previous  Checkpoint
	Candidate Checkpoint
	Result    string
	CheckedAt int64
}

// WriterKeys must be supplied by the isolated writer. The registrar key is
// pinned from the signed delegation, independently of each roster update.
type WriterKeys struct {
	Publisher ed25519.PrivateKey
	Writer    *age.HybridIdentity
	Recovery  *age.HybridRecipient
	Registrar ed25519.PublicKey
}

// RemoveReaders submits the signed restriction first. The relay immediately
// refuses removed devices, including when the response is lost. Repeating the
// same operation safely finishes all local re-encryptions after a restart.
func (j *Journal) RemoveReaders(keys WriterKeys, previous, restricted SignedRoster, update func(SignedRoster) (DirectoryHead, error)) (DirectoryHead, error) {
	if keys.Writer == nil || keys.Recovery == nil || len(keys.Publisher) != ed25519.PrivateKeySize ||
		!keys.Publisher.Public().(ed25519.PublicKey).Equal(j.key) || len(keys.Registrar) != ed25519.PublicKeySize ||
		keys.Registrar.Equal(j.key) || update == nil || previous.Head() != restricted.Roster.Previous ||
		previous.Roster.Previous.Vault != j.vault || !ed25519.Verify(keys.Registrar, canonical(rosterDomain, previous.Roster), previous.Signature) ||
		!ed25519.Verify(keys.Registrar, canonical(rosterDomain, restricted.Roster), restricted.Signature) {
		return DirectoryHead{}, ErrDenied
	}
	retired, kept, err := removedRecipients(keys.Registrar, j.vault, previous.Roster.Members, restricted.Roster.Members)
	if err != nil {
		return DirectoryHead{}, err
	}
	j.sending.Lock()
	defer j.sending.Unlock()
	confirmed, err := update(restricted)
	if err != nil {
		return DirectoryHead{}, err
	}
	if confirmed != restricted.Head() {
		return DirectoryHead{}, ErrDenied
	}
	err = j.db.Update(func(tx *bolt.Tx) error {
		banned, err := tx.CreateBucketIfNotExists(retiredReaders)
		if err != nil {
			return err
		}
		for fp := range retired {
			if err := banned.Put(fp[:], confirmed.Digest[:]); err != nil {
				return err
			}
		}
		tasks, err := tx.CreateBucketIfNotExists(rotationTasks)
		if err != nil {
			return err
		}
		// Take a stable snapshot before modifying the head bucket.
		records, err := j.allRecords(tx)
		if err != nil {
			return err
		}
		for _, row := range records {
			if row.Manifest.Deleted {
				continue
			}
			head, err := verifiedHead(row, Authority{Vault: j.vault, Publisher: j.key, Writer: Fingerprint(keys.Writer.Recipient()), Recovery: Fingerprint(keys.Recovery)})
			if err != nil {
				return err
			}
			readers := row.Manifest.Recipients[2:]
			if !slices.ContainsFunc(readers, func(fp Digest) bool { return retired[fp] }) {
				continue
			}
			var remaining []*age.HybridRecipient
			for _, fp := range readers {
				if retired[fp] {
					continue
				}
				if kept[fp] == nil {
					return ErrDenied
				}
				remaining = append(remaining, kept[fp])
			}
			next, err := j.reseal(head, row, keys.Publisher, keys.Writer, keys.Recovery, remaining)
			if err != nil {
				return err
			}
			fresh, err := j.storeIn(tx, next, true)
			if err != nil {
				return err
			}
			if err := saveTask(tasks, RotationTask{RevokedAt: confirmed, Reencrypted: fresh}); err != nil {
				return err
			}
		}
		return nil
	})
	return confirmed, err
}

// A restriction may only remove existing, verified pairs. Newly enrolled
// readers need separate grants for each entry.
func removedRecipients(registrar ed25519.PublicKey, vault ID, before, after []Enrollment) (map[Digest]bool, map[Digest]*age.HybridRecipient, error) {
	if len(before) > maxRecipients-2 || len(after) >= len(before) {
		return nil, nil, ErrDenied
	}
	former := map[Digest]ed25519.PublicKey{}
	retired := map[Digest]bool{}
	kept := map[Digest]*age.HybridRecipient{}
	for _, member := range before {
		r, err := member.Verify(vault, registrar)
		if err != nil || retired[Fingerprint(r)] {
			return nil, nil, ErrDenied
		}
		fp := Fingerprint(r)
		former[fp], retired[fp] = member.Device.Authentication, true
	}
	for _, member := range after {
		r, err := member.Verify(vault, registrar)
		if err != nil {
			return nil, nil, ErrDenied
		}
		fp := Fingerprint(r)
		if !retired[fp] || !member.Device.Authentication.Equal(former[fp]) {
			return nil, nil, ErrDenied
		}
		delete(retired, fp)
		kept[fp] = r
	}
	return retired, kept, nil
}

func saveTask(bucket *bolt.Bucket, task RotationTask) error {
	data, err := json.Marshal(task)
	if err != nil {
		return err
	}
	return bucket.Put(task.Reencrypted.Entry[:], data)
}

func (j *Journal) Rotations() ([]RotationTask, error) {
	var tasks []RotationTask
	err := j.db.View(func(tx *bolt.Tx) error {
		b := tx.Bucket(rotationTasks)
		if b == nil {
			return nil
		}
		return b.ForEach(func(k, v []byte) error {
			var task RotationTask
			if !exactRow(v, &task) || task.Reencrypted.Vault != j.vault || !bytes.Equal(k, task.Reencrypted.Entry[:]) {
				return ErrDenied
			}
			tasks = append(tasks, task)
			return nil
		})
	})
	return tasks, err
}

func rotationMessage(p Permit, candidate Checkpoint, endpoint string) []byte {
	return canonical("paseo/vault/verify-source-rotation/v1", struct {
		Permit    Permit
		Candidate Checkpoint
		Endpoint  string
	}{p, candidate, endpoint})
}

// ApproveRotation authorizes a pair of fixed, read-only checks on one service.
// The owner changes the source through its own protected administration path.
func ApproveRotation(p Permit, candidate Checkpoint, endpoint string, signer ed25519.PrivateKey) (SignedPermit, error) {
	if _, err := healthEndpoint(endpoint); err != nil || candidate.Reference != p.Head.Reference || candidate.Deleted ||
		candidate.Revision != p.Head.Revision+1 || candidate.Generation != p.Head.Generation+1 || candidate.Digest == (Digest{}) {
		return SignedPermit{}, ErrDenied
	}
	return approve(p, rotationMessage(p, candidate, endpoint), signer)
}

func (j *Journal) RotationResult(request ID) (RotationReceipt, error) {
	var r RotationReceipt
	err := j.db.View(func(tx *bolt.Tx) error {
		b := tx.Bucket(rotationAttempts)
		if b == nil || !exactRow(b.Get(request[:]), &r) || r.Request != request || r.Previous.Vault != j.vault {
			return ErrDenied
		}
		return nil
	})
	return r, err
}

// VerifyRotation runs only on the management device. A rejection of the old
// value and a successful check of the new value must both be observed before
// committing the exact approved ciphertext. An inconclusive check keeps the task.
func (j *Journal) VerifyRotation(ctx context.Context, e *Executor, binding Binding, signed SignedPermit, proposed Record) (RotationReceipt, error) {
	p := signed.Permit
	if e == nil || e.Identity == nil || !e.RecordSigner.Equal(j.key) || p.Head.Vault != j.vault {
		return RotationReceipt{}, ErrDenied
	}
	registered := e.Targets[binding.Target]
	endpoint, err := healthEndpoint(registered)
	if err != nil {
		return RotationReceipt{}, ErrDenied
	}
	next, err := Advance(p.Head, proposed, j.key)
	if err != nil || next.Deleted || next.Revision <= p.Head.Revision {
		return RotationReceipt{}, ErrDenied
	}
	message := rotationMessage(p, next, registered)
	result := RotationReceipt{Request: p.Request, Previous: p.Head, Candidate: next, Result: "retry"}
	err = e.execute(ctx, binding, signed, message, "api", func(ctx context.Context, old Value) error {
		head, row, err := j.Read(p.Head.Reference, p.Device)
		if err != nil || head != p.Head || row.Manifest.Recipients[0] != p.Device ||
			!slices.Equal(row.Manifest.Recipients, proposed.Manifest.Recipients) {
			return ErrDenied
		}
		if err := j.db.View(func(tx *bolt.Tx) error {
			_, err := pendingRotation(tx, head)
			return err
		}); err != nil {
			return err
		}
		fresh, err := openCurrent(next, proposed, j.key, e.Identity)
		if err != nil {
			return ErrDenied
		}
		defer clear(fresh.Secret)
		if fresh.Kind != old.Kind || fresh.Account != old.Account || fresh.Target != old.Target || bytes.Equal(fresh.Secret, old.Secret) {
			return ErrDenied
		}
		code, checkErr := e.requestHealth(ctx, endpoint, old)
		if checkErr == nil && code == 401 {
			current, _, err := e.Current(ctx, binding, p.Head.Reference)
			if err != nil || current != head || ctx.Err() != nil {
				result.Result = "interrupted"
			} else {
				code, checkErr = e.requestHealth(ctx, endpoint, fresh)
				if checkErr == nil && code >= 200 && code < 300 {
					result.Result = "verified"
				}
			}
		}
		if errors.Is(checkErr, ErrTargetProxy) {
			result.Result = "proxy_failure"
		}
		result.CheckedAt = time.Now().Unix()
		return j.recordRotation(result, proposed)
	})
	if err != nil {
		return RotationReceipt{}, err
	}
	return result, nil
}

func rotationFor(tx *bolt.Tx, entry ID) (RotationTask, bool, error) {
	var task RotationTask
	tasks := tx.Bucket(rotationTasks)
	if tasks == nil || tasks.Get(entry[:]) == nil {
		return task, false, nil
	}
	if !exactRow(tasks.Get(entry[:]), &task) || task.Reencrypted.Entry != entry {
		return RotationTask{}, false, ErrDenied
	}
	return task, true, nil
}

func pendingRotation(tx *bolt.Tx, head Checkpoint) (RotationTask, error) {
	task, ok, err := rotationFor(tx, head.Entry)
	if err != nil || !ok || task.Reencrypted != head || task.Verified != (Checkpoint{}) {
		return RotationTask{}, ErrDenied
	}
	return task, nil
}

func (j *Journal) recordRotation(r RotationReceipt, proposed Record) error {
	return j.db.Update(func(tx *bolt.Tx) error {
		task, err := pendingRotation(tx, r.Previous)
		if err != nil {
			return err
		}
		b, err := tx.CreateBucketIfNotExists(rotationAttempts)
		if err != nil {
			return err
		}
		if b.Get(r.Request[:]) != nil {
			return ErrDenied
		}
		if r.Result == "verified" {
			head, err := j.storeIn(tx, proposed, true)
			if err != nil || head != r.Candidate {
				return ErrDenied
			}
			task.Verified = head
			if err := saveTask(tx.Bucket(rotationTasks), task); err != nil {
				return err
			}
		}
		data, err := json.Marshal(r)
		if err != nil {
			return err
		}
		return b.Put(r.Request[:], data)
	})
}
