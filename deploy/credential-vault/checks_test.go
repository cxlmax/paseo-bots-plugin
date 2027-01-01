package credentialvault

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"sync/atomic"
	"testing"
	"time"

	"filippo.io/age"
	"golang.org/x/crypto/ssh"
)

func checkFixture(t *testing.T, value Value) (*Executor, Permit, ed25519.PrivateKey) {
	t.Helper()
	e, permit, approver, _ := signedCheckFixture(t, value)
	return e, permit, approver
}

func signedCheckFixture(t *testing.T, value Value) (*Executor, Permit, ed25519.PrivateKey, ed25519.PrivateKey) {
	t.Helper()
	writer, reader, recovery := device(t), device(t), device(t)
	pub, signer := signingKeys(t)
	authority, approver := signingKeys(t)
	binding := Binding{Owner: randomID(), Bot: randomID(), Project: randomID(), Session: randomID(), Task: randomID(),
		Assignment: randomID(), Target: value.Target, Device: Fingerprint(reader.Recipient())}
	before := start()
	row, err := Seal(before, signer, writer.Recipient(), recovery.Recipient(), []*age.HybridRecipient{reader.Recipient()}, value)
	requireOK(t, err)
	head, err := Advance(before, row, pub)
	requireOK(t, err)
	p := Permit{Binding: binding, Head: head, Request: randomID(), Issued: time.Now().Unix(), Expires: time.Now().Unix() + 90}
	e := &Executor{Identity: reader, RecordSigner: pub, ApprovalSigner: authority, Receipts: t.TempDir(),
		Current: func(ctx context.Context, actual Binding, ref Reference) (Checkpoint, Record, error) {
			if ref != head.Reference || actual != binding || ctx.Err() != nil {
				return Checkpoint{}, Record{}, ErrDenied
			}
			return head, row, nil
		}}
	return e, p, approver, signer
}

func keyPEM(t *testing.T, key any) []byte {
	t.Helper()
	der, err := x509.MarshalPKCS8PrivateKey(key)
	requireOK(t, err)
	return pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der})
}

func TestApprovedHealthDestination(t *testing.T) {
	value := Value{Kind: "api", Target: randomID(), Secret: []byte(rand.Text())}
	e, p, signer := checkFixture(t, value)
	var calls atomic.Int32
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		calls.Add(1)
		if req.URL.Path != "/health" || req.Header.Get("Authorization") != "Bearer "+string(value.Secret) {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		io.WriteString(w, req.Header.Get("Authorization"))
	}))
	defer server.Close()
	e.Roots = x509.NewCertPool()
	e.Roots.AddCert(server.Certificate())
	ctx := context.Background()
	endpoint := server.URL + "/health"
	signed, err := ApproveHealthAt(p, endpoint, signer)
	requireOK(t, err)
	e.Targets = map[ID]string{p.Target: "https://changed.invalid/health"}
	_, err = e.HealthAt(ctx, p.Binding, signed)
	requireDenied(t, err)
	e.Targets[p.Target] = endpoint
	legacy, err := ApproveHealth(p, signer)
	requireOK(t, err)
	_, err = e.HealthAt(ctx, p.Binding, legacy)
	requireDenied(t, err)
	code, err := e.HealthAt(ctx, p.Binding, signed)
	if code != 200 || err != nil || calls.Load() != 1 {
		t.Fatal("health destination was not bound to approval")
	}
	_, err = e.HealthAt(ctx, p.Binding, signed)
	requireDenied(t, err)
}

