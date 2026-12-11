// Copyright 2026 Adobe. Licensed under the Apache License, Version 2.0.
// CI-only Go overlay for the broker's browser.go; build.sh also leaves out ops.go (input, eval,
// cookies and storage over CDP). No CDP implementation, browser discovery, network or OS files.
// Anything but one synthetic document reaching this adapter fails the test.
package lease

import (
	"context"
	"fmt"
	"io"
	"os"
	"sync"

	"github.com/ai-ecoverse/slicc-cli/internal/protect"
)

// What the rest of the package takes from ops.go: its refusals, and the key check of `press`
// (no key is valid here, so a press is refused before it reaches this adapter).
const stale refusal = "E_STALE"
const tooLarge refusal = "E_TOO_LARGE"

type key struct{}

func keyOf(string) *key { return nil }

type tab struct {
	gate       sync.Mutex
	generation uint64
	at         string
}

// The broker checks the document's URL (`f.URL`) against the lease's sites after each action.
type frame struct{ URL string }
type stamp struct {
	f   frame
	gen uint64
}
type document struct {
	done chan struct{}
	once sync.Once
}

func (d *document) Done() <-chan struct{} { return d.done }
func (d *document) Close() error          { d.once.Do(func() { close(d.done) }); return nil }

type browserSession struct {
	c       *document
	mu      sync.Mutex
	cleanup sync.WaitGroup
}

func openBrowser(_ context.Context, name string, _ *protect.Origins) (*browserSession, error) {
	if name != "synthetic-document" {
		return nil, denied
	}
	return &browserSession{c: &document{done: make(chan struct{})}}, nil
}
func (*browserSession) discard(*tab) {}
func (*browserSession) stopCleanup() {}
func (*browserSession) action(_ context.Context, t *tab, _ claims, _ *protect.Origins, op string, k call, live func() bool) (map[string]any, stamp, error) {
	if !live() {
		return nil, stamp{}, retired
	}
	if op == "goto" {
		if k.URL != "https://acme.example/page" {
			panic("out-of-scope navigation reached document adapter")
		}
		t.at = k.URL
		return map[string]any{}, stamp{f: frame{URL: t.at}}, nil
	}
	if op == "snapshot" && t.at != "" {
		if os.Getenv("FIXTURE_MODE") == "withdraw" {
			// Test-only pipe to the Node driver: withhold the native result until it has
			// removed the operator in D1. No delay, network, file or production test hook.
			fmt.Println("fixture:reading true")
			gate := os.NewFile(3, "snapshot-gate")
			defer gate.Close()
			var one [1]byte
			if _, err := io.ReadFull(gate, one[:]); err != nil || one[0] != '1' {
				return nil, stamp{}, denied
			}
		}
		return map[string]any{"text": "Synthetic document"}, stamp{f: frame{URL: t.at}}, nil
	}
	return nil, stamp{}, denied
}
