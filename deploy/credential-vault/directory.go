package credentialvault

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"maps"
	"slices"
	"sync"

	bolt "go.etcd.io/bbolt"
)

const authorityDomain = "paseo/vault/authority/v1"
const rosterDomain = "paseo/vault/roster/v1"

var rosterBucket = []byte("signed-rosters-v1")

// Authority is provisioned out of band. Only the offline root can delegate
// these three independent roles for a new vault.
type Authority struct {
	Vault       ID
	Publisher   ed25519.PublicKey
	WriterTLS   ed25519.PublicKey
	Registrar   ed25519.PublicKey
	Writer      Digest
	Recovery    Digest
	Replacement *RecoveryPolicy `json:",omitempty"`
}

type Delegation struct {
	Authority Authority
	Signature []byte
}

func (a Authority) valid(root ed25519.PublicKey) bool {
	if a.Vault == (ID{}) || a.Writer == (Digest{}) || a.Recovery == (Digest{}) || a.Writer == a.Recovery {
		return false
	}
	keys := []ed25519.PublicKey{root, a.Publisher, a.WriterTLS, a.Registrar}
	for i, key := range keys {
		if len(key) != ed25519.PublicKeySize || bytes.Equal(key, make([]byte, ed25519.PublicKeySize)) {
			return false
		}
		for _, prior := range keys[:i] {
			if key.Equal(prior) {
				return false
			}
		}
	}
	if a.Replacement != nil {
		if a.Replacement.Start == (Digest{}) || a.Replacement.Prior == (Digest{}) ||
			a.Replacement.excludes(a.Writer) || a.Replacement.excludes(a.Recovery) {
			return false
		}
		for _, key := range keys[1:] {
			if a.Replacement.excludes(sha256.Sum256(key)) {
				return false
			}
		}
	}
	return true
}

func Delegate(a Authority, root ed25519.PrivateKey) (Delegation, error) {
	if len(root) != ed25519.PrivateKeySize || !a.valid(root.Public().(ed25519.PublicKey)) {
		return Delegation{}, ErrDenied
	}
	return Delegation{a, ed25519.Sign(root, canonical(authorityDomain, a))}, nil
}

type DirectoryHead struct {
	Vault   ID
	Version uint64
	Digest  Digest
}

type Roster struct {
	Previous DirectoryHead
	Members  []Enrollment
}

type SignedRoster struct {
	Roster    Roster
	Signature []byte
}

func SignRoster(r Roster, registrar ed25519.PrivateKey) (SignedRoster, error) {
	if len(registrar) != ed25519.PrivateKeySize || r.Previous.Vault == (ID{}) || len(r.Members) > maxRecipients-2 {
		return SignedRoster{}, ErrDenied
	}
	for _, member := range r.Members {
		if _, err := member.Verify(r.Previous.Vault, registrar.Public().(ed25519.PublicKey)); err != nil {
			return SignedRoster{}, ErrDenied
		}
	}
	return SignedRoster{r, ed25519.Sign(registrar, canonical(rosterDomain, r))}, nil
}

func (r SignedRoster) Head() DirectoryHead {
	previous := r.Roster.Previous
	return DirectoryHead{previous.Vault, previous.Version + 1, sha256.Sum256(canonical(rosterDomain, r.Roster))}
}

type rosterState struct {
	head              DirectoryHead
	active            map[string]Digest
	retiredKeys       map[string]bool
	retiredRecipients map[Digest]bool
}