func TestControlledSSHStatus(t *testing.T) {
	_, privateHost := signingKeys(t)
	hostKey, err := ssh.NewSignerFromKey(privateHost)
	requireOK(t, err)
	clientPub, clientKey := signingKeys(t)
	allowed, err := ssh.NewPublicKey(clientPub)
	requireOK(t, err)
	var calls, logins atomic.Int32
	server := &ssh.ServerConfig{PublicKeyCallback: func(conn ssh.ConnMetadata, key ssh.PublicKey) (*ssh.Permissions, error) {
		if conn.User() != "probe" || !bytes.Equal(key.Marshal(), allowed.Marshal()) {
			return nil, ErrDenied
		}
		logins.Add(1)
		return nil, nil
	}}
	server.AddHostKey(hostKey)
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	requireOK(t, err)
	defer listener.Close()
	marker := rand.Text()
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go serveSSHCheck(conn, server, marker, &calls)
		}
	}()
	value := Value{Kind: "ssh", Target: randomID(), Account: "probe", Secret: keyPEM(t, clientKey)}
	e, p, signer := checkFixture(t, value)
	target := SSHHost{Host: "127.0.0.1", Port: uint16(listener.Addr().(*net.TCPAddr).Port), HostKey: sha256.Sum256(hostKey.PublicKey().Marshal())}
	e.SSHHosts = map[ID]SSHHost{p.Target: target}
	issue := func() SignedPermit {
		p.Request = randomID()
		s, err := ApproveSSHStatus(p, target, signer)
		requireOK(t, err)
		return s
	}
	ctx := context.Background()
	s := issue()
	wrong := p.Binding
	wrong.Assignment = randomID()
	requireDenied(t, e.SSHStatus(ctx, wrong, s))
	health, err := ApproveHealth(p, signer)
	requireOK(t, err)
	requireDenied(t, e.SSHStatus(ctx, p.Binding, health))
	changed := target
	changed.Port++
	e.SSHHosts[p.Target] = changed
	requireDenied(t, e.SSHStatus(ctx, p.Binding, s))
	e.SSHHosts[p.Target] = target
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	requireDenied(t, e.SSHStatus(cancelled, p.Binding, s))
	requireOK(t, e.SSHStatus(ctx, p.Binding, s))
	restarted := *e
	requireDenied(t, restarted.SSHStatus(ctx, p.Binding, s))
	before := logins.Load()
	target.HostKey[0] ^= 1
	e.SSHHosts[p.Target] = target
	err = e.SSHStatus(ctx, p.Binding, issue())
	if err != ErrCheckFailed || logins.Load() != before || calls.Load() != 1 {
		t.Fatal("unverified SSH host or repeated operation")
	}
	target.HostKey[0] ^= 1
	e.SSHHosts[p.Target] = target
	current := e.Current
	reads := 0
	e.Current = func(ctx context.Context, b Binding, r Reference) (Checkpoint, Record, error) {
		reads++
		if reads == 2 {
			return Checkpoint{}, Record{}, ErrDenied
		}
		return current(ctx, b, r)
	}
	requireDenied(t, e.SSHStatus(ctx, p.Binding, issue()))
	if reads != 2 || calls.Load() != 1 {
		t.Fatal("revoked assignment reached SSH")
	}
}

func serveSSHCheck(conn net.Conn, server *ssh.ServerConfig, marker string, calls *atomic.Int32) {
	defer conn.Close()
	conn.SetDeadline(time.Now().Add(10 * time.Second))
	session, channels, requests, err := ssh.NewServerConn(conn, server)
	if err != nil {
		return
	}
	defer session.Close()
	go ssh.DiscardRequests(requests)
	for c := range channels {
		if c.ChannelType() != "session" {
			c.Reject(ssh.UnknownChannelType, "unsupported")
			continue
		}
		ch, requests, err := c.Accept()
		if err != nil {
			return
		}
		defer ch.Close()
		for req := range requests {
			var payload struct{ Command string }
			if req.Type != "exec" || ssh.Unmarshal(req.Payload, &payload) != nil || payload.Command != "systemctl is-system-running --quiet" {
				req.Reply(false, nil)
				return
			}
			calls.Add(1)
			req.Reply(true, nil)
			io.WriteString(ch, marker)
			io.WriteString(ch.Stderr(), marker)
			ch.SendRequest("exit-status", false, ssh.Marshal(struct{ Status uint32 }{0}))
			ch.Close()
			break
		}
	}
}

func TestFixedCheckProxy(t *testing.T) {
	for _, key := range []string{"https_proxy", "HTTPS_PROXY", "http_proxy", "HTTP_PROXY", "all_proxy", "ALL_PROXY", "no_proxy", "NO_PROXY", "PGSERVICE"} {
		t.Setenv(key, "")
	}
	var hits atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		hits.Add(1)
		if req.Method != "CONNECT" || req.Host != "checks.invalid:22" {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		conn, _, err := w.(http.Hijacker).Hijack()
		if err == nil {
			defer conn.Close()
			io.WriteString(conn, "HTTP/1.1 200 OK\r\n\r\nSSH-2.0-ready\r\n")
		}
	}))
	defer server.Close()
	t.Setenv("all_proxy", server.URL)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	stream, err := dialTarget(ctx, "checks.invalid:22")
	requireOK(t, err)
	banner, err := io.ReadAll(stream)
	stream.Close()
	if err != nil || string(banner) != "SSH-2.0-ready\r\n" {
		t.Fatal("CONNECT dropped the server greeting")
	}
	_, err = dialTarget(ctx, "checks.invalid:2222")
	if !errors.Is(err, ErrTargetProxy) {
		t.Fatal("CONNECT rejection was not reported")
	}
	value := Value{Kind: "database", Target: randomID(), Account: "reader", Secret: []byte(rand.Text())}
	e, p, signer := checkFixture(t, value)
	target := Database{Host: "checks.invalid", Port: 5432, Name: "lab", Certificate: sha256.Sum256([]byte("test"))}
	e.Roots = x509.NewCertPool()
	e.Databases = map[ID]Database{p.Target: target}
	signed, err := ApproveDatabaseCheck(p, target, signer)
	requireOK(t, err)
	err = e.DatabaseCheck(ctx, p.Binding, signed)
	if !errors.Is(err, ErrTargetProxy) || hits.Load() != 3 {
		t.Fatal("database proxy rejection was not reported")
	}
	t.Setenv("NO_PROXY", "checks.invalid")
	req, err := http.NewRequest("GET", "https://checks.invalid:5432/", nil)
	requireOK(t, err)
	selected, err := proxy(req)
	if selected != nil || err != nil {
		t.Fatal("explicit proxy exclusion ignored")
	}
}

