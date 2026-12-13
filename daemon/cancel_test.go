package main

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

// TestCancelOnConnectionClose proves the actual bug report: a sendMessage() blocked waiting on a
// reply must return immediately (well under its timeout) once the connection it's waiting on dies —
// this is what makes "jugaad stop" (which kills Chrome and closes the connection) a real cancel for
// an in-flight /task or /login, instead of leaving the caller to silently block out the full timeout.
func TestCancelOnConnectionClose(t *testing.T) {
	s := &session{program: "canceltest", pending: map[string]chan map[string]interface{}{}}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			t.Errorf("server upgrade failed: %v", err)
			return
		}
		handleBridgeConn(s, conn, s.program)
	}))
	defer srv.Close()

	wsURL := "ws" + srv.URL[len("http"):]
	client, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("client dial failed: %v", err)
	}

	// Wait for the server side to actually register the connection (handleBridgeConn's first line)
	// before relying on it — the client's successful Dial only proves the handshake completed, not
	// that the server goroutine has run past s.mu.Lock(); s.conn = conn; s.mu.Unlock() yet.
	deadline := time.Now().Add(2 * time.Second)
	for !s.connected() {
		if time.Now().After(deadline) {
			t.Fatal("server never registered the connection")
		}
		time.Sleep(5 * time.Millisecond)
	}

	// The client (standing in for the extension) never replies — simulating a stuck/hung task.
	// sendMessage is given a deliberately long timeout; the test only passes if cancellation — not
	// that timeout — is what actually unblocks it.
	const longTimeout = 30 * time.Second
	resultCh := make(chan struct {
		r   map[string]interface{}
		err error
	}, 1)
	go func() {
		r, err := sendMessage(s, map[string]interface{}{"type": "task", "prompt": "do something slow"}, longTimeout)
		resultCh <- struct {
			r   map[string]interface{}
			err error
		}{r, err}
	}()

	// Give sendMessage a moment to actually register itself in s.pending before we pull the rug.
	time.Sleep(50 * time.Millisecond)

	start := time.Now()
	_ = client.Close() // simulates "jugaad stop" killing Chrome: the connection dies out from under the call

	select {
	case res := <-resultCh:
		elapsed := time.Since(start)
		if elapsed > 2*time.Second {
			t.Fatalf("sendMessage took %s to return after the connection closed — it should be near-instant, not waiting toward the %s timeout", elapsed, longTimeout)
		}
		if res.err != nil {
			t.Fatalf("expected a result map (ok:false with an error message), got a Go error instead: %v", res.err)
		}
		if ok, _ := res.r["ok"].(bool); ok {
			t.Fatalf("expected ok:false after a dropped connection, got ok:true: %v", res.r)
		}
		errMsg, _ := res.r["error"].(string)
		if errMsg == "" {
			t.Fatalf("expected a non-empty error message explaining the connection closed, got: %v", res.r)
		}
		t.Logf("cancelled in %s with error: %q", elapsed, errMsg)
	case <-time.After(3 * time.Second):
		t.Fatal("sendMessage never returned at all within 3s of the connection closing — cancellation did not fire")
	}

	// And the session's own bookkeeping should be clean afterward — no leaked pending entry.
	s.pendingMu.Lock()
	n := len(s.pending)
	s.pendingMu.Unlock()
	if n != 0 {
		t.Fatalf("expected s.pending to be empty after cancellation, got %d entries", n)
	}
}
