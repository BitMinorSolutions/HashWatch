package app

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/hashwatch/hashwatch/web"
)

type persistRig struct {
	t   *testing.T
	dir string
	s   *Server
	mu  sync.Mutex
	now time.Time
}

var persistUsers struct {
	sync.Once
	u                    UserAccount
	adminHash, adminSalt string
}

func persistSetup() {
	persistUsers.Do(func() {
		u := UserAccount{ID: "u1", Name: "Grumpy"}
		u.setPassword(grumpyPW)
		persistUsers.u = u
		c := &Config{}
		c.SetPassword(ownerPW)
		persistUsers.adminHash, persistUsers.adminSalt = c.PasswordHash, c.PasswordSalt
	})
}

func (p *persistRig) clock() time.Time {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.now
}

func (p *persistRig) advance(d time.Duration) {
	p.mu.Lock()
	p.now = p.now.Add(d)
	p.mu.Unlock()
}

func newPersistRig(t *testing.T) *persistRig {
	t.Helper()
	persistSetup()
	p := &persistRig{t: t, dir: t.TempDir(), now: time.Now().UTC()}
	cfg, err := LoadConfig(p.dir)
	if err != nil {
		t.Fatal(err)
	}
	cfg.PasswordHash, cfg.PasswordSalt = persistUsers.adminHash, persistUsers.adminSalt
	cfg.Users = []UserAccount{persistUsers.u}
	cfg.Remote.Enabled = true
	cfg.Security.ViewLink = "test-share-link-token"
	vc := &Config{}
	vc.SetPassword("viewerpass1")
	cfg.Security.ViewHash, cfg.Security.ViewSalt = vc.PasswordHash, vc.PasswordSalt
	if err := cfg.Save(); err != nil {
		t.Fatal(err)
	}
	p.start()
	return p
}

// start simulates a process start: a new Server reading the same config folder.
func (p *persistRig) start() {
	p.t.Helper()
	cfg, err := LoadConfig(p.dir)
	if err != nil {
		p.t.Fatal(err)
	}
	p.s = &Server{Cfg: cfg, Poll: NewPoller(p.t.TempDir(), time.Hour), Static: web.FS, Now: p.clock}
	p.s.Handler()
}

func (p *persistRig) req(method, path, body, token string, tunnel bool) *httptest.ResponseRecorder {
	p.t.Helper()
	r := httptest.NewRequest(method, path, strings.NewReader(body))
	r.RemoteAddr = "127.0.0.1:12345"
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("User-Agent", "HashWatch persistence test")
	r.Header.Set("X-CSRF-Token", "test-csrf")
	r.AddCookie(&http.Cookie{Name: csrfCookie, Value: "test-csrf"})
	if token != "" {
		r.AddCookie(&http.Cookie{Name: "hw_session", Value: token})
	}
	if tunnel {
		r.Header.Set("Cf-Ray", "test")
		r.Header.Set("Cf-Connecting-Ip", "203.0.113.9")
	}
	w := httptest.NewRecorder()
	p.s.Handler().ServeHTTP(w, r)
	return w
}

func respToken(p *persistRig, w *httptest.ResponseRecorder) string {
	p.t.Helper()
	for _, c := range w.Result().Cookies() {
		if c.Name == "hw_session" && c.Value != "" {
			return c.Value
		}
	}
	p.t.Fatalf("no session cookie: status %d, body %s", w.Code, w.Body.String())
	return ""
}

func (p *persistRig) login(user, pw string) string {
	p.t.Helper()
	b, _ := json.Marshal(map[string]string{"username": user, "password": pw})
	w := p.req("POST", "/api/login", string(b), "", false)
	if w.Code != 200 {
		p.t.Fatalf("login status %d: %s", w.Code, w.Body.String())
	}
	return respToken(p, w)
}

func (p *persistRig) role(token string, tunnel bool) string {
	p.t.Helper()
	w := p.req("GET", "/api/state", "", token, tunnel)
	var out map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
		p.t.Fatal(err)
	}
	role, _ := out["role"].(string)
	return role
}

func (p *persistRig) want(name, token, role string) {
	p.t.Helper()
	if got := p.role(token, false); got != role {
		p.t.Fatalf("%s: role %q, want %q", name, got, role)
	}
}

func (p *persistRig) ok(method, path, body, token string) *httptest.ResponseRecorder {
	p.t.Helper()
	w := p.req(method, path, body, token, false)
	if w.Code != 200 {
		p.t.Fatalf("%s %s: status %d: %s", method, path, w.Code, w.Body.String())
	}
	return w
}

