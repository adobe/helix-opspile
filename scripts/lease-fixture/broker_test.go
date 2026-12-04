// Copyright 2026 Adobe. Licensed under the Apache License, Version 2.0.
// Compiled ONLY as a Go test, over document.go. The real browser backend refuses the literal
// "synthetic-document". No PTY, native installation, browser or operator decision is simulated.
package main

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/ai-ecoverse/slicc-cli/internal/lease"
)

// Host TLS, pinned holder, request verification, grant signing, action and revoke logic are
// native slicc's. Only its document and the decision input to this private registry are fixtures.
func TestSyntheticDocument(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	u, err := workerEndpoint(os.Getenv("FIXTURE_ENDPOINT"))
	if err != nil || u.Scheme != "http" || u.Host != "127.0.0.1:18381" || !strings.HasPrefix(u.Path, "/lease/") {
		t.Fatal("not the loopback test Worker")
	}
	expected := os.Getenv("FIXTURE_JKT")
	b, err := lease.New(ctx, "synthetic-document", "fixture", []string{"http://127.0.0.1:18381"})
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	cert, pin, err := workerCertificate()
	if err != nil {
		t.Fatal(err)
	}
	send := func(kind string, v any) { data, _ := json.Marshal(v); fmt.Printf("fixture:%s %s\n", kind, data) }
	lines := bufio.NewScanner(os.Stdin)
	send("pin", pin)
	if !lines.Scan() || lines.Text() != "connect" {
		t.Fatal("missing fixture connection")
	}
	conn, err := dialWorker(ctx, u, cert)
	if err != nil {
		send("refused", true)
		return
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
