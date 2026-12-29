package app

import (
	"strings"
	"testing"
)

// User account passwords need at least 10 characters (add, reset, own change).
func TestUserPasswordMinLength10(t *testing.T) {
	r := newUserRig(t)
	for _, pw := range []string{"abcdef1", "ninechars", "123456789"} {
		res, out := r.admin.do("POST", "/api/users", `{"name":"Pat","password":"`+pw+`"}`)
		if res.StatusCode != 400 || !strings.Contains(fmtErr(out), "at least 10") {
			t.Errorf("add with %d-char password: %d %v", len(pw), res.StatusCode, out)
		}
	}
	if res, out := r.admin.do("POST", "/api/users", `{"name":"Pat","password":"tenchars12"}`); res.StatusCode != 200 {
		t.Fatalf("add with 10-char password: %d %v", res.StatusCode, out)
	}
	if res, out := r.admin.do("POST", "/api/users/u1", `{"password":"ninechars"}`); res.StatusCode != 400 || !strings.Contains(fmtErr(out), "at least 10") {
		t.Errorf("reset to 9 chars: %d %v", res.StatusCode, out)
	}
	if res, out := r.grumpy.do("POST", "/api/me/password", `{"current":"`+grumpyPW+`","new":"ninechars"}`); res.StatusCode != 400 || !strings.Contains(fmtErr(out), "at least 10") {
		t.Errorf("own change to 9 chars: %d %v", res.StatusCode, out)
	}
}

// Automation changes need the acting sign-in's password.
func TestAutomationChangesNeedPassword(t *testing.T) {
	r := newUserRig(t)
	fo := func(pw string) string {
		return `{"miner":"gm","failover":{"on":false,"dead_min":5},"password":"` + pw + `"}`
	}
	cases := []struct {
		name string
		c    *tclient
		body string
		want int
	}{
		{"owner no password", r.admin, `{"miner":"gm","failover":{"on":false,"dead_min":5}}`, 403},
		{"owner wrong password", r.admin, fo("nope-nope"), 403},
		{"owner user password", r.admin, fo(grumpyPW), 403},
		{"owner right password", r.admin, fo(ownerPW), 200},
		{"user no password", r.grumpy, `{"miner":"gm","schedule":{"on":false}}`, 403},
		{"user admin password", r.grumpy, fo(ownerPW), 403},
		{"user right password", r.grumpy, fo(grumpyPW), 200},
		{"user light effect", r.grumpy, `{"miner":"gm","light":{"lamp":true},"password":"` + grumpyPW + `"}`, 200},
	}
	for _, c := range cases {
		res, out := c.c.do("POST", "/api/features", c.body)
		if res.StatusCode != c.want {
			t.Errorf("%s: %d %v, want %d", c.name, res.StatusCode, out, c.want)
		}
	}
	// A user can't change automations on a miner that isn't theirs, even with the right password.
	res, out := r.grumpy.do("POST", "/api/features", `{"miner":"own","failover":{"on":true,"dead_min":5},"password":"`+grumpyPW+`"}`)
	if res.StatusCode != 403 {
		t.Errorf("user on owner's miner: %d %v", res.StatusCode, out)
	}
	// The owner's lottery / summary settings aren't automations and stay as before.
	if res, out := r.admin.do("POST", "/api/features", `{"miner":"gm","fun":{"summary":"off"}}`); res.StatusCode != 200 {
		t.Errorf("fun-only change: %d %v", res.StatusCode, out)
	}
}

// Wrong password re-checks on automation changes count toward the sign-in lockout.
func TestAutomationRecheckLockout(t *testing.T) {
	r := newUserRig(t)
	last := 0
	for i := 0; i < freeTries+1; i++ {
		res, _ := r.grumpy.do("POST", "/api/features", `{"miner":"gm","failover":{"on":false,"dead_min":5},"password":"wrong-password"}`)
		last = res.StatusCode
	}
	if last != 429 {
		t.Fatalf("after %d wrong re-checks got %d, want 429", freeTries+1, last)
	}
	if res, _ := r.grumpy.do("POST", "/api/features", `{"miner":"gm","failover":{"on":false,"dead_min":5},"password":"`+grumpyPW+`"}`); res.StatusCode != 429 {
		t.Fatalf("locked re-check got %d, want 429", res.StatusCode)
	}
}