func (p *persistRig) file() string { return filepath.Join(p.dir, sessionsFileName) }

func (p *persistRig) disk() storedSessions {
	p.t.Helper()
	b, err := os.ReadFile(p.file())
	if err != nil {
		p.t.Fatal(err)
	}
	var d storedSessions
	if err := json.Unmarshal(b, &d); err != nil {
		p.t.Fatal(err)
	}
	return d
}

func (p *persistRig) editDisk(f func(*storedSessions)) {
	p.t.Helper()
	d := p.disk()
	f(&d)
	b, _ := json.Marshal(d)
	if err := os.WriteFile(p.file(), b, 0o600); err != nil {
		p.t.Fatal(err)
	}
}

func (p *persistRig) writes() int {
	p.s.mu.Lock()
	defer p.s.mu.Unlock()
	return p.s.sessStore.writes
}

func TestPersistSessionsRoundTrip(t *testing.T) {
	p := newPersistRig(t)
	admin := p.login("", ownerPW)
	user := p.login("Grumpy", grumpyPW)
	view := p.login("", "viewerpass1")

	info, err := os.Stat(p.file())
	if err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
		t.Fatalf("mode %v, want 0600", info.Mode().Perm())
	}
	b, _ := os.ReadFile(p.file())
	d := p.disk()
	if len(d.Sessions) != 3 {
		t.Fatalf("saved %d sessions, want 3", len(d.Sessions))
	}
	entries, _ := os.ReadDir(p.dir)
	for _, tok := range []string{admin, user, view} {
		sum := sha256.Sum256([]byte(tok))
		found := false
		for _, se := range d.Sessions {
			found = found || se.TokenHash == hex.EncodeToString(sum[:])
		}
		if !found {
			t.Fatal("token hash missing from disk")
		}
		for _, e := range entries {
			if e.IsDir() {
				continue
			}
			data, _ := os.ReadFile(filepath.Join(p.dir, e.Name()))
			if bytes.Contains(data, []byte(tok)) {
				t.Fatalf("raw session token found in %s", e.Name())
			}
		}
		p.s.mu.Lock()
		_, rawKey := p.s.sessions[tok]
		p.s.mu.Unlock()
		if rawKey {
			t.Fatal("sessions map is keyed by the raw token")
		}
		// Knowing the stored hash must not let anyone sign in.
		p.want("hash used as cookie", sessionHash(tok), "")
	}
	if len(b) > 4096 {
		t.Fatalf("three sessions took %d bytes", len(b))
	}

	p.advance(time.Minute)
	p.want("admin", admin, RoleAdmin)
	p.s.CloseSessions()
	p.start()
	p.want("admin after restart", admin, RoleAdmin)
	p.want("user after restart", user, RoleUser)
	p.want("viewer after restart", view, RoleView)
	p.s.mu.Lock()
	se := p.s.sessions[sessionHash(user)]
	if se == nil || se.User != "u1" || se.Via != "user-password" || se.IP != "127.0.0.1" ||
		!se.LastSeen.Equal(p.clock()) || !se.Exp.Equal(se.Created.Add(sessTTL)) {
		t.Errorf("restored user session differs: %+v", se)
	}
	p.s.mu.Unlock()
}

