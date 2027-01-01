// Command vault-relay serves encrypted publications using an independently
// provisioned client CA, pinned offline root, delegation and roster floor.
package main

import (
	"context"
	"crypto/ed25519"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"net/netip"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	vault "paseo.local/credentialvault"
)

type config struct {
	Listen     string
	Delegation vault.Delegation
	Floor      vault.DirectoryHead
}

func readJSON(path string, size int64, target any) error {
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() > size {
		return vault.ErrDenied
	}
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	dec := json.NewDecoder(io.LimitReader(f, size+1))
	dec.DisallowUnknownFields()
	if dec.Decode(target) != nil || dec.Decode(&struct{}{}) != io.EOF {
		return vault.ErrDenied
	}
	return nil
}

func freeze(registry *vault.Registry, dir string) error {
	var point vault.RecoveryPoint
	if err := readJSON(filepath.Join(dir, "recovery-point.json"), 4096, &point); err != nil {
		return err
	}
	path := filepath.Join(dir, "backup.json")
	file, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	backup, err := registry.FreezeForRecovery(point)
	if err == nil {
		err = json.NewEncoder(file).Encode(backup)
	}
	if err == nil {
		err = file.Sync()
	}
	if closeErr := file.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		os.Remove(path)
	}
	return err
}

func run(ctx context.Context, args []string) error {
	if len(args) != 3 || !filepath.IsAbs(args[1]) || !filepath.IsAbs(args[2]) {
		return vault.ErrDenied
	}
	dir, db := args[1], args[2]
	var cfg config
	if err := readJSON(filepath.Join(dir, "relay.json"), 4<<20, &cfg); err != nil {
		return vault.ErrDenied
	}
	address, err := netip.ParseAddrPort(cfg.Listen)
	if err != nil || address.Port() == 0 || !address.Addr().IsLoopback() {
		return vault.ErrDenied
	}
	root, err := os.ReadFile(filepath.Join(dir, "offline-root.pub"))
	if err != nil || len(root) != ed25519.PublicKeySize {
		return vault.ErrDenied
	}
	anchor, err := cfg.Delegation.Initial(root)
	if err != nil {
		return vault.ErrDenied
	}
	switch args[0] {
	case "audit":
		var point vault.RecoveryPoint
		if err := readJSON(filepath.Join(dir, "audit-point.json"), 4096, &point); err != nil || point.Directory != cfg.Floor {
			return vault.ErrDenied
		}
		report, err := vault.AuditRelay(db, root, cfg.Delegation, point)
		if err != nil {
			return err
		}
		return json.NewEncoder(os.Stdout).Encode(report)
	case "init":
		if anchor != cfg.Floor || cfg.Delegation.Authority.Replacement != nil {
			return vault.ErrDenied
		}
		file, err := os.OpenFile(db, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
		if err != nil {
			return err
		}
		if err := file.Close(); err != nil {
			return err
		}
	case "restore":
		if anchor != cfg.Floor || cfg.Delegation.Authority.Replacement == nil {
			return vault.ErrDenied
		}
		var replacement vault.Replacement
		if err := readJSON(filepath.Join(dir, "replacement.json"), 128<<20, &replacement); err != nil {
			return err
		}
		if info, err := os.Lstat(db); !os.IsNotExist(err) && (err != nil || !info.Mode().IsRegular()) {
			return vault.ErrDenied
		}
		if err := replacement.Install(db, root, anchor); err != nil {
			return err
		}
	case "serve", "freeze":
		info, err := os.Lstat(db)
		if err != nil || !info.Mode().IsRegular() || info.Size() == 0 {
			return vault.ErrDenied
		}
	default:
		return vault.ErrDenied
	}
	registry, err := vault.OpenRegistry(db, root, cfg.Delegation, cfg.Floor)
	if err != nil {
		return err
	}
	defer registry.Close()
	if args[0] == "freeze" {
		return freeze(registry, dir)
	}
	if registry.Frozen() {
		return vault.ErrDenied
	}
	if args[0] != "serve" {
		return nil
	}
	ca, err := os.ReadFile(filepath.Join(dir, "client-ca.pem"))
	pool := x509.NewCertPool()
	if err != nil || !pool.AppendCertsFromPEM(ca) {
		return vault.ErrDenied
	}
	pair, err := tls.LoadX509KeyPair(filepath.Join(dir, "server.pem"), filepath.Join(dir, "server.key"))
	if err != nil {
		return vault.ErrDenied
	}
	cert, err := x509.ParseCertificate(pair.Certificate[0])
	if err != nil || cert.IsCA || time.Now().Before(cert.NotBefore) || !time.Now().Before(cert.NotAfter) {
		return vault.ErrDenied
	}
	listener, err := net.Listen("tcp", address.String())
	if err != nil {
		return err
	}
	defer listener.Close()
	server := &http.Server{
		Handler: vault.Relay{Registry: registry},
		TLSConfig: &tls.Config{MinVersion: tls.VersionTLS13, ClientAuth: tls.RequireAndVerifyClientCert,
			Certificates: []tls.Certificate{pair}, ClientCAs: pool, SessionTicketsDisabled: true},
		ReadHeaderTimeout: 4 * time.Second, ReadTimeout: 10 * time.Second, WriteTimeout: 10 * time.Second,
		IdleTimeout: 15 * time.Second, MaxHeaderBytes: 8192, ErrorLog: log.New(io.Discard, "", 0),
	}
	stopped := make(chan error, 1)
	go func() { stopped <- server.ServeTLS(listener, "", "") }()
	select {
	case <-ctx.Done():
		deadline, cancel := context.WithTimeout(context.Background(), 12*time.Second)
		defer cancel()
		if err := server.Shutdown(deadline); err != nil {
			server.Close()
			return err
		}
		if err := <-stopped; !errors.Is(err, http.ErrServerClosed) {
			return err
		}
		return nil
	case err := <-stopped:
		return err
	}
}

func main() {
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	if err := run(ctx, os.Args[1:]); err != nil {
		log.Print("credential relay unavailable")
		os.Exit(1)
	}
}
