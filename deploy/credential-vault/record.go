// Package credentialvault implements the encrypted record format for an isolated
// credential service. Its types are deliberately independent of the KC schema.
package credentialvault

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"io"
	"slices"
	"unicode/utf8"

	"filippo.io/age"
)

var ErrDenied = errors.New("credential operation denied")

const maxValue = 64 << 10
const maxEnvelope = 512 << 10
const maxRecipients = 64
const recordDomain = "paseo/vault/record/v1"

type ID [16]byte
type Digest [32]byte

type Reference struct {
	Vault ID
	Entry ID
}

type Header struct {
	Reference
	Revision   uint64
	Generation uint64
	Previous   Digest
	Recipients []Digest
	Deleted    bool
}

type Manifest struct {
	Header
	CiphertextHash Digest
}

type Record struct {
	Manifest   Manifest
	Ciphertext []byte
	Signature  []byte
}

// A checkpoint comes from trusted storage independent of the relay.
type Checkpoint struct {
	Reference
	Revision   uint64
	Generation uint64
	Digest     Digest
	Deleted    bool
}

// Value is private to the service. A target is an opaque key into its own
// approved target registry. No URL, SQL or command is accepted from a Bot.
type Value struct {
	Kind    string
	Target  ID
	Account string
	Secret  []byte
}

func (v Value) valid() bool {
	switch v.Kind {
	case "api", "login", "ssh", "database":
	default:
		return false
	}
	return v.Target != (ID{}) && len(v.Secret) > 0 && len(v.Secret) <= maxValue &&
		len(v.Account) <= 4096 && utf8.ValidString(v.Account)
}

type payload struct {
	Header Header
	Value  Value
}

func canonical(domain string, value any) []byte {
	// All signed objects use fixed structs with bounded fields and no maps.
	encoded, err := json.Marshal(value)
	if err != nil {
		panic("invalid signing schema")
	}
	return append([]byte(domain+"\x00"), encoded...)
}

func Fingerprint(recipient *age.HybridRecipient) Digest {
	return sha256.Sum256([]byte(recipient.String()))
}

func nextHeader(previous Checkpoint, recipients []*age.HybridRecipient, deleted bool) (Header, []age.Recipient, error) {
	if previous.Vault == (ID{}) || previous.Entry == (ID{}) || previous.Deleted ||
		(previous.Revision == 0) != (previous.Digest == (Digest{})) || previous.Generation != previous.Revision ||
		previous.Revision == ^uint64(0) {
		return Header{}, nil, ErrDenied
	}
	if deleted && (previous.Revision == 0 || len(recipients) != 0) {
		return Header{}, nil, ErrDenied
	}
	if !deleted && (len(recipients) < 2 || len(recipients) > maxRecipients) {
		return Header{}, nil, ErrDenied
	}
	header := Header{Reference: previous.Reference, Revision: previous.Revision + 1,
		Generation: previous.Generation + 1, Previous: previous.Digest, Deleted: deleted}
	var targets []age.Recipient
	for _, recipient := range recipients {
		if recipient == nil {
			return Header{}, nil, ErrDenied
		}
		fingerprint := Fingerprint(recipient)
		if slices.Contains(header.Recipients, fingerprint) {
			return Header{}, nil, ErrDenied
		}
		header.Recipients = append(header.Recipients, fingerprint)
		targets = append(targets, recipient)
	}
	return header, targets, nil
}

// Seal always includes the writing device and the independent recovery identity.
// The caller admits only recipients from the verified, approved device roster.
func Seal(previous Checkpoint, signer ed25519.PrivateKey, writer, recovery *age.HybridRecipient, readers []*age.HybridRecipient, value Value) (Record, error) {
	if !value.valid() || len(signer) != ed25519.PrivateKeySize || len(readers) > maxRecipients-2 {
		return Record{}, ErrDenied
	}
	header, targets, err := nextHeader(previous, append([]*age.HybridRecipient{writer, recovery}, readers...), false)
	if err != nil {
		return Record{}, err
	}
	var output bytes.Buffer
	stream, err := age.Encrypt(&output, targets...)
	if err != nil {
		return Record{}, ErrDenied
	}
	plain, err := json.Marshal(payload{Header: header, Value: value})
	if err != nil {
		return Record{}, ErrDenied
	}
	defer clear(plain)
	if _, err = stream.Write(plain); err != nil {
		return Record{}, ErrDenied
	}
	if err = stream.Close(); err != nil || output.Len() > maxEnvelope {
		return Record{}, ErrDenied
	}
	return sign(header, output.Bytes(), signer), nil
}