func TestPersistSessionsRevocationsSurviveRestart(t *testing.T) {
	cases := []string{"logout", "everywhere", "disable", "reset", "delete", "own password", "owner password", "owner password removed", "view password removed"}
	for _, tc := range cases {
		t.Run(tc, func(t *testing.T) {
			p := newPersistRig(t)
			admin := p.login("", ownerPW)
			user := p.login("Grumpy", grumpyPW)
			user2 := p.login("Grumpy", grumpyPW)
			view := p.login("", "viewerpass1")
			var kept string
			switch tc {
			case "logout":
				p.ok("POST", "/api/logout", "{}", user)
			case "everywhere":
				p.ok("POST", "/api/sessions/revoke", "{}", admin)
				kept = admin
			case "disable":
				p.ok("POST", "/api/users/u1", `{"disabled":true}`, admin)
			case "reset":
				p.ok("POST", "/api/users/u1", `{"password":"newpassword123"}`, admin)
			case "delete":
				p.ok("DELETE", "/api/users/u1", "", admin)
			case "own password":
				p.ok("POST", "/api/me/password", `{"current":"grumpypass1","new":"newpassword123"}`, user2)
				kept = user2
			case "owner password":
				w := p.ok("POST", "/api/password", `{"current":"ownerpass1","new":"newownerpass1"}`, admin)
				kept = respToken(p, w)
			case "owner password removed":
				p.s.Cfg.mu.Lock()
				p.s.Cfg.Remote.Enabled = false
				p.s.Cfg.mu.Unlock()
				p.ok("POST", "/api/security/view", `{"password":""}`, admin)
				p.ok("POST", "/api/password", `{"current":"ownerpass1","new":""}`, admin)
			case "view password removed":
				p.ok("POST", "/api/security/view", `{"password":""}`, admin)
				user = view
			}
			// Check the disk before restarting: no clean shutdown flush.
			revoked := []string{user}
			switch tc {
			case "everywhere", "owner password", "owner password removed":
				revoked = []string{user, user2, view}
				if tc != "everywhere" {
					revoked = append(revoked, admin)
				}
			case "disable", "reset", "delete":
				revoked = append(revoked, user2)
			}
			for _, se := range p.disk().Sessions {
				for _, tok := range revoked {
					if se.TokenHash == sessionHash(tok) {
						t.Fatal("revoked session still on disk")
					}
				}
			}
			p.start()
			if tc == "owner password removed" {
				if n := len(p.s.sessions); n != 0 {
					t.Fatalf("%d sessions restored after removing owner password", n)
				}
				return
			}
			for _, tok := range revoked {
				p.want("revoked", tok, "")
			}
			if kept != "" && p.role(kept, false) == "" {
				t.Fatal("the kept session was lost")
			}
			if tc == "disable" {
				// Turning the account back on doesn't restore the old sign-in.
				a := p.login("", ownerPW)
				p.ok("POST", "/api/users/u1", `{"disabled":false}`, a)
				p.start()
				p.want("re-enabled user", user, "")
			}
		})
	}
}

// Even if the process dies after config.json changed and before sessions.json
// did, the old sign-ins aren't restored.
func TestPersistSessionsDropChangedAccounts(t *testing.T) {
	cases := map[string]func(*Config, *storedSessions){
		"deleted user":  func(c *Config, d *storedSessions) { c.Users = nil },
		"disabled user": func(c *Config, d *storedSessions) { c.Users[0].Disabled = true },
		"reset user":    func(c *Config, d *storedSessions) { c.Users[0].Hash = "different" },
		"role changed":  func(c *Config, d *storedSessions) { d.Sessions[1].Role = RoleAdmin },
		"user changed":  func(c *Config, d *storedSessions) { d.Sessions[1].User = "someone-else" },
		"user missing":  func(c *Config, d *storedSessions) { d.Sessions[1].User = "" },
		"unknown role":  func(c *Config, d *storedSessions) { d.Sessions[1].Role = "root" },
	}
	for name, change := range cases {
		t.Run(name, func(t *testing.T) {
			p := newPersistRig(t)
			admin := p.login("", ownerPW)
			p.advance(time.Second)
			user := p.login("Grumpy", grumpyPW)
			cfg, _ := LoadConfig(p.dir)
			p.editDisk(func(d *storedSessions) { change(cfg, d) })
			if err := cfg.Save(); err != nil {
				t.Fatal(err)
			}
			p.start()
			p.want("user", user, "")
			p.want("admin", admin, RoleAdmin)
		})
	}
	for _, name := range []string{"owner", "owner removed"} {
		t.Run(name, func(t *testing.T) {
			p := newPersistRig(t)
			p.login("", ownerPW)
			cfg, _ := LoadConfig(p.dir)
			cfg.Remote.Enabled = false
			if name == "owner" {
				cfg.SetPassword("anotherowner1")
			} else {
				cfg.SetPassword("")
			}
			cfg.Save()
			p.start()
			if len(p.s.sessions) != 0 {
				t.Fatal("session restored after owner password changed")
			}
		})
	}
}

