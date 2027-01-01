package credentialvault

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/tls"
	"errors"
	"io"
	"net"
	"os"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5/pgconn"
	"golang.org/x/crypto/ssh"
)

// These destinations live in the protected service registry. A signed request
// carries only opaque IDs. The approver and executor independently reconstruct
// the operation and destination, invalidating permits after a target edit.
type SSHHost struct {
	Host    string
	Port    uint16
	HostKey Digest
}

type Database struct {
	Host        string
	Port        uint16
	Name        string
	Certificate Digest
}

const statusCommand = "systemctl is-system-running --quiet"
const databaseQuery = "SELECT current_database(), current_user, current_setting('transaction_read_only'), current_setting('is_superuser'), 1"

func (h SSHHost) message(p Permit) []byte {
	return canonical("paseo/vault/ssh-status/v1", struct {
		Permit  Permit
		Host    SSHHost
		Command string
	}{p, h, statusCommand})
}

func (d Database) message(p Permit) []byte {
	return canonical("paseo/vault/postgres-check/v1", struct {
		Permit   Permit
		Database Database
		Query    string
	}{p, d, databaseQuery})
}

func (h SSHHost) valid() bool {
	return validHost(h.Host) && h.Port != 0 && h.HostKey != (Digest{})
}

func (d Database) valid() bool {
	return validHost(d.Host) && d.Port != 0 && d.Certificate != (Digest{}) && validName(d.Name)
}

func validName(name string) bool {
	return name != "" && len(name) <= 255 && !strings.ContainsAny(name, "\x00\r\n")
}

func ApproveSSHStatus(p Permit, target SSHHost, signer ed25519.PrivateKey) (SignedPermit, error) {
	if !target.valid() {
		return SignedPermit{}, ErrDenied
	}
	return approve(p, target.message(p), signer)
}

func ApproveDatabaseCheck(p Permit, target Database, signer ed25519.PrivateKey) (SignedPermit, error) {
	if !target.valid() {
		return SignedPermit{}, ErrDenied
	}
	return approve(p, target.message(p), signer)
}

func (e *Executor) SSHStatus(ctx context.Context, binding Binding, signed SignedPermit) error {
	target := e.SSHHosts[binding.Target]
	if !target.valid() {
		return ErrDenied
	}
	return e.execute(ctx, binding, signed, target.message(signed.Permit), "ssh", target.check)
}

var ErrCheckFailed = errors.New("credential target check failed")

func (h SSHHost) check(ctx context.Context, value Value) error {
	if !validName(value.Account) {
		return ErrDenied
	}
	signer, err := ssh.ParsePrivateKey(value.Secret)
	if err != nil {
		return ErrDenied
	}
	config := &ssh.ClientConfig{
		User: value.Account, Auth: []ssh.AuthMethod{ssh.PublicKeys(signer)},
		HostKeyCallback: func(_ string, _ net.Addr, key ssh.PublicKey) error {
			if sha256.Sum256(key.Marshal()) != h.HostKey {
				return ErrDenied
			}
			return nil
		},
	}
	address := net.JoinHostPort(h.Host, strconv.Itoa(int(h.Port)))
	conn, err := dialTarget(ctx, address)
	if err != nil {
		return checkError(err)
	}
	defer conn.Close()
	stop := context.AfterFunc(ctx, func() { conn.Close() })
	defer stop()
	connection, channels, requests, err := ssh.NewClientConn(conn, address, config)
	if err != nil {
		return ErrCheckFailed
	}
	client := ssh.NewClient(connection, channels, requests)
	defer client.Close()
	session, err := client.NewSession()
	if err != nil {
		return ErrCheckFailed
	}
	defer session.Close()
	session.Stdout, session.Stderr = io.Discard, io.Discard
	if ctx.Err() != nil || session.Run(statusCommand) != nil {
		return ErrCheckFailed
	}
	return nil
}

func (e *Executor) DatabaseCheck(ctx context.Context, binding Binding, signed SignedPermit) error {
	target := e.Databases[binding.Target]
	if !target.valid() || e.Roots == nil {
		return ErrDenied
	}
	return e.execute(ctx, binding, signed, target.message(signed.Permit), "database", func(ctx context.Context, value Value) error {
		if !validName(value.Account) || bytes.IndexByte(value.Secret, 0) >= 0 || os.Getenv("PGSERVICE") != "" {
			return ErrDenied
		}
		// Initialize driver defaults without consulting a service, passfile or
		// client key. Install the only allowed TLS transport before connecting.
		cfg, err := pgconn.ParseConfig("host=localhost port=5432 user=unused password=unused sslmode=disable target_session_attrs=any")
		if err != nil {
			return ErrDenied
		}
		cfg.Host, cfg.Port, cfg.Database = target.Host, target.Port, target.Name
		cfg.User, cfg.Password = value.Account, string(value.Secret)
		cfg.TLSConfig = &tls.Config{
			ServerName: target.Host, RootCAs: e.Roots, MinVersion: tls.VersionTLS12,
			VerifyConnection: func(state tls.ConnectionState) error {
				if len(state.VerifiedChains) == 0 || len(state.PeerCertificates) == 0 ||
					sha256.Sum256(state.PeerCertificates[0].Raw) != target.Certificate {
					return ErrDenied
				}
				return nil
			},
		}
		cfg.Fallbacks = nil
		cfg.SSLNegotiation = "postgres"
		cfg.RequireAuth = "scram-sha-256"
		cfg.ChannelBinding = "require"
		cfg.MaxProtocolMessageBodyLen = 64 << 10
		cfg.RuntimeParams = map[string]string{"default_transaction_read_only": "on", "statement_timeout": "3000", "search_path": "pg_catalog"}
		cfg.LookupFunc = func(context.Context, string) ([]string, error) {
			return []string{target.Host}, nil
		}
		address := net.JoinHostPort(target.Host, strconv.Itoa(int(target.Port)))
		cfg.DialFunc = func(ctx context.Context, network, addr string) (net.Conn, error) {
			if network != "tcp" || addr != address {
				return nil, ErrDenied
			}
			return dialTarget(ctx, address)
		}
		db, err := pgconn.ConnectConfig(ctx, cfg)
		if err != nil {
			return checkError(err)
		}
		defer db.Close(ctx)
		results := db.Exec(ctx, databaseQuery)
		defer results.Close()
		if !results.NextResult() {
			return ErrCheckFailed
		}
		row := results.ResultReader()
		if !row.NextRow() {
			return ErrCheckFailed
		}
		values := row.Values()
		if len(values) != 5 || string(values[0]) != target.Name || string(values[1]) != value.Account ||
			string(values[2]) != "on" || string(values[3]) != "off" || string(values[4]) != "1" || row.NextRow() {
			return ErrCheckFailed
		}
		if _, err := row.Close(); err != nil || results.NextResult() || results.Close() != nil {
			return ErrCheckFailed
		}
		return nil
	})
}

func checkError(err error) error {
	if errors.Is(err, ErrTargetProxy) {
		return ErrTargetProxy
	}
	return ErrCheckFailed
}
