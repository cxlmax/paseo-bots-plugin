// Command vault-relay serves encrypted publications using an independently
// provisioned client CA, pinned offline root, delegation and roster floor.
package main

import (
	"bytes"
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

func run(ctx context.Context, args []string) error {
	if len(args) != 3 || (args[0] != "init" && args[0] != "serve") || !filepath.IsAbs(args[1]) || !filepath.IsAbs(args[2]) {
		return vault.ErrDenied
	}
	dir, db := args[1], args[2]
	raw, err := os.ReadFile(filepath.Join(dir, "relay.json"))
	if err != nil || len(raw) > 64<<10 {
		return vault.ErrDenied
	}
	var cfg config
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if dec.Decode(&cfg) != nil || dec.Decode(&struct{}{}) != io.EOF {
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
	if args[0] == "init" {
		if anchor != cfg.Floor {
			return vault.ErrDenied
		}
		file, err := os.OpenFile(db, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
		if err != nil {
			return err
		}
		if err := file.Close(); err != nil {
			return err
		}
	} else {
		info, err := os.Lstat(db)
		if err != nil || !info.Mode().IsRegular() || info.Size() == 0 {
			return vault.ErrDenied
		}
	}
	registry, err := vault.OpenRegistry(db, root, cfg.Delegation, cfg.Floor)
	if err != nil {
		return err
	}
	defer registry.Close()
	if args[0] == "init" {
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