func TestPersistSessionsShareLink(t *testing.T) {
	p := newPersistRig(t)
	admin := p.login("", ownerPW)
	user := p.login("Grumpy", grumpyPW)
	link := respToken(p, p.req("GET", "/v/test-share-link-token", "", "", true))
	p.start()
	if got := p.role(link, true); got != RoleView {
		t.Fatalf("restored share session role %q", got)
	}
	for _, tok := range []string{admin, user} {
		if got := p.role(tok, true); got != "" {
			t.Fatalf("share tunnel accepted restored session with role %q", got)
		}
		if w := p.req("POST", "/api/prefs", `{"gentle":true}`, tok, true); w.Code != 403 && w.Code != 401 {
			t.Fatalf("share tunnel write: %d", w.Code)
		}
	}
	if w := p.req("POST", "/api/login", `{"password":"ownerpass1"}`, "", true); w.Code != 403 {
		t.Fatalf("share tunnel login: %d", w.Code)
	}

	// A stored share-link session that claims to be admin is dropped on load.
	saved, _ := os.ReadFile(p.file())
	p.editDisk(func(d *storedSessions) {
		for i := range d.Sessions {
			if d.Sessions[i].TokenHash == sessionHash(link) {
				d.Sessions[i].Role = RoleAdmin
			}
		}
	})
	p.start()
	p.want("tampered share session", link, "")

	for _, rotate := range []bool{false, true} {
		if err := os.WriteFile(p.file(), saved, 0o600); err != nil {
			t.Fatal(err)
		}
		cfg, _ := LoadConfig(p.dir)
		cfg.Remote.Enabled = rotate
		cfg.Security.ViewLink = "another-share-link"
		cfg.Save()
		p.start()
		p.want("share session after link changed", link, "")
	}

	// Live rotation/off revokes and saves immediately.
	p2 := newPersistRig(t)
	a := p2.login("", ownerPW)
	l := respToken(p2, p2.req("GET", "/v/test-share-link-token", "", "", true))
	p2.s.revokeShare()
	p2.start()
	p2.want("revoked share", l, "")
	p2.want("admin", a, RoleAdmin)
}

func TestPersistSessionsCaps(t *testing.T) {
	p := newPersistRig(t)
	var owner []string
	user := p.login("Grumpy", grumpyPW)
	for i := 0; i < 12; i++ {
		p.advance(time.Second)
		owner = append(owner, p.login("", ownerPW))
	}
	p.start()
	for i, tok := range owner {
		want := RoleAdmin
		if i < 2 {
			want = ""
		}
		p.want(fmt.Sprintf("owner session %d", i), tok, want)
	}
	p.want("other account unaffected", user, RoleUser)

	// Fill up across several accounts: 50 total, oldest go first.
	var all []string
	issue := func(id string) string {
		r := httptest.NewRequest("GET", "/", nil)
		w := httptest.NewRecorder()
		p.advance(time.Second)
		p.s.issueFor(w, r, RoleUser, "user-password", id)
		return respToken(p, w)
	}
	for i := 2; i <= 6; i++ {
		id := fmt.Sprintf("u%d", i)
		u := persistUsers.u
		u.ID, u.Name = id, fmt.Sprintf("User%d", i)
		p.s.Cfg.mu.Lock()
		p.s.Cfg.Users = append(p.s.Cfg.Users, u)
		p.s.Cfg.mu.Unlock()
		for j := 0; j < 10; j++ {
			all = append(all, issue(id))
		}
	}
	p.s.Cfg.Save()
	if n := len(p.disk().Sessions); n != 50 {
		t.Fatalf("disk has %d sessions, want 50", n)
	}
	p.start()
	if n := len(p.s.sessions); n != 50 {
		t.Fatalf("restored %d sessions, want 50", n)
	}
	p.want("oldest", owner[10], "")
	p.want("newest", all[len(all)-1], RoleUser)
	t.Logf("50 sessions: %d bytes", func() int { b, _ := os.ReadFile(p.file()); return len(b) }())

	// Loading a file over the limits also enforces them.
	p.editDisk(func(d *storedSessions) {
		extra := d.Sessions[0]
		for i := 0; i < 3; i++ {
			extra.TokenHash = sessionHash(fmt.Sprintf("extra-%d", i))
			extra.ID = fmt.Sprintf("extra-%d", i)
			extra.Created = extra.Created.Add(-time.Hour)
			d.Sessions = append(d.Sessions, extra)
		}
	})
	p.start()
	counts := map[string]int{}
	for _, se := range p.s.sessions {
		counts[sessionAccount(se)]++
	}
	for a, n := range counts {
		if n > 10 {
			t.Fatalf("%s has %d sessions", a, n)
		}
	}
	if len(p.s.sessions) != 50 {
		t.Fatalf("loaded %d sessions", len(p.s.sessions))
	}
}

