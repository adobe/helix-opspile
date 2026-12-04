// Copyright 2026 Adobe. Licensed under the Apache License, Version 2.0.
// CI-only Go overlay for the broker's browser.go. No CDP implementation, browser discovery,
// network or OS files. Anything but one synthetic document reaching this adapter fails the test.
package lease

import (
	"context"
	"sync"

	"github.com/ai-ecoverse/slicc-cli/internal/protect"
)

type tab struct {
	gate       sync.Mutex
	generation uint64
	at         string
}
type stamp struct{ gen uint64 }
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
func (*browserSession) action(_ context.Context, t *tab, _ claims, _ *protect.Origins, op, dest string, live func() bool) (map[string]any, stamp, error) {
	if !live() {
		return nil, stamp{}, retired
	}
	if op == "goto" {
		if dest != "https://acme.example/page" {
			panic("out-of-scope navigation reached document adapter")
		}
		t.at = dest
		return map[string]any{}, stamp{}, nil
	}
	if op == "snapshot" && t.at != "" {
		return map[string]any{"text": "Synthetic document"}, stamp{}, nil
	}
	return nil, stamp{}, denied
}