// Revoking either half of a pairing retires both. A replacement completes a
// fresh proof with new TLS and age keys, including after a relay restart.
func (s *rosterState) apply(row SignedRoster, a Authority, root ed25519.PublicKey) error {
	r := row.Roster
	if r.Previous != s.head || s.head.Version == ^uint64(0) || len(r.Members) > maxRecipients-2 ||
		!ed25519.Verify(a.Registrar, canonical(rosterDomain, r), row.Signature) {
		return ErrDenied
	}
	next := make(map[string]Digest)
	used := map[Digest]bool{a.Writer: true, a.Recovery: true}
	for _, member := range r.Members {
		recipient, err := member.Verify(a.Vault, a.Registrar)
		if err != nil {
			return ErrDenied
		}
		auth := member.Device.Authentication
		key, fp := string(auth), Fingerprint(recipient)
		if a.Replacement != nil && (a.Replacement.excludes(sha256.Sum256(auth)) || a.Replacement.excludes(fp)) {
			return ErrDenied
		}
		if auth.Equal(root) || auth.Equal(a.Registrar) || auth.Equal(a.Publisher) || auth.Equal(a.WriterTLS) ||
			used[fp] || next[key] != (Digest{}) || s.retiredKeys[key] || s.retiredRecipients[fp] {
			return ErrDenied
		}
		next[key], used[fp] = fp, true
	}
	for key, fp := range s.active {
		if next[key] == fp {
			continue
		}
		if next[key] != (Digest{}) || used[fp] {
			return ErrDenied
		}
	}
	for key, fp := range s.active {
		if next[key] != fp {
			s.retiredKeys[key], s.retiredRecipients[fp] = true, true
		}
	}
	s.active, s.head = next, row.Head()
	return nil
}

// Registry serializes access changes with reads and publications. Its journal
// is private so a network handler cannot bypass the live roster.
type Registry struct {
	mu        sync.RWMutex
	journal   *Journal
	authority Authority
	root      ed25519.PublicKey
	state     rosterState
	frozen    bool
}

// The initial head pins the entire delegation to the independently held root.
func (d Delegation) Initial(root ed25519.PublicKey) (DirectoryHead, error) {
	a := d.Authority
	if !a.valid(root) || !ed25519.Verify(root, canonical(authorityDomain, a), d.Signature) {
		return DirectoryHead{}, ErrDenied
	}
	return DirectoryHead{Vault: a.Vault, Digest: sha256.Sum256(canonical(authorityDomain, d))}, nil
}

// OpenRegistry verifies the entire roster chain and every retained head.
// The external floor must come from trusted provisioning or a newer receipt.
func OpenRegistry(path string, root ed25519.PublicKey, d Delegation, floor DirectoryHead) (*Registry, error) {
	initial, err := d.Initial(root)
	if err != nil || floor.Vault != initial.Vault || floor.Digest == (Digest{}) {
		return nil, ErrDenied
	}
	a := d.Authority
	a.Registrar, a.WriterTLS, a.Publisher = bytes.Clone(a.Registrar), bytes.Clone(a.WriterTLS), bytes.Clone(a.Publisher)
	if a.Replacement != nil {
		policy := *a.Replacement
		policy.Retired = slices.Clone(policy.Retired)
		a.Replacement = &policy
	}
	j, err := OpenJournal(path, a.Vault, a.Publisher)
	if err != nil {
		return nil, err
	}
	registry := &Registry{journal: j, root: bytes.Clone(root), authority: a,
		state: rosterState{head: initial, retiredKeys: make(map[string]bool), retiredRecipients: make(map[Digest]bool)}}
	err = j.db.Update(func(tx *bolt.Tx) error {
		meta := tx.Bucket([]byte("identity-v1"))
		if tx.Bucket(linkTargets) != nil {
			return ErrDenied
		}
		registry.frozen = meta.Get(frozenKey) != nil
		if a.Replacement != nil && !bytes.Equal(meta.Get(restoredKey), initial.Digest[:]) {
			return ErrDenied
		}
		old := meta.Get([]byte("delegation"))
		if old == nil {
			if floor != initial || tx.Bucket(outbox).Stats().KeyN != 0 {
				return ErrDenied
			}
			if a.Replacement == nil && tx.Bucket(heads).Stats().KeyN != 0 {
				return ErrDenied
			}
			if a.Replacement != nil {
				rows, err := j.currentRecords(tx)
				if err != nil || inventory(rows) != a.Replacement.Start {
					return ErrDenied
				}
			}
			if err := meta.Put([]byte("delegation"), initial.Digest[:]); err != nil {
				return err
			}
			if _, err := tx.CreateBucket(rosterBucket); err != nil {
				return err
			}
		} else if !bytes.Equal(old, initial.Digest[:]) || tx.Bucket(rosterBucket) == nil {
			return ErrDenied
		}
		seen := initial == floor
		err := tx.Bucket(rosterBucket).ForEach(func(k, v []byte) error {
			var row SignedRoster
			if len(k) != 8 || len(v) > maxWire || decodeMessage(bytes.NewReader(v), &row) != nil ||
				registry.state.apply(row, a, root) != nil || binary.BigEndian.Uint64(k) != registry.state.head.Version {
				return ErrDenied
			}
			seen = seen || registry.state.head == floor
			return nil
		})
		var expected []byte
		if registry.state.head != initial {
			expected = registry.state.head.Digest[:]
		}
		if err != nil || !seen || !bytes.Equal(meta.Get([]byte("roster-head")), expected) {
			return ErrDenied
		}
		return tx.Bucket(heads).ForEach(func(k, v []byte) error {
			if len(k) != 16 || len(v) > maxWire {
				return ErrDenied
			}
			_, err := j.decode(v, Reference{Vault: a.Vault, Entry: ID(k)})
			return err
		})
	})
	if err != nil {
		j.Close()
		return nil, err
	}
	return registry, nil
}