func TestPersistSessionsExpiry(t *testing.T) {
	p := newPersistRig(t)
	old := p.login("", ownerPW)
	p.advance(24 * time.Hour)
	newer := p.login("Grumpy", grumpyPW)

	// Next write prunes expired sessions, even if nobody used them since.
	p.advance(6 * 24 * time.Hour)
	p.login("", ownerPW)
	d := p.disk()
	if len(d.Sessions) != 2 {
		t.Fatalf("write kept %d sessions, want 2", len(d.Sessions))
	}
	for _, se := range d.Sessions {
		if se.TokenHash == sessionHash(old) {
			t.Fatal("expired session written to disk")
		}
	}

	// Idle expiry on load.
	p.editDisk(func(d *storedSessions) {
		for i := range d.Sessions {
			if d.Sessions[i].TokenHash == sessionHash(newer) {
				d.Sessions[i].LastSeen = p.clock().Add(-sessTTL)
			}
		}
	})
	p.start()
	if len(p.s.sessions) != 1 {
		t.Fatalf("loaded %d sessions, want 1", len(p.s.sessions))
	}
	p.advance(sessTTL)
	p.start()
	if len(p.s.sessions) != 0 {
		t.Fatalf("loaded %d expired sessions", len(p.s.sessions))
	}
}

func TestPersistSessionsReadsDoNotWrite(t *testing.T) {
	p := newPersistRig(t)
	admin := p.login("", ownerPW)
	user := p.login("Grumpy", grumpyPW)
	if n := p.writes(); n != 2 {
		t.Fatalf("%d writes after two sign-ins", n)
	}
	before, _ := os.ReadFile(p.file())
	info, _ := os.Stat(p.file())
	for i := 0; i < 20; i++ {
		p.advance(time.Second)
		for _, tok := range []string{admin, user} {
			if w := p.req("GET", "/api/state", "", tok, false); w.Code != 200 {
				t.Fatal(w.Code)
			}
			p.req("GET", "/", "", tok, false)
		}
		p.req("GET", "/api/users", "", admin, false)
	}
	// Invalid cookies and unauthenticated sign-outs don't write either.
	p.req("GET", "/api/state", "", "not-a-session", false)
	p.req("POST", "/api/logout", "{}", "not-a-session", false)

	p.s.flushSessions(true) // less than 10 minutes since the last write
	if n := p.writes(); n != 2 {
		t.Fatalf("reads caused writes: %d, want 2", n)
	}
	after, _ := os.ReadFile(p.file())
	info2, _ := os.Stat(p.file())
	if !bytes.Equal(before, after) || !os.SameFile(info, info2) {
		t.Fatal("session file changed during reads")
	}

	p.s.mu.Lock()
	p.s.sessStore.lastWrite = time.Now().Add(-sessionsFlushEvery)
	p.s.mu.Unlock()
	p.s.flushSessions(true)
	p.s.flushSessions(true)
	if n := p.writes(); n != 3 {
		t.Fatalf("periodic flush: %d writes, want 3", n)
	}
	for _, se := range p.disk().Sessions {
		if !se.LastSeen.Equal(p.clock()) {
			t.Fatal("periodic flush didn't save last-seen")
		}
	}

	p.advance(time.Second)
	p.want("admin", admin, RoleAdmin)
	p.s.CloseSessions()
	p.s.CloseSessions()
	if n := p.writes(); n != 4 {
		t.Fatalf("shutdown flush: %d writes, want 4", n)
	}

	p.start()
	if n := p.writes(); n != 0 {
		t.Fatalf("startup wrote %d times", n)
	}
	p.ok("POST", "/api/logout", "{}", admin)
	if n := p.writes(); n != 1 {
		t.Fatalf("logout: %d writes, want 1", n)
	}
}

func TestPersistSessionsMissingOrCorrupt(t *testing.T) {
	p := newPersistRig(t)
	var logs bytes.Buffer
	log.SetOutput(&logs)
	t.Cleanup(func() { log.SetOutput(os.Stderr) })

	p.start()
	if !strings.Contains(logs.String(), "sessions: no saved") {
		t.Fatalf("missing file not logged: %s", logs.String())
	}
	for _, content := range []string{"", "{broken", "null", "{}", `{"version":1,"sessions":[{"token_sha256":"bad"}]}`, `{"version":99,"sessions":[]}`} {
		logs.Reset()
		if err := os.WriteFile(p.file(), []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
		p.start()
		if len(p.s.sessions) != 0 {
			t.Fatalf("corrupt file %q loaded sessions", content)
		}
		if !strings.Contains(logs.String(), "sessions: can't read") {
			t.Fatalf("corrupt file %q not logged", content)
		}
	}
	// The next sign-in replaces the corrupt file.
	admin := p.login("", ownerPW)
	p.start()
	p.want("admin after recovery", admin, RoleAdmin)
}
