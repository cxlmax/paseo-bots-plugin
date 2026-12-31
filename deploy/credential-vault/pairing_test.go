package credentialvault

import (
	"testing"
	"time"
)

func TestPairing(t *testing.T) {
	vault := randomID()
	auth, secret := signingKeys(t)
	roster, management := signingKeys(t)
	other, foreign := signingKeys(t)
	recipient := device(t)
	d := Device{Vault: vault, Authentication: auth, Recipient: recipient.Recipient().String()}
	matched := d.Fingerprint()
	substituted := d
	substituted.Authentication = other
	_, _, err := BeginPairing(substituted, matched)
	requireDenied(t, err)
	_, _, err = BeginPairing(d, Digest{})
	requireDenied(t, err)
	pending, challenge, err := BeginPairing(d, matched)
	requireOK(t, err)
	_, err = ProvePairing(challenge, vault, foreign, recipient)
	requireDenied(t, err)
	_, err = ProvePairing(challenge, vault, secret, device(t))
	requireDenied(t, err)
	proof, err := ProvePairing(challenge, vault, secret, recipient)
	requireOK(t, err)
	pair, err := pending.Approve(proof, management)
	requireOK(t, err)
	_, err = pending.Approve(proof, management)
	requireDenied(t, err)
	who, err := pair.Verify(vault, roster)
	requireOK(t, err)
	if who.String() != d.Recipient {
		t.Fatal("different recipient")
	}
	_, err = pair.Verify(randomID(), roster)
	requireDenied(t, err)
	_, err = pair.Verify(vault, other)
	requireDenied(t, err)
	otherPair, _, err := BeginPairing(d, matched)
	requireOK(t, err)
	_, err = otherPair.Approve(proof, management)
	requireDenied(t, err)
	expired, challenge, err := BeginPairing(d, matched)
	requireOK(t, err)
	proof, err = ProvePairing(challenge, vault, secret, recipient)
	requireOK(t, err)
	expired.expires = time.Now().Unix() - 1
	_, err = expired.Approve(proof, management)
	requireDenied(t, err)
	pair.Device.Recipient = device(t).Recipient().String()
	_, err = pair.Verify(vault, roster)
	requireDenied(t, err)
}
