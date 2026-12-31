package credentialvault

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"io"
	"sync"
	"time"

	"filippo.io/age"
)

// Pairing binds the independently compared fingerprint to both the TLS
// authentication key and the native age recipient. An existing Paseo route
// alone provides neither proof.
type Device struct {
	Vault          ID
	Authentication ed25519.PublicKey
	Recipient      string
}

func (d Device) Fingerprint() Digest {
	return sha256.Sum256(canonical("paseo/vault/device/v1", d))
}

type Challenge struct {
	Device     Digest
	Expires    int64
	Ciphertext []byte
}

type Pairing struct {
	mu       sync.Mutex
	device   Device
	expires  int64
	nonce    Digest
	consumed bool
}

type Enrollment struct {
	Device    Device
	Signature []byte
}

func BeginPairing(d Device, compared Digest) (*Pairing, Challenge, error) {
	if d.Vault == (ID{}) || len(d.Authentication) != ed25519.PublicKeySize || len(d.Recipient) > 4096 || d.Fingerprint() != compared {
		return nil, Challenge{}, ErrDenied
	}
	recipient, err := age.ParseHybridRecipient(d.Recipient)
	if err != nil {
		return nil, Challenge{}, ErrDenied
	}
	d.Authentication = bytes.Clone(d.Authentication)
	pending := &Pairing{device: d, expires: time.Now().Add(3 * time.Minute).Unix()}
	rand.Read(pending.nonce[:])
	var sealed bytes.Buffer
	stream, err := age.Encrypt(&sealed, recipient)
	if err != nil {
		return nil, Challenge{}, ErrDenied
	}
	if _, err = stream.Write(pending.nonce[:]); err != nil {
		return nil, Challenge{}, ErrDenied
	}
	if stream.Close() != nil {
		return nil, Challenge{}, ErrDenied
	}
	return pending, Challenge{Device: compared, Expires: pending.expires, Ciphertext: sealed.Bytes()}, nil
}

func proofData(device Digest, expires int64, nonce Digest) []byte {
	return canonical("paseo/vault/pairing/v1", struct {
		Device  Digest
		Expires int64
		Nonce   Digest
	}{device, expires, nonce})
}

func ProvePairing(challenge Challenge, vault ID, key ed25519.PrivateKey, identity *age.HybridIdentity) ([]byte, error) {
	if identity == nil || len(key) != ed25519.PrivateKeySize || len(challenge.Ciphertext) > maxEnvelope ||
		challenge.Expires <= time.Now().Unix() {
		return nil, ErrDenied
	}
	d := Device{Vault: vault, Recipient: identity.Recipient().String(), Authentication: key.Public().(ed25519.PublicKey)}
	if d.Fingerprint() != challenge.Device {
		return nil, ErrDenied
	}
	stream, err := age.Decrypt(bytes.NewReader(challenge.Ciphertext), identity)
	if err != nil {
		return nil, ErrDenied
	}
	nonce, err := io.ReadAll(io.LimitReader(stream, 33))
	defer clear(nonce)
	if err != nil || len(nonce) != 32 {
		return nil, ErrDenied
	}
	return ed25519.Sign(key, proofData(challenge.Device, challenge.Expires, Digest(nonce))), nil
}

// Approve is a single-use ceremony. Restarting a service drops pending
// challenges. The roster signer is independent of the device and writer.
func (p *Pairing) Approve(proof []byte, signer ed25519.PrivateKey) (Enrollment, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.consumed {
		return Enrollment{}, ErrDenied
	}
	p.consumed = true
	defer clear(p.nonce[:])
	if p.expires <= time.Now().Unix() || len(signer) != ed25519.PrivateKeySize || signer.Public().(ed25519.PublicKey).Equal(p.device.Authentication) ||
		!ed25519.Verify(p.device.Authentication, proofData(p.device.Fingerprint(), p.expires, p.nonce), proof) {
		return Enrollment{}, ErrDenied
	}
	return Enrollment{Device: p.device, Signature: ed25519.Sign(signer, canonical("paseo/vault/enrollment/v1", p.device))}, nil
}

// Verify returns a public recipient. Current roster membership and operation
// authorization are checked separately each time the credential is used.
func (e Enrollment) Verify(vault ID, root ed25519.PublicKey) (*age.HybridRecipient, error) {
	if len(root) != ed25519.PublicKeySize || e.Device.Vault != vault || len(e.Device.Recipient) > 4096 ||
		len(e.Device.Authentication) != ed25519.PublicKeySize ||
		!ed25519.Verify(root, canonical("paseo/vault/enrollment/v1", e.Device), e.Signature) {
		return nil, ErrDenied
	}
	recipient, err := age.ParseHybridRecipient(e.Device.Recipient)
	if err != nil {
		return nil, ErrDenied
	}
	return recipient, nil
}
