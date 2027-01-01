package credentialvault

import (
	"crypto/rand"
	"errors"
	"path/filepath"
	"testing"
)

func TestMigrationResumeAndWithdraw(t *testing.T) {
	vault := randomID()
	pub, sign := signingKeys(t)
	owner, approve := signingKeys(t)
	writer, recovery := device(t), device(t)
	filename := filepath.Join(t.TempDir(), "import.db")
	j, err := OpenJournal(filename, vault, pub)
	requireOK(t, err)
	defer func() { j.Close() }()
	for _, state := range []Disposition{Expired, FalsePositive, Unassigned, Archived} {
		c := Candidate{State: state}
		view, err := j.PreviewImport(c)
		requireOK(t, err)
		if view.State != state || view.Imported {
			t.Fatal("excluded source resolved")
		}
		_, err = ApproveImport(c, randomID(), start(), approve)
		requireDenied(t, err)
	}
	_, err = j.PreviewImport(Candidate{State: "other"})
	requireDenied(t, err)
	batch, other := randomID(), randomID()
	seal := func(head Checkpoint) Record {
		row, err := Seal(head, sign, writer.Recipient(), recovery.Recipient(), nil, Value{Kind: "api", Target: randomID(), Secret: []byte(rand.Text())})
		requireOK(t, err)
		return row
	}
	create := func(source, batch ID, version uint64) (ImportApproval, Record) {
		c := Candidate{Source: source, State: Available, Version: version}
		initial := Checkpoint{Reference: Reference{Vault: vault, Entry: randomID()}}
		row := seal(initial)
		head, err := Advance(initial, row, pub)
		requireOK(t, err)
		a, err := ApproveImport(c, batch, head, approve)
		requireOK(t, err)
		return a, row
	}
	first, row := create(randomID(), batch, 1)
	view, err := j.PreviewImport(first.Candidate)
	requireOK(t, err)
	if view.Imported || view.State != Available {
		t.Fatal("preview changed state")
	}
	missing := first
	missing.Signature = nil
	_, err = j.Import(missing, row, owner)
	requireDenied(t, err)
	swapped := first
	swapped.Batch = other
	_, err = j.Import(swapped, row, owner)
	requireDenied(t, err)
	_, err = j.Import(first, row, pub)
	requireDenied(t, err)
	receipt, err := j.Import(first, row, owner)
	requireOK(t, err)
	requireOK(t, j.Close())
	j, err = OpenJournal(filename, vault, pub)
	requireOK(t, err)
	again, body := create(first.Candidate.Source, other, 1)
	duplicate, err := j.Import(again, body, owner)
	requireOK(t, err)
	if receipt != duplicate {
		t.Fatal("retry acquired another batch's receipt")
	}
	updated, changed := create(first.Candidate.Source, batch, 2)
	view, err = j.PreviewImport(updated.Candidate)
	requireOK(t, err)
	if !view.Conflict {
		t.Fatal("source update missed")
	}
	_, err = j.Import(updated, changed, owner)
	if !errors.Is(err, ErrReview) {
		t.Fatal("source replacement accepted")
	}
	second, body := create(randomID(), batch, 1)
	_, err = j.Import(second, body, owner)
	requireOK(t, err)
	revised, err := j.Commit(seal(second.Head))
	requireOK(t, err)
	third, body := create(randomID(), other, 1)
	_, err = j.Import(third, body, owner)
	requireOK(t, err)
	for _, want := range []int{1, 0} {
		removed, review, err := j.WithdrawBatch(batch, sign)
		requireOK(t, err)
		if removed != want || review != 1 {
			t.Fatal("incorrect withdrawal")
		}
	}
	view, err = j.PreviewImport(first.Candidate)
	requireOK(t, err)
	if !view.Withdrawn || !view.Imported {
		t.Fatal("missing withdrawal")
	}
	_, err = j.Import(first, row, owner)
	requireDenied(t, err)
	reader := Fingerprint(writer.Recipient())
	_, _, err = j.Read(first.Head.Reference, reader)
	requireDenied(t, err)
	for _, want := range []Checkpoint{revised, third.Head} {
		got, _, err := j.Read(want.Reference, reader)
		requireOK(t, err)
		if got != want {
			t.Fatal("unrelated edit lost")
		}
	}
	replica, err := OpenJournal(filepath.Join(t.TempDir(), "replica.db"), vault, pub)
	requireOK(t, err)
	defer replica.Close()
	count := 0
	requireOK(t, j.Flush(func(row Record) (Checkpoint, error) { count++; return replica.Publish(row) }))
	if count != 5 {
		t.Fatalf("unexpected event count %d", count)
	}
	_, _, err = replica.Read(first.Head.Reference, reader)
	requireDenied(t, err)
}
