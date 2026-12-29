package app

import (
	"encoding/json"
	"net"
	"strconv"
	"strings"
	"testing"
	"time"
)

func hostOf(m Miner) string { return net.JoinHostPort(m.Host, strconv.Itoa(m.Port)) }

// A user account never learns the address of a miner it doesn't control,
// including from /api/live (miner_host) and from connection errors.
func TestUserLiveHidesOtherMinerAddress(t *testing.T) {
	r := newUserRig(t)
	own, gm := hostOf(r.s.Cfg.Miners[0]), hostOf(r.s.Cfg.Miners[1])

	_, out := r.grumpy.do("GET", "/api/live?miner=own", "")
	raw, _ := json.Marshal(out)
	// Both sims listen on 127.0.0.1, so compare the full host:port.
	if strings.Contains(string(raw), own) {
		t.Errorf("user sees the owner's miner address in /api/live: %s", raw)
	}
	if d, ok := out["data"].(map[string]any); ok && d["miner_host"] != "" && d["miner_host"] != nil {
		t.Errorf("miner_host not hidden: %v", d["miner_host"])
	}
	// His own miner keeps its address.
	_, mine := r.grumpy.do("GET", "/api/live?miner=gm", "")
	if d, ok := mine["data"].(map[string]any); !ok || d["miner_host"] != gm {
		t.Errorf("own miner address missing: %v", mine["data"])
	}
	// The owner still sees it.
	_, adm := r.admin.do("GET", "/api/live?miner=own", "")
	if d, ok := adm["data"].(map[string]any); !ok || d["miner_host"] != own {
		t.Errorf("owner lost miner_host: %v", adm["data"])
	}
}

func TestHideMinerAddrScrubsErrors(t *testing.T) {
	cfg := &Config{}
	cfg.Miners = []Miner{{ID: "own", Host: "192.168.1.167", Port: 4028}}
	out := map[string]any{
		"data":     map[string]any{"miner_host": "192.168.1.167:4028", "query_errors": []any{"summary: dial tcp 192.168.1.167:4028: connect: connection refused"}},
		"last_err": "[summary: dial tcp 192.168.1.167:4028: i/o timeout]",
	}
	hideMinerAddr(out, "own", cfg)
	raw, _ := json.Marshal(out)
	if strings.Contains(string(raw), "192.168.1.167") {
		t.Fatalf("address left: %s", raw)
	}
}

// A held /api/live request must not deliver data after the account is turned off.
func TestHeldLiveRechecksAfterDisable(t *testing.T) {
	r := newUserRig(t)
	done := make(chan int, 1)
	go func() {
		res, _ := r.grumpy.do("GET", "/api/live?miner=gm&hold=1&since=99999999999", "")
		done <- res.StatusCode
	}()
	time.Sleep(500 * time.Millisecond)
	if res, _ := r.admin.do("POST", "/api/users/u1", `{"disabled":true}`); res.StatusCode != 200 {
		t.Fatal("disable")
	}
	select {
	case c := <-done:
		if c != 401 {
			t.Fatalf("held live after disable returned %d, want 401", c)
		}
	case <-time.After(30 * time.Second):
		t.Fatal("held live never returned")
	}
}

// Wrong password re-checks on miner commands count toward the sign-in lockout.
func TestUserRecheckLockout(t *testing.T) {
	r := newUserRig(t)
	last := 0
	for i := 0; i < freeTries+1; i++ {
		res, _ := r.grumpy.do("POST", "/api/control/fan", `{"miner":"gm","mode":"auto","password":"wrong-password"}`)
		last = res.StatusCode
	}
	if last != 429 {
		t.Fatalf("after %d wrong re-checks got %d, want 429", freeTries+1, last)
	}
	// Even the right password waits out the lock.
	if res, _ := r.grumpy.do("POST", "/api/control/fan", `{"miner":"gm","mode":"auto","password":"`+grumpyPW+`"}`); res.StatusCode != 429 {
		t.Fatalf("locked re-check got %d, want 429", res.StatusCode)
	}
}

func TestUserCannotBeNamedOwner(t *testing.T) {
	r := newUserRig(t)
	for _, n := range []string{"Owner", "owner", "OWNER"} {
		if res, _ := r.admin.do("POST", "/api/users", `{"name":"`+n+`","password":"anotherpass1"}`); res.StatusCode != 400 {
			t.Errorf("name %q accepted: %d", n, res.StatusCode)
		}
	}
}

// Logged user actions carry the actor in a separate "by" field.
func TestAuditByField(t *testing.T) {
	r := newUserRig(t)
	if res, out := r.grumpy.do("POST", "/api/control/fan", `{"miner":"gm","mode":"auto","password":"`+grumpyPW+`"}`); res.StatusCode != 200 {
		t.Fatalf("fan: %d %v", res.StatusCode, out)
	}
	items, _ := r.s.Alerts.Since(0, 0)
	found := false
	for _, a := range items {
		if a.Kind == "user" {
			found = true
			if a.By != "Grumpy" {
				t.Errorf("by = %q, want Grumpy", a.By)
			}
			if a.Title != "Set the fan to Auto" || a.Body != "Set the fan to Auto on "+a.MinerName+"." {
				t.Errorf("audit text = %q / %q", a.Title, a.Body)
			}
		}
	}
	if !found {
		t.Fatal("no user audit entry")
	}
}