// Point PASEO_VAULT_PG_BIN at an extracted PostgreSQL installation. The test
// owns its ephemeral cluster. It never connects to an existing database.
func TestPostgreSQLReadOnly(t *testing.T) {
	bin := os.Getenv("PASEO_VAULT_PG_BIN")
	if bin == "" {
		t.Skip("set PASEO_VAULT_PG_BIN for the PostgreSQL integration test")
	}
	t.Setenv("PGSERVICE", "")
	dir := t.TempDir()
	data := filepath.Join(dir, "cluster")
	secret := rand.Text()
	init := exec.Command(filepath.Join(bin, "initdb"), "-D", data, "--auth-host=scram-sha-256", "--auth-local=peer", "--no-locale", "--username=bootstrap", "--pwfile=/dev/stdin")
	init.Stdin = bytes.NewBufferString(rand.Text() + "\n")
	requireOK(t, init.Run())
	// Provision a separate unprivileged login over stdin before opening a listener.
	setup := exec.Command(filepath.Join(bin, "postgres"), "--single", "-D", data, "postgres")
	setup.Stdin = bytes.NewBufferString("CREATE ROLE probe LOGIN NOSUPERUSER PASSWORD '" + secret + "';\n")
	requireOK(t, setup.Run())
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	requireOK(t, err)
	cert := &x509.Certificate{SerialNumber: big.NewInt(100), IPAddresses: []net.IP{net.ParseIP("127.0.0.1")},
		NotBefore: time.Now().Add(-time.Minute), NotAfter: time.Now().Add(time.Hour), KeyUsage: x509.KeyUsageDigitalSignature,
		ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}
	der, err := x509.CreateCertificate(rand.Reader, cert, cert, key.Public(), key)
	requireOK(t, err)
	requireOK(t, os.WriteFile(filepath.Join(data, "server.crt"), pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), 0600))
	requireOK(t, os.WriteFile(filepath.Join(data, "server.key"), keyPEM(t, key), 0600))
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	requireOK(t, err)
	port := listener.Addr().(*net.TCPAddr).Port
	requireOK(t, listener.Close())
	logFile := filepath.Join(dir, "server.log")
	ctl := func(args ...string) error {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		return exec.CommandContext(ctx, filepath.Join(bin, "pg_ctl"), append([]string{"-D", data, "-w", "-t", "12"}, args...)...).Run()
	}
	requireOK(t, ctl("start", "-l", logFile, "-o", "-h 127.0.0.1 -p "+strconv.Itoa(port)+" -c ssl=on -c unix_socket_directories='' -c log_statement=all"))
	defer func() { requireOK(t, ctl("stop", "-m", "immediate")) }()
	root, err := x509.ParseCertificate(der)
	requireOK(t, err)
	roots := x509.NewCertPool()
	roots.AddCert(root)
	value := Value{Kind: "database", Target: randomID(), Account: "probe", Secret: []byte(secret)}
	e, p, signer := checkFixture(t, value)
	target := Database{Host: "127.0.0.1", Port: uint16(port), Name: "postgres", Certificate: sha256.Sum256(der)}
	e.Databases = map[ID]Database{p.Target: target}
	e.Roots = roots
	signed, err := ApproveDatabaseCheck(p, target, signer)
	requireOK(t, err)
	ctx := context.Background()
	changed := target
	changed.Name = "template1"
	e.Databases[p.Target] = changed
	requireDenied(t, e.DatabaseCheck(ctx, p.Binding, signed))
	e.Databases[p.Target] = target
	requireOK(t, e.DatabaseCheck(ctx, p.Binding, signed))
	requireDenied(t, e.DatabaseCheck(ctx, p.Binding, signed))
	target.Certificate[0] ^= 1
	e.Databases[p.Target] = target
	p.Request = randomID()
	wrong, err := ApproveDatabaseCheck(p, target, signer)
	requireOK(t, err)
	requireDenied(t, e.DatabaseCheck(ctx, p.Binding, wrong))
	log, err := os.ReadFile(logFile)
	requireOK(t, err)
	if bytes.Contains(log, []byte(secret)) || bytes.Count(log, []byte(databaseQuery)) != 1 || bytes.Count(log, []byte("statement:")) != 1 {
		t.Fatal("unexpected database statement or secret in server log")
	}
}
