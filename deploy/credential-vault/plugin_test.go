package credentialvault

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// TestPluginHealth supplies a synthetic host over inherited pipes. Only the Go
// process knows the value, permit, signing keys and registered destination.
func TestPluginHealth(t *testing.T) {
	if os.Getenv("PASEO_VAULT_PLUGIN_CHECK") != "1" {
		t.Skip("enable the Node integration in a prepared plugin checkout")
	}
	secret := rand.Text()
	e, permit, approver, publisher := signedCheckFixture(t, Value{Kind: "api", Target: randomID(), Secret: []byte(secret)})
	var calls atomic.Int32
	target := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		calls.Add(1)
		if req.Method != "GET" || req.URL.RequestURI() != "/health" || req.Header.Get("Authorization") != "Bearer "+secret {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		w.Header().Set("X-Private", secret)
		io.WriteString(w, secret)
	}))
	defer target.Close()
	endpoint := target.URL + "/health"
	e.Targets = map[ID]string{permit.Target: endpoint}
	e.Roots = x509.NewCertPool()
	e.Roots.AddCert(target.Certificate())

	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	root := t.TempDir()
	writer, err := OpenJournal(filepath.Join(root, "writer.db"), permit.Head.Vault, e.RecordSigner)
	requireOK(t, err)
	defer writer.Close()
	relay, err := OpenJournal(filepath.Join(root, "relay.db"), permit.Head.Vault, e.RecordSigner)
	requireOK(t, err)
	defer relay.Close()
	_, row, err := e.Current(ctx, permit.Binding, permit.Head.Reference)
	requireOK(t, err)
	scope := "project:" + hex.EncodeToString(permit.Project[:])
	_, err = writer.CommitLinked(row, LinkTarget{Scope: scope, Purpose: "https_health"})
	requireOK(t, err)
	requireOK(t, writer.Flush(relay.Publish))
	e.Current = func(ctx context.Context, binding Binding, ref Reference) (Checkpoint, Record, error) {
		if ctx.Err() != nil || binding != permit.Binding {
			return Checkpoint{}, Record{}, ErrDenied
		}
		return relay.Read(ref, binding.Device)
	}
	pluginRoot := filepath.Join(root, "plugin")
	requireOK(t, os.Mkdir(pluginRoot, 0700))
	cmd := exec.CommandContext(ctx, "node", "--experimental-strip-types", "--disable-warning=ExperimentalWarning",
		"../../tests/fixtures/credential-check.mjs", pluginRoot)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	input, err := cmd.StdinPipe()
	requireOK(t, err)
	output, err := cmd.StdoutPipe()
	requireOK(t, err)
	requireOK(t, cmd.Start())
	defer func() {
		if cmd.ProcessState == nil {
			cancel()
			cmd.Wait()
		}
	}()

	clean := func(kind string, data []byte) {
		t.Helper()
		for _, marker := range []string{secret, hex.EncodeToString([]byte(secret)), base64.RawStdEncoding.EncodeToString([]byte(secret)),
			base64.RawURLEncoding.EncodeToString([]byte(secret))} {
			if bytes.Contains(data, []byte(marker)) {
				t.Fatalf("synthetic value in %s", kind)
			}
		}
	}
	send := func(value any) {
		t.Helper()
		data, err := json.Marshal(value)
		requireOK(t, err)
		clean("host reply", data)
		_, err = input.Write(append(data, '\n'))
		requireOK(t, err)
	}
	lines := bufio.NewScanner(output)
	lines.Buffer(nil, 1<<20)
	receive := func() []byte {
		t.Helper()
		if !lines.Scan() {
			t.Fatal("plugin did not complete the expected exchange")
		}
		clean("plugin message", lines.Bytes())
		return lines.Bytes()
	}
	encode := func(id ID) string { return hex.EncodeToString(id[:]) }
	binding := map[string]any{
		"hostId": "isolated", "botId": encode(permit.Bot), "sessionId": encode(permit.Session),
		"workspaceId": "demo", "turnId": "turn", "taskId": encode(permit.Task),
		"assignmentId": encode(permit.Assignment), "scope": scope, "background": true,
	}
	ref := encode(permit.Head.Entry)
	send(map[string]any{"binding": binding, "ref": ref})
	commit := func(_ context.Context, link KCLink, seq uint64) bool {
		send(map[string]any{"link": link, "sequence": seq})
		return string(receive()) == fmt.Sprintf(`{"committed":%d}`, seq)
	}
	// Lose the first receipt after the actual KC write and repeat the same link.
	requireDenied(t, writer.FlushLinks(ctx, func(ctx context.Context, link KCLink, seq uint64) bool {
		if !commit(ctx, link, seq) {
			t.Fatal("KC did not acknowledge the first projection")
		}
		return false
	}))
	requireOK(t, writer.FlushLinks(ctx, commit))
	var intent map[string]any
	requireOK(t, json.Unmarshal(receive(), &intent))
	request, _ := intent["requestId"].(string)
	requestID, err := hex.DecodeString(strings.ReplaceAll(request, "-", ""))
	if err != nil || len(requestID) != len(permit.Request) {
		t.Fatal("invalid request")
	}
	copy(permit.Request[:], requestID)
	delete(intent, "requestId")
	binding["action"], binding["ref"], binding["revision"] = "https_health", ref, 1
	expected, _ := json.Marshal(binding)
	actual, _ := json.Marshal(intent)
	if !bytes.Equal(expected, actual) {
		t.Fatal("unexpected task, reference or operation")
	}
	signed, err := ApproveHealthAt(permit, endpoint, approver)
	requireOK(t, err)
	send(map[string]any{"requestId": request, "expiresAt": permit.Expires * 1000})
	if string(receive()) != fmt.Sprintf(`{"execute":"%s"}`, request) {
		t.Fatal("missing execution request")
	}
	code, err := e.HealthAt(ctx, permit.Binding, signed)
	requireOK(t, err)
	if code != http.StatusOK || calls.Load() != 1 {
		t.Fatal("unexpected downstream receipt")
	}
	send(map[string]any{"state": "complete", "code": code})
	deletion, err := Delete(permit.Head, publisher)
	requireOK(t, err)
	_, err = writer.Commit(deletion)
	requireOK(t, err)
	requireOK(t, writer.Flush(relay.Publish))
	requireOK(t, writer.Flush(func(Record) (Checkpoint, error) {
		t.Fatal("outstanding relay publication")
		return Checkpoint{}, ErrDenied
	}))
	requireOK(t, writer.FlushLinks(ctx, commit))
	pending, err := writer.PendingLinks()
	requireOK(t, err)
	if pending != 0 {
		t.Fatal("credential withdrawal was not acknowledged")
	}
	relayData, err := os.ReadFile(filepath.Join(root, "relay.db"))
	requireOK(t, err)
	if bytes.Contains(relayData, []byte(scope)) || bytes.Contains(relayData, linkTargets) {
		t.Fatal("link metadata reached the relay")
	}
	requireOK(t, input.Close())
	var evidence struct {
		Status          int
		MCP             bool
		ExtractionCalls int
		Manifest        string
		Timeline        json.RawMessage
	}
	requireOK(t, json.Unmarshal(receive(), &evidence))
	if evidence.Status != 200 || evidence.MCP != (os.Getenv("PASEO_VAULT_KC_CHECK") == "1") ||
		evidence.ExtractionCalls != 0 || !strings.Contains(evidence.Manifest, "demo memory") ||
		!bytes.Contains(evidence.Timeline, []byte("bot_credentials")) {
		t.Fatal("missing projection, export or extraction evidence")
	}
	if lines.Scan() || lines.Err() != nil {
		t.Fatal("unexpected plugin output")
	}
	err = cmd.Wait()
	clean("stderr", stderr.Bytes())
	requireOK(t, err)
	clean("arguments", []byte(strings.Join(cmd.Args, " ")))
	for _, folder := range []string{root, e.Receipts} {
		requireOK(t, filepath.WalkDir(folder, func(path string, item os.DirEntry, err error) error {
			if err != nil || item.IsDir() {
				return err
			}
			data, err := os.ReadFile(path)
			if err == nil {
				clean("test files", data)
			}
			return err
		}))
	}
	_, err = e.HealthAt(ctx, permit.Binding, signed)
	requireDenied(t, err)
	permit.Request = randomID()
	fresh, err := ApproveHealthAt(permit, endpoint, approver)
	requireOK(t, err)
	_, err = e.HealthAt(ctx, permit.Binding, fresh)
	requireDenied(t, err)
	if calls.Load() != 1 {
		t.Fatal("replayed request reached target")
	}
}
