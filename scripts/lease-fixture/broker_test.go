// Copyright 2026 Adobe. Licensed under the Apache License, Version 2.0.
// Compiled ONLY as a Go test with document.go. No native installation, PTY or real browser.
package main

import (
	"bufio"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/ai-ecoverse/slicc-cli/internal/lease"
)

func send(kind string, v any) { data, _ := json.Marshal(v); fmt.Printf("fixture:%s %s\n", kind, data) }

// Native verifies the parent identity and every signed notice. Only the outer connection goes
// to plain loopback; the identity challenge still binds the canonical HTTPS URL from staff.
func TestSyntheticDocument(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 120*time.Second)
	defer cancel()
	endpoint := os.Getenv("FIXTURE_ENDPOINT")
	u, err := workerEndpoint(endpoint)
	if err != nil || u.Scheme != "https" || u.Host != "127.0.0.1:18381" || !strings.HasPrefix(u.Path, "/lease/") {
		t.Fatal("not the loopback test Worker")
	}
	u.Scheme = "http"
	cert, pin, err := workerCertificate()
	if err != nil {
		t.Fatal(err)
	}
	lines := bufio.NewScanner(os.Stdin)
	send("pin", pin)
	if !lines.Scan() || lines.Text() != "connect" {
		t.Fatal("missing fixture connection")
	}
	route := *u // dialWorker changes the scheme; keep u for later child connections.
	conn, err := dialWorker(ctx, &route, cert)
	if err != nil {
		send("refused", true)
		return
	}
	ch, fp, err := lease.AuthenticateRequester(ctx, conn, endpoint, pin, os.Getenv("FIXTURE_THREAD"))
	if err != nil {
		t.Fatal(err)
	}
	defer ch.Close()
	send("identity", fp)
	// Compare the verified identity, not just the thread ID or a certificate from the network.
	if fp != os.Getenv("FIXTURE_FINGERPRINT") {
		t.Fatal("different from the trusted staff view")
	}
	// Exercise native's saved-pin path without simulating a PTY trust decision. The first
	// remembered public pin is seeded explicitly in this test's empty config directory.
	r := requesterPin{"https://" + u.Host, os.Getenv("FIXTURE_THREAD"), fp, "Fixture"}
	dir, err := trustDir()
	if err != nil || os.MkdirAll(dir, 0700) != nil {
		t.Fatal("fixture config unavailable")
	}
	mode := os.Getenv("FIXTURE_MODE")
	if mode == "once" {
		if _, err := readPin(r.path(dir)); !os.IsNotExist(err) {
			t.Fatal("another thread inherited a remembered identity")
		}
	}
	if mode == "seed" {
		if err := savePin(r.path(dir), r); err != nil {
			t.Fatal(err)
		}
	}
	if mode == "seed" || mode == "known" || mode == "changed" {
		if _, err := readPin(r.path(dir)); err != nil {
			t.Fatal("expected a remembered public identity")
		}
		release, err := trustDecision(ctx, io.Discard, r, nil)
		if mode == "changed" {
			if err == nil || !strings.Contains(err.Error(), "fingerprint CHANGED") {
				t.Fatal("changed key not rejected")
			}
			if err := manageRequesterPins([]string{"forget", r.Origin, r.Thread}, io.Discard); err != nil {
				t.Fatal(err)
			}
			if _, err := readPin(r.path(dir)); !os.IsNotExist(err) {
				t.Fatal("pin not forgotten")
			}
			send("forgotten", true)
			return
		}
		if err != nil {
			t.Fatal(err)
		}
		defer release()
	}
	for {
		id, holder, err := ch.Next()
		if err != nil {
			return
		}
		child := *u
		child.Path += "/job/" + id
		if os.Getenv("FIXTURE_MODE") == "wrong holder" {
			holder = strings.Repeat("A", 43)
		}
		fixtureJob(t, ch.Context(), &child, cert, holder, lines)
		if err := ch.Finished(); err != nil {
			return
		}
	}
}

// The public upstream requester and native registry own TLS, scope, grant signing and expiry.
// Only the document and the explicit decision input to this synthetic registry are fixtures.
func fixtureJob(t *testing.T, ctx context.Context, u *url.URL, cert tls.Certificate, expected string, lines *bufio.Scanner) {
	t.Helper()
	b, err := lease.New(ctx, "synthetic-document", "fixture", []string{"http://127.0.0.1:18381"})
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	conn, err := dialWorker(ctx, u, cert)
	if errors.Is(err, errWorkerJobGone) {
		// The Worker retired the job before review (a lease wider than its browser request):
		// its /job/<id> answers 410, and native finishes the offer with nothing issued.
		send("gone", true)
		return
	}
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	pending := make(chan lease.Pending, 1)
	ended := make(chan struct{})
	go func() { defer close(ended); _ = b.WorkerSession(ctx, conn, expected, pending) }()
	select {
	case <-ended:
		send("refused", true)
		return
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	case p := <-pending:
		if p.JKT != expected || len(p.Allow) != 1 || p.Allow[0].URL != "https://acme.example" || (p.TTL != 600 && p.TTL != 4) {
			t.Fatal("unexpected test offer")
		}
		send("offer", p)
		if !lines.Scan() {
			t.Fatal("missing test input")
		}
		switch lines.Text() {
		case "stop in guest": // no native decision; the guest's stop ends the pending job
		case "deny":
			if err := b.Deny(p.Request); err != nil {
				t.Fatal(err)
			}
		case "issue fixture":
			before := time.Now().Unix()
			id, err := b.ApproveID(p.Request)
			if err != nil {
				t.Fatal(err)
			}
			grant := b.List().Active
			if len(grant) != 1 || grant[0].Lease != id || grant[0].Exp < before+int64(p.TTL) || grant[0].Exp > time.Now().Unix()+int64(p.TTL) {
				t.Fatal("wrong grant deadline")
			}
			send("grant", grant[0])
			if p.TTL == 600 && os.Getenv("FIXTURE_MODE") != "withdraw" {
				if !lines.Scan() || lines.Text() != "inspect" {
					t.Fatal("missing inspection")
				}
				send("registry", b.List().Active)
				if !lines.Scan() || lines.Text() != "revoke" {
					t.Fatal("missing revocation")
				}
				if err := b.Revoke(id); err != nil {
					t.Fatal(err)
				}
			}
		default:
			t.Fatal("unknown fixture input")
		}
	}
	select {
	case <-ended:
		send("ended", true)
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
}
