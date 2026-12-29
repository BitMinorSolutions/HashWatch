package app

import (
	"encoding/json"
	"net"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/hashwatch/hashwatch/internal/sim"
	"github.com/hashwatch/hashwatch/web"
)

const (
	ownerPW  = "ownerpass1"
	grumpyPW = "grumpypass1"
)

type userRig struct {
	s        *Server
	ts       *httptest.Server
	dir      string
	own, gm  *sim.Miner
	admin    *tclient
	grumpy   *tclient
	grumpyID string
}

func simMiner(t *testing.T, id, name string) (*sim.Miner, Miner) {
	t.Helper()
	m := sim.New()
	m.Nano3S = true
	m.SetElapsed(5000)
	m.Pools[0].User = testPayoutAddr + ".Nano3"
	ln, err := m.Listen("127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	h, p, _ := net.SplitHostPort(ln.Addr().String())
	port, _ := strconv.Atoi(p)
	return m, Miner{ID: id, Name: name, Host: h, Port: port, Kind: "cgminer"}
}

// newUserRig: the owner's miner "own" and Grumpy's miner "gm", advanced
// controls on, and a user account "Grumpy" that owns "gm".
func newUserRig(t *testing.T) *userRig {
	t.Helper()
	cmdGap = 0
	gap := ctlGap
	ctlGap = 0
	t.Cleanup(func() { ctlGap = gap })
	own, mo := simMiner(t, "own", "Bitminor .167")
	gm, mg := simMiner(t, "gm", "Grumpy's Nano 3S")
	dir := t.TempDir()
	cfg, _ := LoadConfig(dir)
	cfg.Miners = []Miner{mo, mg}
	cfg.SetPassword(ownerPW)
	cfg.Advanced = true
	u := UserAccount{ID: "u1", Name: "Grumpy", Miners: []string{"gm"}}
	u.setPassword(grumpyPW)
	cfg.Users = []UserAccount{u}
	cfg.Save()
	poll := NewPoller(t.TempDir(), time.Hour)
	for _, m := range cfg.Miners {
		poll.Start(m)
	}
	t.Cleanup(func() { poll.Stop("own"); poll.Stop("gm") })
	s := &Server{Cfg: cfg, Poll: poll, Static: web.FS, InstanceID: NewID(), Alerts: NewAlerts(t.TempDir()), Fan: NewFanSync(cfg, poll)}
	ts := httptest.NewServer(s.Handler())
	t.Cleanup(ts.Close)
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		a, b := poll.Latest("own"), poll.Latest("gm")
		if a != nil && a.OK && b != nil && b.OK {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	r := &userRig{s: s, ts: ts, dir: dir, own: own, gm: gm, grumpyID: "u1"}
	r.admin = &tclient{t: t, ts: ts}
	if res, out := r.admin.do("POST", "/api/login", `{"password":"`+ownerPW+`"}`); res.StatusCode != 200 {
		t.Fatalf("admin login %d %v", res.StatusCode, out)
	}
	r.grumpy = r.login(t, "Grumpy", grumpyPW)
	return r
}

func (r *userRig) login(t *testing.T, name, pw string) *tclient {
	t.Helper()
	c := &tclient{t: t, ts: r.ts}
	res, out := c.do("POST", "/api/login", `{"username":"`+name+`","password":"`+pw+`"}`)
	if res.StatusCode != 200 || out["role"] != RoleUser {
		t.Fatalf("user login %d %v", res.StatusCode, out)
	}
	return c
}

// minerCalls is every miner-scoped write, as a body for miner id with password pw.
func minerCalls(id, pw string) [][2]string {
	return [][2]string{
		{"/api/control/workmode", `{"miner":"` + id + `","mode":"high","password":"` + pw + `"}`},
		{"/api/control/led", `{"miner":"` + id + `","mode":"fixed","color":"#ff8800","brightness":80,"password":"` + pw + `"}`},
		{"/api/control/fan", `{"miner":"` + id + `","mode":"auto","password":"` + pw + `"}`},
		{"/api/control/pool", `{"miner":"` + id + `","pool":1,"url":"stratum+tcp://public-pool.io:21496","worker":"","worker_pass":"x","password":"` + pw + `"}`},
		{"/api/control/reboot", `{"miner":"` + id + `","password":"` + pw + `"}`},
		{"/api/features", `{"miner":"` + id + `","failover":{"on":false,"dead_min":5},"password":"` + pw + `"}`},
	}
}

func TestUserControlsOwnMinerOnly(t *testing.T) {
	r := newUserRig(t)
	// The owner's miner: every control is refused, and nothing reaches the miner.
	before := len(r.own.Log())
	for _, c := range minerCalls("own", grumpyPW) {
		res, out := r.grumpy.do("POST", c[0], c[1])
		if res.StatusCode != 403 || !strings.Contains(fmtErr(out), "isn't assigned") {
			t.Fatalf("user on owner's miner %s: %d %v", c[0], res.StatusCode, out)
		}
	}
	for _, l := range r.own.Log()[before:] {
		if strings.HasPrefix(l, "ascset") || strings.HasPrefix(l, "setpool") {
			t.Fatalf("command reached the owner's miner: %v", l)
		}
	}
	prevUser := r.gm.Pools[1].User
	// His own miner: every control works.
	for _, c := range minerCalls("gm", grumpyPW) {
		res, out := r.grumpy.do("POST", c[0], c[1])
		if res.StatusCode != 200 {
			t.Fatalf("user on own miner %s: %d %v", c[0], res.StatusCode, out)
		}
		raw, _ := json.Marshal(out)
		if strings.Contains(string(raw), testPayoutAddr) {
			t.Fatalf("%s reply leaked the payout address", c[0])
		}
	}
	if r.gm.Reboots != 1 {
		t.Fatalf("reboots %d", r.gm.Reboots)
	}
	// Pool with an empty worker kept the existing pool user (never shown to him).
	if prevUser == "" || r.gm.Pools[1].User != prevUser || r.gm.Pools[1].URL != "stratum+tcp://public-pool.io:21496" {
		t.Fatalf("pool after reboot: %+v (was %q)", r.gm.Pools[1], prevUser)
	}
	// The re-check needs his own password: the admin password or a wrong one fail.
	for _, pw := range []string{ownerPW, "nope-nope"} {
		res, out := r.grumpy.do("POST", "/api/control/workmode", `{"miner":"gm","mode":"low","password":"`+pw+`"}`)
		if res.StatusCode != 403 || !strings.Contains(fmtErr(out), "your password") {
			t.Fatalf("password re-check with %q: %d %v", pw, res.StatusCode, out)
		}
	}
	// The owner is unchanged: still controls both miners with the admin password.
	for _, id := range []string{"own", "gm"} {
		if res, out := r.admin.do("POST", "/api/control/workmode", `{"miner":"`+id+`","mode":"medium","password":"`+ownerPW+`"}`); res.StatusCode != 200 {
			t.Fatalf("admin on %s: %d %v", id, res.StatusCode, out)
		}
	}
	if res, _ := r.admin.do("POST", "/api/control/workmode", `{"miner":"gm","mode":"medium","password":"`+grumpyPW+`"}`); res.StatusCode != 403 {
		t.Fatalf("admin with the user's password: %d", res.StatusCode)
	}
	// Audit trail: his commands are in the alert history with his name.
	items, _ := r.s.Alerts.Since(0, 0)
	n := 0
	for _, a := range items {
		if a.Kind == "user" {
			n++
			if a.Title == "" || strings.Contains(a.Title, "Grumpy") || a.By != "Grumpy" || a.Miner != "gm" || strings.Contains(a.Body, testPayoutAddr) || strings.Contains(a.Body, "public-pool") {
				t.Fatalf("audit entry %+v", a)
			}
		}
	}
	if n != len(minerCalls("gm", "")) {
		t.Fatalf("audit entries %d", n)
	}
}

func TestUserViewsEverythingButControlsOnlyHis(t *testing.T) {
	r := newUserRig(t)
	_, st := r.grumpy.do("GET", "/api/state", "")
	if st["role"] != RoleUser || st["view_only"] != false || st["remote"] != nil || st["tailscale"] != nil || st["update"] != nil || st["lan_urls"] != nil {
		t.Fatalf("user state %v", st)
	}
	if u, _ := st["user"].(map[string]any); u["name"] != "Grumpy" {
		t.Fatalf("user name %v", st["user"])
	}
	for _, x := range st["miners"].([]any) {
		m := x.(map[string]any)
		switch m["id"] {
		case "own":
			if m["mine"] != false || m["host"] != "" {
				t.Fatalf("owner miner shown to user: %v", m)
			}
		case "gm":
			if m["mine"] != true || m["host"] == "" {
				t.Fatalf("own miner: %v", m)
			}
		}
	}
	for id, can := range map[string]bool{"own": false, "gm": true} {
		res, out := r.grumpy.do("GET", "/api/live?miner="+id, "")
		if res.StatusCode != 200 || out["can_control"] != can || out["view_only"] != !can {
			t.Fatalf("live %s: %d can=%v view=%v", id, res.StatusCode, out["can_control"], out["view_only"])
		}
		raw, _ := json.Marshal(out)
		if strings.Contains(string(raw), testPayoutAddr) {
			t.Fatalf("live %s leaked the payout address to a user", id)
		}
		res, out = r.grumpy.do("GET", "/api/features?miner="+id, "")
		if res.StatusCode != 200 || out["can_control"] != can {
			t.Fatalf("features %s: %d %v", id, res.StatusCode, out["can_control"])
		}
	}
	for _, p := range []string{"/api/lottery?miner=own", "/api/alerts"} {
		if res, _ := r.grumpy.do("GET", p, ""); res.StatusCode != 200 {
			t.Fatalf("%s: %d", p, res.StatusCode)
		}
	}
}

func TestUserRefusedOwnerEndpoints(t *testing.T) {
	r := newUserRig(t)
	before, _ := os.ReadFile(filepath.Join(r.dir, "config.json"))
	calls := []struct{ method, path, body string }{
		{"GET", "/api/debug", ""},
		{"GET", "/api/remote", ""},
		{"GET", "/api/remote/qr.svg", ""},
		{"GET", "/api/tailscale", ""},
		{"GET", "/api/tailscale/qr.svg", ""},
		{"GET", "/api/security", ""},
		{"GET", "/api/update", ""},
		{"GET", "/api/ntfy", ""},
		{"GET", "/api/ntfy/qr.svg", ""},
		{"GET", "/api/users", ""},
		{"POST", "/api/miners", `{"host":"127.0.0.1:1"}`},
		{"DELETE", "/api/miners/gm", "{}"},
		{"DELETE", "/api/miners/own", "{}"},
		{"POST", "/api/discover", "{}"},
		{"POST", "/api/password", `{"current":"` + grumpyPW + `","new":"takeover1"}`},
		{"POST", "/api/tailscale/serve", `{"on":true}`},
		{"POST", "/api/remote/rotate", "{}"},
		{"POST", "/api/remote", `{"enabled":true}`},
		{"POST", "/api/security/view", `{"password":"viewpass9"}`},
		{"POST", "/api/sessions/revoke", "{}"},
		{"POST", "/api/privacy", `{"networkoff":true}`},
		{"POST", "/api/prefs", `{"advanced_controls":false}`},
		{"POST", "/api/update", `{"auto":false}`},
		{"POST", "/api/autostart", `{"enabled":true}`},
		{"POST", "/api/alerts/settings", `{"kinds":{"block":false}}`},
		{"POST", "/api/alerts/clear", "{}"},
		{"POST", "/api/alerts/test", "{}"},
		{"POST", "/api/ntfy", `{"enabled":true}`},
		{"POST", "/api/ntfy/test", "{}"},
		{"POST", "/api/users", `{"name":"Mallory","password":"mallory1"}`},
		{"POST", "/api/users/u1", `{"miners":["own","gm"]}`},
		{"DELETE", "/api/users/u1", "{}"},
		{"POST", "/api/quit", "{}"},
		{"POST", "/api/install", `{"action":"dismiss"}`},
		{"POST", "/api/features", `{"miner":"gm","fun":{"summary":"off"}}`},
		{"POST", "/api/pi/connect", `{"url":"http://127.0.0.1:1"}`},
	}
	for _, c := range calls {
		res, out := r.grumpy.do(c.method, c.path, c.body)
		if res.StatusCode != 403 && !(strings.HasPrefix(c.path, "/api/pi/") && res.StatusCode == 404) {
			t.Fatalf("user %s %s: %d %v", c.method, c.path, res.StatusCode, out)
		}
	}
	after, _ := os.ReadFile(filepath.Join(r.dir, "config.json"))
	if string(before) != string(after) {
		t.Fatal("a refused call changed the config")
	}
	// Still signed in, still only the one miner.
	if u, _ := r.s.Cfg.userByID("u1"); len(u.Miners) != 1 || u.Miners[0] != "gm" {
		t.Fatalf("user changed: %+v", u.Miners)
	}
	if res, _ := r.grumpy.do("GET", "/api/live?miner=gm", ""); res.StatusCode != 200 {
		t.Fatal("user signed out by refused calls")
	}
}

func TestUserNonHomeWriteRefused(t *testing.T) {
	r := newUserRig(t)
	for _, c := range minerCalls("gm", grumpyPW) {
		res, out := r.grumpy.as(r.s, "203.0.113.9:4444", "POST", c[0], c[1], nil)
		if res.StatusCode != 403 || !strings.Contains(fmtErr(out), "home network") {
			t.Fatalf("public IP %s: %d %v", c[0], res.StatusCode, out)
		}
	}
	// Over a Tailscale share (100.64/10) it works.
	if res, out := r.grumpy.as(r.s, "100.101.102.103:4444", "POST", "/api/control/workmode", `{"miner":"gm","mode":"low","password":"`+grumpyPW+`"}`, nil); res.StatusCode != 200 {
		t.Fatalf("tailscale: %d %v", res.StatusCode, out)
	}
}

func TestUserShareLinkIsViewOnly(t *testing.T) {
	r := newUserRig(t)
	link := shareOn(r.s)
	// A user's cookie carried through the tunnel counts for nothing.
	r.grumpy.ip = "198.51.100.7"
	if _, st := r.grumpy.do("GET", "/api/state", ""); st["role"] == RoleUser || st["authed"] == true {
		t.Fatalf("user session through tunnel: %v", st)
	}
	if res, _ := r.grumpy.do("POST", "/api/control/workmode", `{"miner":"gm","mode":"low","password":"`+grumpyPW+`"}`); res.StatusCode == 200 {
		t.Fatal("user write through tunnel")
	}
	// No username sign-in through the tunnel.
	far := &tclient{t: t, ts: r.ts, ip: "198.51.100.8"}
	if res, _ := far.do("POST", "/api/login", `{"username":"Grumpy","password":"`+grumpyPW+`"}`); res.StatusCode != 403 {
		t.Fatalf("tunnel login: %d", res.StatusCode)
	}
	// The share link itself stays view-only.
	if res, _ := far.do("GET", link, ""); res.StatusCode != 303 {
		t.Fatalf("share link: %d", res.StatusCode)
	}
	if _, st := far.do("GET", "/api/state", ""); st["role"] != RoleView {
		t.Fatalf("share role %v", st["role"])
	}
	for _, c := range minerCalls("gm", grumpyPW) {
		if res, _ := far.do("POST", c[0], c[1]); res.StatusCode != 403 {
			t.Fatalf("share write %s: %d", c[0], res.StatusCode)
		}
	}
}

func TestUserDisableDeleteAndPasswordRevoke(t *testing.T) {
	r := newUserRig(t)
	second := r.login(t, "grumpy", grumpyPW) // names ignore case
	// Owner turns the account off: every session is gone at once (401), and sign-in says so.
	if res, out := r.admin.do("POST", "/api/users/u1", `{"disabled":true}`); res.StatusCode != 200 {
		t.Fatalf("disable: %d %v", res.StatusCode, out)
	}
	for _, c := range []*tclient{r.grumpy, second} {
		if res, _ := c.do("GET", "/api/live?miner=gm", ""); res.StatusCode != 401 {
			t.Fatalf("disabled session: %d", res.StatusCode)
		}
	}
	c := &tclient{t: t, ts: r.ts}
	if res, out := c.do("POST", "/api/login", `{"username":"Grumpy","password":"`+grumpyPW+`"}`); res.StatusCode != 401 || !strings.Contains(fmtErr(out), "turned off") {
		t.Fatalf("disabled login: %d %v", res.StatusCode, out)
	}
	// Even a session that somehow survived is refused while the account is off.
	r.s.Cfg.updateUser("u1", func(u *UserAccount) { u.Disabled = false })
	g := r.login(t, "Grumpy", grumpyPW)
	r.s.Cfg.updateUser("u1", func(u *UserAccount) { u.Disabled = true })
	if res, _ := g.do("GET", "/api/state", ""); res.StatusCode != 200 {
		t.Fatal("state")
	} else if _, st := g.do("GET", "/api/state", ""); st["authed"] == true {
		t.Fatalf("disabled account still authed: %v", st)
	}
	if res, _ := r.admin.do("POST", "/api/users/u1", `{"disabled":false}`); res.StatusCode != 200 {
		t.Fatal("enable")
	}
	g = r.login(t, "Grumpy", grumpyPW)

	// Owner resets his password: old sessions are signed out; the new password works, the old doesn't.
	if res, out := r.admin.do("POST", "/api/users/u1", `{"password":"brandnew22"}`); res.StatusCode != 200 {
		t.Fatalf("reset: %d %v", res.StatusCode, out)
	}
	if res, _ := g.do("GET", "/api/live?miner=gm", ""); res.StatusCode != 401 {
		t.Fatalf("session after reset: %d", res.StatusCode)
	}
	if res, _ := (&tclient{t: t, ts: r.ts}).do("POST", "/api/login", `{"username":"Grumpy","password":"`+grumpyPW+`"}`); res.StatusCode != 401 {
		t.Fatal("old password still works")
	}
	a := r.login(t, "Grumpy", "brandnew22")
	b := r.login(t, "Grumpy", "brandnew22")

	// He changes his own password: his other sessions go, this one stays, the owner stays.
	if res, out := a.do("POST", "/api/me/password", `{"current":"wrong-one","new":"mine-now-1"}`); res.StatusCode != 403 {
		t.Fatalf("own change with a wrong current: %d %v", res.StatusCode, out)
	}
	if res, out := a.do("POST", "/api/me/password", `{"current":"brandnew22","new":"`+ownerPW+`"}`); res.StatusCode != 400 {
		t.Fatalf("own change to the admin password: %d %v", res.StatusCode, out)
	}
	if res, out := a.do("POST", "/api/me/password", `{"current":"brandnew22","new":"mine-now-1"}`); res.StatusCode != 200 {
		t.Fatalf("own change: %d %v", res.StatusCode, out)
	}
	if res, _ := a.do("GET", "/api/live?miner=gm", ""); res.StatusCode != 200 {
		t.Fatal("this session should stay")
	}
	if res, _ := b.do("GET", "/api/live?miner=gm", ""); res.StatusCode != 401 {
		t.Fatal("other session should be signed out")
	}
	if res, _ := r.admin.do("GET", "/api/users", ""); res.StatusCode != 200 {
		t.Fatal("owner signed out by a user's password change")
	}
	if res, _ := r.admin.do("POST", "/api/me/password", `{"current":"`+ownerPW+`","new":"zzzzzz1"}`); res.StatusCode != 403 {
		t.Fatal("me/password is for user accounts only")
	}

	// Owner deletes the account: signed out at once, can't sign in.
	if res, out := r.admin.do("DELETE", "/api/users/u1", "{}"); res.StatusCode != 200 {
		t.Fatalf("delete: %d %v", res.StatusCode, out)
	}
	if res, _ := a.do("GET", "/api/live?miner=gm", ""); res.StatusCode != 401 {
		t.Fatal("deleted user still signed in")
	}
	if res, _ := (&tclient{t: t, ts: r.ts}).do("POST", "/api/login", `{"username":"Grumpy","password":"mine-now-1"}`); res.StatusCode != 401 {
		t.Fatal("deleted user signs in")
	}
	// The admin password never changed through any of this.
	if !r.s.Cfg.CheckPassword(ownerPW) {
		t.Fatal("admin password changed")
	}
}

func TestOwnerManagesUsers(t *testing.T) {
	r := newUserRig(t)
	bad := []string{
		`{"name":"","password":"abcdef1"}`,
		`{"name":"grumpy","password":"abcdef1"}`,      // duplicate, any case
		`{"name":"Pat","password":"short"}`,           // too short
		`{"name":"Pat","password":"` + ownerPW + `"}`, // same as admin
		`{"name":"<b>x</b>","password":"abcdef12"}`,
	}
	for _, b := range bad {
		if res, _ := r.admin.do("POST", "/api/users", b); res.StatusCode == 200 {
			t.Fatalf("accepted %s", b)
		}
	}
	res, out := r.admin.do("POST", "/api/users", `{"name":"Pat","password":"patpass123","miners":["own","nope","own"]}`)
	if res.StatusCode != 200 {
		t.Fatalf("add: %d %v", res.StatusCode, out)
	}
	raw, _ := json.Marshal(out)
	if strings.Contains(string(raw), "hash") || strings.Contains(string(raw), "salt") || strings.Contains(string(raw), "patpass123") {
		t.Fatalf("users list leaks secrets: %s", raw)
	}
	p, ok := r.s.Cfg.userByName("pat")
	if !ok || len(p.Miners) != 1 || p.Miners[0] != "own" {
		t.Fatalf("pat %+v", p)
	}
	file, _ := os.ReadFile(filepath.Join(r.dir, "config.json"))
	if strings.Contains(string(file), "patpass123") || strings.Contains(string(file), grumpyPW) {
		t.Fatal("plaintext password saved")
	}
	// Reassign: Grumpy now has no miners and loses control at once.
	if res, _ := r.admin.do("POST", "/api/users/u1", `{"miners":[]}`); res.StatusCode != 200 {
		t.Fatal("reassign")
	}
	if res, _ := r.grumpy.do("POST", "/api/control/workmode", `{"miner":"gm","mode":"low","password":"`+grumpyPW+`"}`); res.StatusCode != 403 {
		t.Fatal("control after unassign")
	}
	// Removing a miner drops it from every account.
	if res, _ := r.admin.do("DELETE", "/api/miners/own", "{}"); res.StatusCode != 200 {
		t.Fatal("delete miner")
	}
	if p, _ := r.s.Cfg.userByName("Pat"); len(p.Miners) != 0 {
		t.Fatalf("stale assignment %v", p.Miners)
	}
	// Users need an admin password to exist.
	cfg, _ := LoadConfig(t.TempDir())
	s := &Server{Cfg: cfg, Poll: NewPoller(t.TempDir(), time.Hour), Static: web.FS}
	ts := newTestServerFrom(t, s)
	c := &tclient{t: t, ts: ts}
	if res, _ := c.do("POST", "/api/users", `{"name":"Pat","password":"patpass123"}`); res.StatusCode != 409 && res.StatusCode != 403 {
		t.Fatalf("user without admin password: %d", res.StatusCode)
	}
}

func TestLoginWithoutUsernameUnchanged(t *testing.T) {
	r := newUserRig(t)
	if res, _ := r.admin.do("POST", "/api/security/view", `{"password":"viewonly9"}`); res.StatusCode != 200 {
		t.Fatal("view password")
	}
	for pw, role := range map[string]string{ownerPW: RoleAdmin, "viewonly9": RoleView} {
		c := &tclient{t: t, ts: r.ts}
		if res, out := c.do("POST", "/api/login", `{"password":"`+pw+`"}`); res.StatusCode != 200 || out["role"] != role {
			t.Fatalf("login %s: %d %v", role, res.StatusCode, out)
		}
	}
	// A user's password alone (no username) is not a sign-in.
	c := &tclient{t: t, ts: r.ts}
	if res, _ := c.do("POST", "/api/login", `{"password":"`+grumpyPW+`"}`); res.StatusCode != 401 {
		t.Fatal("user password without username signed in")
	}
	// Unknown name and wrong password give the same answer.
	_, a := c.do("POST", "/api/login", `{"username":"nobody","password":"x"}`)
	_, b := c.do("POST", "/api/login", `{"username":"Grumpy","password":"x"}`)
	if fmtErr(a) != fmtErr(b) {
		t.Fatalf("%v vs %v", a, b)
	}
	// The owner's password with a username is not the owner.
	if res, _ := (&tclient{t: t, ts: r.ts}).do("POST", "/api/login", `{"username":"Grumpy","password":"`+ownerPW+`"}`); res.StatusCode != 401 {
		t.Fatal("admin password as a user")
	}
}

// A 0.9.11 config.json loads with no users and saves without a users key.
func TestConfigMigrationNoUsers(t *testing.T) {
	dir := t.TempDir()
	old := `{"config_version":2,"miners":[{"id":"a1","name":"Nano","host":"127.0.0.1","port":1,"kind":"cgminer","opts":{}}],"password_hash":"x","password_salt":"00","remote":{"enabled":false},"security":{},"privacy":{},"fun":{},"allow_wifi":true,"advanced_controls":true,"ntfy":{}}`
	os.WriteFile(filepath.Join(dir, "config.json"), []byte(old), 0o600)
	cfg, err := LoadConfig(dir)
	if err != nil || len(cfg.Users) != 0 || len(cfg.Miners) != 1 || !cfg.Advanced || cfg.PasswordHash != "x" {
		t.Fatalf("load: %v %+v", err, cfg.ConfigData)
	}
	cfg.Save()
	b, _ := os.ReadFile(filepath.Join(dir, "config.json"))
	if strings.Contains(string(b), "users") {
		t.Fatalf("users key written for a config without users: %s", b)
	}
	var a, z map[string]any
	json.Unmarshal([]byte(old), &a)
	json.Unmarshal(b, &z)
	for k := range a {
		if _, ok := z[k]; !ok {
			t.Fatalf("lost key %s", k)
		}
	}
}

// ---------------- permission matrix (per-user v2, on v0.9.12) ----------------

// TestPermissionMatrix walks every role against every miner write and every
// owner-only endpoint. Rows: owner, user on his own miner, user on the owner's
// miner, view-only password, share link.
func TestPermissionMatrix(t *testing.T) {
	r := newUserRig(t)
	if res, _ := r.admin.do("POST", "/api/security/view", `{"password":"viewonly9"}`); res.StatusCode != 200 {
		t.Fatal("view password")
	}
	view := &tclient{t: t, ts: r.ts}
	if res, _ := view.do("POST", "/api/login", `{"password":"viewonly9"}`); res.StatusCode != 200 {
		t.Fatal("view login")
	}

	type row struct {
		name string
		c    *tclient
		pw   string
	}
	rows := []row{{"owner", r.admin, ownerPW}, {"user", r.grumpy, grumpyPW}, {"view", view, ownerPW}}

	// Miner writes: allowed only for the owner (both miners) and the user on "gm".
	want := map[string]map[string]bool{
		"owner": {"own": true, "gm": true},
		"user":  {"own": false, "gm": true},
		"view":  {"own": false, "gm": false},
	}
	for _, rw := range rows {
		for _, id := range []string{"own", "gm"} {
			for _, c := range minerCalls(id, rw.pw) {
				if rw.name == "owner" && c[0] == "/api/control/pool" { // the owner sends the worker; only users may leave it empty
					c[1] = strings.Replace(c[1], `"worker":""`, `"worker":"owner.worker"`, 1)
				}
				res, out := rw.c.do("POST", c[0], c[1])
				ok := res.StatusCode == 200
				if ok != want[rw.name][id] {
					t.Errorf("%s %s on %s: %d %v", rw.name, c[0], id, res.StatusCode, out)
				}
				if !ok && res.StatusCode != 403 {
					t.Errorf("%s %s on %s: refused with %d, want 403", rw.name, c[0], id, res.StatusCode)
				}
			}
		}
	}

	// Owner-only reads and writes: refused for the user and for view-only.
	ownerOnly := []struct{ method, path, body string }{
		{"GET", "/api/users", ""},
		{"POST", "/api/users", `{"name":"X","password":"xxxxxx1"}`},
		{"POST", "/api/users/u1", `{"disabled":true}`},
		{"DELETE", "/api/users/u1", "{}"},
		{"GET", "/api/remote", ""},
		{"GET", "/api/tailscale", ""},
		{"GET", "/api/security", ""},
		{"GET", "/api/update", ""},
		{"GET", "/api/ntfy", ""},
		{"POST", "/api/miners", `{"host":"127.0.0.1:1"}`},
		{"DELETE", "/api/miners/gm", "{}"},
		{"POST", "/api/alerts/settings", `{"kinds":{"block":false}}`},
		{"POST", "/api/alerts/clear", "{}"},
	}
	for _, rw := range rows[1:] {
		for _, c := range ownerOnly {
			if res, out := rw.c.do(c.method, c.path, c.body); res.StatusCode != 403 {
				t.Errorf("%s %s %s: %d %v, want 403", rw.name, c.method, c.path, res.StatusCode, out)
			}
		}
	}
	for _, c := range ownerOnly[:1] {
		if res, _ := r.admin.do(c.method, c.path, c.body); res.StatusCode != 200 {
			t.Errorf("owner %s %s: %d", c.method, c.path, res.StatusCode)
		}
	}
	if u, _ := r.s.Cfg.userByID("u1"); u.Disabled || len(u.Miners) != 1 {
		t.Fatalf("a refused call changed the account: %+v", u)
	}
}

// TestUserAdvancedOffKeepsPoolAndRebootLocked: pools and reboot stay behind the
// owner's Advanced miner controls switch, for users too.
func TestUserAdvancedOffKeepsPoolAndRebootLocked(t *testing.T) {
	r := newUserRig(t)
	r.s.Cfg.mu.Lock()
	r.s.Cfg.Advanced = false
	r.s.Cfg.mu.Unlock()
	for _, c := range minerCalls("gm", grumpyPW) {
		res, out := r.grumpy.do("POST", c[0], c[1])
		adv := c[0] == "/api/control/pool" || c[0] == "/api/control/reboot"
		if adv && (res.StatusCode != 403 || !strings.Contains(fmtErr(out), "Advanced")) {
			t.Errorf("%s with advanced off: %d %v", c[0], res.StatusCode, out)
		}
		if !adv && res.StatusCode != 200 {
			t.Errorf("%s with advanced off: %d %v", c[0], res.StatusCode, out)
		}
	}
	if r.gm.Reboots != 0 {
		t.Fatalf("reboot reached the miner with advanced off")
	}
}

// TestUserFleetAndAlertsLeakNothing: the v3.1 fleet summary and the alert
// history a user sees carry no payout address, no other miner's IP, no share
// link and no notification settings.
func TestUserFleetAndAlertsLeakNothing(t *testing.T) {
	r := newUserRig(t)
	link := shareOn(r.s)
	r.s.Alerts.Log(Alert{Kind: "link", Level: "info", Title: "New share link", URL: "https://example.trycloudflare.com" + link,
		Body: "Your share link changed."})
	ownHost := r.s.Cfg.Miners[0].Host + ":" + strconv.Itoa(r.s.Cfg.Miners[0].Port)

	for _, p := range []string{"/api/state", "/api/live?miner=own", "/api/live?miner=gm"} {
		res, out := r.grumpy.do("GET", p, "")
		if res.StatusCode != 200 {
			t.Fatalf("%s: %d", p, res.StatusCode)
		}
		f, ok := out["fleet"].(map[string]any)
		if !ok || f["total"] != float64(2) {
			t.Fatalf("%s fleet: %v", p, out["fleet"])
		}
		raw, _ := json.Marshal(out)
		for _, bad := range []string{testPayoutAddr, link, "trycloudflare", "tailscale", "\"remote\""} {
			if strings.Contains(string(raw), bad) {
				t.Errorf("%s leaked %q to a user", p, bad)
			}
		}
		fr, _ := json.Marshal(f)
		if strings.Contains(string(fr), ownHost) || strings.Contains(string(fr), "host") {
			t.Errorf("%s fleet carries an address: %s", p, fr)
		}
	}

	res, out := r.grumpy.do("GET", "/api/alerts", "")
	if res.StatusCode != 200 {
		t.Fatalf("alerts: %d", res.StatusCode)
	}
	for _, k := range []string{"kinds", "desktop", "desktop_available", "daily_summary_at"} {
		if _, has := out[k]; has {
			t.Errorf("user sees notification setting %q", k)
		}
	}
	raw, _ := json.Marshal(out)
	if strings.Contains(string(raw), link) || strings.Contains(string(raw), "trycloudflare") {
		t.Errorf("user sees the share link in alerts: %s", raw)
	}
	// The owner still sees the link and the settings.
	_, ao := r.admin.do("GET", "/api/alerts", "")
	raw, _ = json.Marshal(ao)
	if !strings.Contains(string(raw), link) || ao["kinds"] == nil {
		t.Errorf("owner alerts changed: %s", raw)
	}
}