func (r *Registry) Close() error { return r.journal.Close() }

func (r *Registry) Head() DirectoryHead {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.state.head
}

func (r *Registry) Update(peer ed25519.PublicKey, row SignedRoster) (DirectoryHead, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.frozen || !peer.Equal(r.authority.WriterTLS) {
		return DirectoryHead{}, ErrDenied
	}
	encoded, err := json.Marshal(row)
	if err != nil || len(encoded) > maxWire {
		return DirectoryHead{}, ErrDenied
	}
	if row.Head() == r.state.head && ed25519.Verify(r.authority.Registrar, canonical(rosterDomain, row.Roster), row.Signature) {
		return r.state.head, nil
	}
	next := r.state
	next.retiredKeys = maps.Clone(next.retiredKeys)
	next.retiredRecipients = maps.Clone(next.retiredRecipients)
	if err := next.apply(row, r.authority, r.root); err != nil {
		return DirectoryHead{}, err
	}
	err = r.journal.db.Update(func(tx *bolt.Tx) error {
		key := binary.BigEndian.AppendUint64(nil, next.head.Version)
		if err := tx.Bucket(rosterBucket).Put(key, encoded); err != nil {
			return err
		}
		return tx.Bucket([]byte("identity-v1")).Put([]byte("roster-head"), next.head.Digest[:])
	})
	if err != nil {
		return DirectoryHead{}, err
	}
	r.state = next
	return next.head, nil
}

func (r *Registry) publish(peer ed25519.PublicKey, row Record) (Checkpoint, error) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	a := r.authority
	if r.frozen || !peer.Equal(a.WriterTLS) {
		return Checkpoint{}, ErrDenied
	}
	if !row.Manifest.Deleted {
		recipients := row.Manifest.Recipients
		if len(recipients) < 2 || len(recipients) > maxRecipients || recipients[0] != a.Writer || recipients[1] != a.Recovery {
			return Checkpoint{}, ErrDenied
		}
		active := slices.Collect(maps.Values(r.state.active))
		for i, fp := range recipients[2:] {
			if slices.Contains(recipients[:i+2], fp) {
				return Checkpoint{}, ErrDenied
			}
			if !slices.Contains(active, fp) {
				// The writer may have lost the last receipt before revoking
				// this reader. Acknowledge only the exact existing head.
				head, _, err := r.journal.Read(row.Manifest.Reference, a.Writer)
				if err != nil {
					return Checkpoint{}, ErrDenied
				}
				checked, err := Advance(head, row, a.Publisher)
				if err != nil || checked != head {
					return Checkpoint{}, ErrDenied
				}
				return head, nil
			}
		}
	}
	return r.journal.Publish(row)
}

func (r *Registry) fetch(peer ed25519.PublicKey, ref Reference) (Checkpoint, Record, error) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	fp, ok := r.state.active[string(peer)]
	if r.frozen || !ok {
		return Checkpoint{}, Record{}, ErrDenied
	}
	return r.journal.Read(ref, fp)
}