func Delete(previous Checkpoint, signer ed25519.PrivateKey) (Record, error) {
	if len(signer) != ed25519.PrivateKeySize {
		return Record{}, ErrDenied
	}
	header, _, err := nextHeader(previous, nil, true)
	if err != nil {
		return Record{}, err
	}
	return sign(header, nil, signer), nil
}

func sign(header Header, ciphertext []byte, signer ed25519.PrivateKey) Record {
	manifest := Manifest{Header: header, CiphertextHash: sha256.Sum256(ciphertext)}
	return Record{Manifest: manifest, Ciphertext: ciphertext, Signature: ed25519.Sign(signer, canonical(recordDomain, manifest))}
}

// Advance accepts the next revision or an exact replay after a lost receipt.
// A deleted identifier is terminal. Re-creation needs a new random identifier.
func Advance(previous Checkpoint, record Record, public ed25519.PublicKey) (Checkpoint, error) {
	m := record.Manifest
	if len(public) != ed25519.PublicKeySize || m.Reference != previous.Reference ||
		m.Vault == (ID{}) || m.Entry == (ID{}) || m.Revision == 0 || m.Generation != m.Revision ||
		len(record.Ciphertext) > maxEnvelope || len(m.Recipients) > maxRecipients ||
		m.CiphertextHash != sha256.Sum256(record.Ciphertext) {
		return previous, ErrDenied
	}
	if m.Deleted {
		if m.Revision == 1 || len(record.Ciphertext) != 0 || len(m.Recipients) != 0 {
			return previous, ErrDenied
		}
	} else if len(m.Recipients) < 2 || len(record.Ciphertext) == 0 {
		return previous, ErrDenied
	}
	message := canonical(recordDomain, m)
	if !ed25519.Verify(public, message, record.Signature) {
		return previous, ErrDenied
	}
	next := Checkpoint{Reference: m.Reference, Revision: m.Revision, Generation: m.Generation, Digest: sha256.Sum256(message), Deleted: m.Deleted}
	if next == previous {
		return previous, nil
	}
	if previous.Deleted || previous.Revision+1 != m.Revision || previous.Generation+1 != m.Generation || previous.Digest != m.Previous {
		return previous, ErrDenied
	}
	return next, nil
}

// openCurrent consumes the authenticated stream to EOF before releasing a value.
// Checking against an exact checkpoint also rejects a signed but unseen revision.
func openCurrent(head Checkpoint, record Record, public ed25519.PublicKey, identity *age.HybridIdentity) (Value, error) {
	checked, err := Advance(head, record, public)
	if err != nil || head != checked || head.Deleted || identity == nil ||
		!slices.Contains(record.Manifest.Recipients, Fingerprint(identity.Recipient())) {
		return Value{}, ErrDenied
	}
	stream, err := age.Decrypt(bytes.NewReader(record.Ciphertext), identity)
	if err != nil {
		return Value{}, ErrDenied
	}
	plain, err := io.ReadAll(io.LimitReader(stream, maxEnvelope+1))
	defer clear(plain)
	if err != nil || len(plain) > maxEnvelope {
		return Value{}, ErrDenied
	}
	var p payload
	if json.Unmarshal(plain, &p) != nil || !p.Value.valid() ||
		!bytes.Equal(canonical(recordDomain, p.Header), canonical(recordDomain, record.Manifest.Header)) {
		clear(p.Value.Secret)
		return Value{}, ErrDenied
	}
	return p.Value, nil
}
