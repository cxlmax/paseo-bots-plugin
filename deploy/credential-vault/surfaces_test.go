package credentialvault

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"filippo.io/age"
)

// Each marker stays in this process. Scan the real transport, snapshots and
// child output, including expanded Bot packages, before reporting only counts.
func TestPrivateCredentialSurfaces(t *testing.T) {
	home := t.TempDir()
	vault := randomID()
	root, emergency := signingKeys(t)
	pub, signer := signingKeys(t)
	manager, _ := signingKeys(t)
	registrar, admin := signingKeys(t)
	readerKey, auth := signingKeys(t)
	a, b, recovery := device(t), device(t), device(t)
	delegation, err := Delegate(Authority{Vault: vault, Publisher: pub, WriterTLS: manager, Registrar: registrar,
		Writer: Fingerprint(a.Recipient()), Recovery: Fingerprint(recovery.Recipient())}, emergency)
	requireOK(t, err)
	initial, err := delegation.Initial(root)
	requireOK(t, err)
	relay, err := OpenRegistry(filepath.Join(home, "relay.db"), root, delegation, initial)
	requireOK(t, err)
	defer relay.Close()
	enrollment := enrollDevice(t, vault, auth, admin, b)
	roster, err := SignRoster(Roster{initial, []Enrollment{enrollment}}, admin)
	requireOK(t, err)
	directory, err := relay.Update(manager, roster)
	requireOK(t, err)
	writer, err := OpenJournal(filepath.Join(home, "writer.db"), vault, pub)
	requireOK(t, err)
	defer writer.Close()

	var needles [][]byte
	mark := func(raw []byte) {
		escaped, err := json.Marshal(string(raw))
		requireOK(t, err)
		needles = append(needles, raw, escaped[1:len(escaped)-1], []byte(hex.EncodeToString(raw)),
			[]byte(base64.RawStdEncoding.EncodeToString(raw)), []byte(base64.RawURLEncoding.EncodeToString(raw)))
	}
	check := func(surface string, data []byte) {
		t.Helper()
		for _, needle := range needles {
			if bytes.Contains(data, needle) {
				t.Fatalf("private marker in %s", surface)
			}
		}
	}
	purposes := map[string]string{"api": "https_health", "ssh": "ssh_status", "database": "database_check"}
	var records []Record
	expected := make(map[ID][32]byte)
	for _, kind := range []string{"login", "api", "ssh", "database"} {
		value := Value{Kind: kind, Target: randomID(), Account: rand.Text(), Secret: []byte(rand.Text())}
		if kind == "ssh" {
			_, key := signingKeys(t)
			value.Secret = keyPEM(t, key)
			block, _ := pem.Decode(value.Secret)
			mark(block.Bytes)
			mark(key.Seed())
		}
		mark([]byte(value.Account))
		mark(value.Secret)
		head := Checkpoint{Reference: Reference{Vault: vault, Entry: randomID()}}
		expected[head.Entry] = sha256.Sum256(value.Secret)
		record, err := Seal(head, signer, a.Recipient(), recovery.Recipient(), []*age.HybridRecipient{b.Recipient()}, value)
		requireOK(t, err)
		if purpose := purposes[kind]; purpose != "" {
			_, err = writer.CommitLinked(record, LinkTarget{Scope: "project:boundary", Purpose: purpose})
		} else {
			// Login records have no Bot operation or public projection.
			_, err = writer.Commit(record)
		}
		requireOK(t, err)
		records = append(records, record)
	}
	requireOK(t, writer.Flush(func(row Record) (Checkpoint, error) {
		return relay.publish(manager, row)
	}))
	for _, row := range records {
		head, current, err := relay.fetch(readerKey, row.Manifest.Reference)
		requireOK(t, err)
		for _, recipient := range []*age.HybridIdentity{b, recovery} {
			value, err := openCurrent(head, current, pub, recipient)
			requireOK(t, err)
			if sha256.Sum256(value.Secret) != expected[head.Entry] {
				t.Fatal("unrecognized private payload")
			}
			clear(value.Secret)
		}
	}
	var links []KCLink
	requireOK(t, writer.FlushLinks(t.Context(), func(_ context.Context, link KCLink, sequence uint64) bool {
		links = append(links, link)
		return sequence == 1
	}))
	if len(links) != len(purposes) {
		t.Fatal("unexpected number of public links")
	}
	point, err := writer.RecoveryPoint(directory)
	requireOK(t, err)
	companion, _, err := writer.BackupLinks(point)
	requireOK(t, err)
	check("private link backup", companion)
	snapshot, err := relay.FreezeForRecovery(point)
	requireOK(t, err)
	if len(snapshot.Records) != 4 {
		t.Fatal("missing encrypted backup record")
	}
	encoded, err := json.Marshal(snapshot)
	requireOK(t, err)
	check("relay backup", encoded)
	if bytes.Contains(encoded, []byte("project:boundary")) {
		t.Fatal("project metadata in relay backup")
	}
	input, err := json.Marshal(links)
	requireOK(t, err)
	check("projection", input)
	if os.Getenv("PASEO_VAULT_PLUGIN_CHECK") == "1" {
		ctx, cancel := context.WithTimeout(t.Context(), 45*time.Second)
		defer cancel()
		pluginRoot := filepath.Join(home, "plugin")
		requireOK(t, os.Mkdir(pluginRoot, 0700))
		cmd := exec.CommandContext(ctx, "node", "--experimental-strip-types", "--disable-warning=ExperimentalWarning",
			"../../tests/fixtures/credential-surfaces.mjs", pluginRoot)
		check("command line", []byte(strings.Join(cmd.Args, " ")))
		cmd.Stdin = bytes.NewReader(input)
		var stderr bytes.Buffer
		cmd.Stderr = &stderr
		output, err := cmd.Output()
		check("plugin error output", stderr.Bytes())
		check("plugin evidence", output)
		requireOK(t, err)
		var result struct {
			References, History, ToolCalls, ModelCalls, Exports, MCPReads int
		}
		requireOK(t, json.Unmarshal(output, &result))
		if result.References != 3 || result.History != 3 || result.ToolCalls != 3 || result.ModelCalls != 0 ||
			result.Exports < 1 || (os.Getenv("PASEO_VAULT_KC_CHECK") == "1" && result.MCPReads != 3) {
			t.Fatal("incomplete projection evidence")
		}
		t.Logf("references=%d history=%d checks=%d model_calls=%d expanded_files=%d mcp_reads=%d",
			result.References, result.History, result.ToolCalls, result.ModelCalls, result.Exports, result.MCPReads)
	}
	files := 0
	requireOK(t, filepath.WalkDir(home, func(path string, item os.DirEntry, err error) error {
		if err != nil || item.IsDir() {
			return err
		}
		data, err := os.ReadFile(path)
		if err == nil {
			check("persistent state", data)
			files++
		}
		return err
	}))
	t.Logf("encrypted_records=%d files=%d marker_hits=0", len(records), files)
}
