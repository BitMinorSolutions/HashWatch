package app

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"net"
	"net/http"
	"regexp"
	"sort"
	"strconv"
	"strings"

	"github.com/hashwatch/hashwatch/internal/model"
)

// UserAccount is a person the owner lets in with their own sign-in (V0.10
// per-user access). A user can watch every miner, but can control only the
// miners the owner assigned to them. They never see or change global settings.
// The password is stored the same way as the admin password: PBKDF2 with a
// random per-user salt. Plain text is never stored or logged.
type UserAccount struct {
	ID       string   `json:"id"`
	Name     string   `json:"name"`
	Hash     string   `json:"hash"`
	Salt     string   `json:"salt"`
	Disabled bool     `json:"disabled,omitempty"`
	Miners   []string `json:"miners,omitempty"`
	Created  int64    `json:"created,omitempty"`
}

// OwnerLabel is how the owner is named in the alert history (Alert.By).
// A user account can't take this name, so a user's entry can't pass as the owner's.
const OwnerLabel = "Owner"

// hideMinerAddr removes a miner's address from an /api/live reply: the
// miner_host field, and the address inside connection errors ("dial tcp
// 192.168.1.167:4028: ...") in query_errors and last_err. Used when a user
// account looks at a miner that isn't assigned to it.
func hideMinerAddr(out map[string]any, id string, cfg *Config) {
	var addrs []string
	if m, ok := cfg.minerByID(id); ok && m.Host != "" {
		addrs = append(addrs, net.JoinHostPort(m.Host, strconv.Itoa(m.Port)), m.Host)
	}
	scrub := func(s string) string {
		for _, a := range addrs {
			s = strings.ReplaceAll(s, a, "the miner")
		}
		return s
	}
	switch d := out["data"].(type) {
	case *model.Snapshot:
		if d != nil {
			c := *d
			if c.MinerHost != "" {
				addrs = append(addrs, c.MinerHost)
			}
			c.MinerHost = ""
			if c.QueryErrors != nil {
				c.QueryErrors = append([]string(nil), c.QueryErrors...)
				for i := range c.QueryErrors {
					c.QueryErrors[i] = scrub(c.QueryErrors[i])
				}
			}
			out["data"] = &c
		}
	case map[string]any: // payout scrubbing already turned it into plain JSON
		if h, _ := d["miner_host"].(string); h != "" {
			addrs = append(addrs, h)
		}
		d["miner_host"] = ""
		if qe, ok := d["query_errors"].([]any); ok {
			for i, e := range qe {
				if s, ok := e.(string); ok {
					qe[i] = scrub(s)
				}
			}
		}
	}
	if e, ok := out["last_err"].(string); ok {
		out["last_err"] = scrub(e)
	}
}

// ErrUserScope is the answer to a user account asking for an owner-only thing.
const ErrUserScope = "Your account can't change this. Only the owner can."

// ErrNotYourMiner is the answer to a user account controlling a miner that isn't theirs.
const ErrNotYourMiner = "View only: this miner isn't assigned to your account."

var userNameRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9 ._-]{0,31}$`)

func (u UserAccount) owns(minerID string) bool {
	for _, id := range u.Miners {
		if id == minerID {
			return true
		}
	}
	return false
}

func (u *UserAccount) setPassword(pw string) {
	salt := make([]byte, 16)
	rand.Read(salt)
	u.Salt = hex.EncodeToString(salt)
	u.Hash = hashPw(pw, u.Salt)
}

func (u UserAccount) checkPassword(pw string) bool {
	if u.Hash == "" || pw == "" {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(hashPw(pw, u.Salt)), []byte(u.Hash)) == 1
}

// userByID returns a copy of the account.
func (c *Config) userByID(id string) (UserAccount, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, u := range c.Users {
		if u.ID == id {
			return u, true
		}
	}
	return UserAccount{}, false
}

// userByName finds an account by name, ignoring case and outer spaces.
func (c *Config) userByName(name string) (UserAccount, bool) {
	name = strings.TrimSpace(name)
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, u := range c.Users {
		if strings.EqualFold(u.Name, name) {
			return u, true
		}
	}
	return UserAccount{}, false
}

func (c *Config) updateUser(id string, f func(*UserAccount)) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	for i := range c.Users {
		if c.Users[i].ID == id {
			f(&c.Users[i])
			return true
		}
	}
	return false
}

// dropMinerFromUsers is called when the owner removes a miner.
func (c *Config) dropMinerFromUsers(minerID string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for i := range c.Users {
		var keep []string
		for _, id := range c.Users[i].Miners {
			if id != minerID {
				keep = append(keep, id)
			}
		}
		c.Users[i].Miners = keep
	}
}

// currentUser is the signed-in user account, if the caller is one.
func (s *Server) currentUser(r *http.Request) (UserAccount, bool) {
	if s.role(r) != RoleUser {
		return UserAccount{}, false
	}
	se := s.sessionOf(r)
	if se == nil {
		return UserAccount{}, false
	}
	return s.Cfg.userByID(se.User)
}

// canControlBy: canControl, and the caller is the owner or a user the miner is assigned to.
func (s *Server) canControlBy(r *http.Request, id string) bool {
	if !s.canControl(id) {
		return false
	}
	switch s.role(r) {
	case RoleAdmin:
		return true
	case RoleUser:
		u, ok := s.currentUser(r)
		return ok && !u.Disabled && u.owns(id)
	}
	return false
}

// minerAllowed writes the right 403 when the caller may not control miner id.
func (s *Server) minerAllowed(w http.ResponseWriter, r *http.Request, id string) bool {
	if s.role(r) == RoleUser && !s.canControlBy(r, id) {
		if _, ok := s.Cfg.minerByID(id); ok {
			writeJSON(w, 403, map[string]string{"error": ErrNotYourMiner})
			return false
		}
	}
	if !s.canControlBy(r, id) {
		writeJSON(w, 403, map[string]string{"error": ErrNoControl.Error()})
		return false
	}
	return true
}

// revokeUser signs out every session of one user account, right away.
func (s *Server) revokeUser(id string) int {
	return s.revokeAll(func(se *session) bool { return se.User != id })
}

// auditUser records a user's miner command in the alert history (no phone or
// desktop notification). Never include pool URLs, workers or passwords.
func (s *Server) auditUser(r *http.Request, minerID, what, action string) {
	if s.Alerts == nil {
		return
	}
	u, ok := s.currentUser(r)
	if !ok {
		return
	}
	name := "Miner"
	if m, ok := s.Cfg.minerByID(minerID); ok {
		var snap = s.Poll.Latest(minerID)
		name = displayMinerName(m, snap)
	}
	title := what
	if title != "" {
		r := []rune(title)
		title = strings.ToUpper(string(r[0])) + string(r[1:])
	}
	// The acting user is carried only in By; the UI shows it as a separate chip.
	s.Alerts.Log(Alert{Kind: "user", Level: "info", Miner: minerID, MinerName: name, By: u.Name,
		Title: title, Body: title + " on " + name + ".", Action: action})
}

// ---------------- owner: manage accounts ----------------

type userView struct {
	ID       string   `json:"id"`
	Name     string   `json:"name"`
	Disabled bool     `json:"disabled"`
	Miners   []string `json:"miners"`
	Created  int64    `json:"created,omitempty"`
	Sessions int      `json:"sessions"`
}

func (s *Server) usersPayload() map[string]any {
	s.Cfg.mu.Lock()
	us := append([]UserAccount(nil), s.Cfg.Users...)
	s.Cfg.mu.Unlock()
	counts := map[string]int{}
	s.mu.Lock()
	for _, se := range s.sessions {
		if se.User != "" {
			counts[se.User]++
		}
	}
	s.mu.Unlock()
	out := make([]userView, 0, len(us))
	for _, u := range us {
		ms := u.Miners
		if ms == nil {
			ms = []string{}
		}
		out = append(out, userView{ID: u.ID, Name: u.Name, Disabled: u.Disabled, Miners: ms, Created: u.Created, Sessions: counts[u.ID]})
	}
	sort.Slice(out, func(i, j int) bool { return strings.ToLower(out[i].Name) < strings.ToLower(out[j].Name) })
	return map[string]any{"users": out}
}

func (s *Server) usersGet(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, 200, s.usersPayload())
}

// validMiners keeps only ids of saved miners (no duplicates).
func (s *Server) validMiners(ids []string) []string {
	seen := map[string]bool{}
	var out []string
	for _, id := range ids {
		if _, ok := s.Cfg.minerByID(id); ok && !seen[id] {
			seen[id] = true
			out = append(out, id)
		}
	}
	return out
}

// minUserPwLen is the shortest password a user account may have.
const minUserPwLen = 10

// userPasswordOK checks length and that it differs from the owner's passwords.
func (s *Server) userPasswordOK(w http.ResponseWriter, pw string) bool {
	if len(pw) < minUserPwLen {
		writeJSON(w, 400, map[string]string{"error": "Use at least 10 characters."})
		return false
	}
	if len(pw) > 256 {
		writeJSON(w, 400, map[string]string{"error": "That password is too long."})
		return false
	}
	if s.Cfg.PasswordHash != "" && s.Cfg.CheckPassword(pw) {
		writeJSON(w, 400, map[string]string{"error": "Use a different password from the admin password."})
		return false
	}
	sec := s.Cfg.Security
	if sec.ViewHash != "" && subtle.ConstantTimeCompare([]byte(hashPw(pw, sec.ViewSalt)), []byte(sec.ViewHash)) == 1 {
		writeJSON(w, 400, map[string]string{"error": "Use a different password from the view-only password."})
		return false
	}
	return true
}

func (s *Server) userAdd(w http.ResponseWriter, r *http.Request) {
	var b struct {
		Name, Password string
		Miners         []string
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8192)).Decode(&b); err != nil {
		writeJSON(w, 400, map[string]string{"error": "bad request"})
		return
	}
	if s.Cfg.PasswordHash == "" {
		writeJSON(w, 409, map[string]string{"error": "Set your admin password first."})
		return
	}
	name := strings.TrimSpace(b.Name)
	if !userNameRe.MatchString(name) {
		writeJSON(w, 400, map[string]string{"error": "Use 1–32 letters, numbers, spaces, dots, dashes or underscores for the username."})
		return
	}
	if strings.EqualFold(name, OwnerLabel) {
		writeJSON(w, 400, map[string]string{"error": "\"Owner\" is reserved for you. Pick another username."})
		return
	}
	if _, dup := s.Cfg.userByName(name); dup {
		writeJSON(w, 409, map[string]string{"error": "There's already a user with that name."})
		return
	}
	if !s.userPasswordOK(w, b.Password) {
		return
	}
	u := UserAccount{ID: NewID(), Name: name, Miners: s.validMiners(b.Miners), Created: s.Now().Unix()}
	u.setPassword(b.Password)
	s.Cfg.mu.Lock()
	s.Cfg.Users = append(s.Cfg.Users, u)
	s.Cfg.mu.Unlock()
	if err := s.Cfg.Save(); err != nil {
		writeJSON(w, 500, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, 200, s.usersPayload())
}

// userSet changes one account: {"miners":[...]} / {"disabled":true} / {"password":"..."}.
// Turning it off or a new password signs that user out everywhere at once.
func (s *Server) userSet(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var b struct {
		Miners   *[]string
		Disabled *bool
		Password *string
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8192)).Decode(&b); err != nil {
		writeJSON(w, 400, map[string]string{"error": "bad request"})
		return
	}
	if _, ok := s.Cfg.userByID(id); !ok {
		writeJSON(w, 404, map[string]string{"error": "unknown user"})
		return
	}
	if b.Password != nil && !s.userPasswordOK(w, *b.Password) {
		return
	}
	var miners []string
	if b.Miners != nil {
		miners = s.validMiners(*b.Miners)
	}
	s.Cfg.updateUser(id, func(u *UserAccount) {
		if b.Miners != nil {
			u.Miners = miners
		}
		if b.Disabled != nil {
			u.Disabled = *b.Disabled
		}
		if b.Password != nil {
			u.setPassword(*b.Password)
		}
	})
	if err := s.Cfg.Save(); err != nil {
		if (b.Disabled != nil && *b.Disabled) || b.Password != nil {
			s.revokeUser(id)
		}
		writeJSON(w, 500, map[string]string{"error": err.Error()})
		return
	}
	if (b.Disabled != nil && *b.Disabled) || b.Password != nil {
		s.revokeUser(id)
	}
	writeJSON(w, 200, s.usersPayload())
}

func (s *Server) userDel(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	s.Cfg.mu.Lock()
	var keep []UserAccount
	found := false
	for _, u := range s.Cfg.Users {
		if u.ID == id {
			found = true
			continue
		}
		keep = append(keep, u)
	}
	s.Cfg.Users = keep
	s.Cfg.mu.Unlock()
	if !found {
		writeJSON(w, 404, map[string]string{"error": "unknown user"})
		return
	}
	s.revokeUser(id)
	if err := s.Cfg.Save(); err != nil {
		writeJSON(w, 500, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, 200, s.usersPayload())
}

// ---------------- a user: own account ----------------

// mePassword lets a signed-in user change their own password (current one required).
// Their other sessions are signed out; this one stays.
func (s *Server) mePassword(w http.ResponseWriter, r *http.Request) {
	u, ok := s.currentUser(r)
	if !ok {
		writeJSON(w, 403, map[string]string{"error": "Only user accounts change their password here."})
		return
	}
	var b struct{ Current, New string }
	json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&b)
	ip := clientIP(r)
	if wait := s.blocked(ip, false); wait > 0 {
		tooMany(w, wait)
		return
	}
	if !u.checkPassword(b.Current) {
		s.fail(ip, false)
		if wait := s.blocked(ip, false); wait > 0 {
			tooMany(w, wait)
			return
		}
		writeJSON(w, 403, map[string]string{"error": "Current password is incorrect."})
		return
	}
	if !s.userPasswordOK(w, b.New) {
		return
	}
	s.Cfg.updateUser(u.ID, func(x *UserAccount) { x.setPassword(b.New) })
	if err := s.Cfg.Save(); err != nil {
		writeJSON(w, 500, map[string]string{"error": err.Error()})
		return
	}
	me := s.sessionOf(r)
	s.mu.Lock()
	for k, se := range s.sessions {
		if se.User != u.ID {
			continue
		}
		if me != nil && se.ID == me.ID {
			cred, ok := s.sessionCredential(se)
			if ok {
				se.credential = cred
				continue
			}
		}
		delete(s.sessions, k)
	}
	// The surviving session now belongs to the new password: save it now.
	s.saveRevokedLocked()
	s.mu.Unlock()
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// dummyUserCheck spends the same time as a real password check, so a wrong
// username can't be told apart from a wrong password by timing.
var dummySalt = hex.EncodeToString(make([]byte, 16))

func dummyUserCheck(pw string) { _ = hashPw(pw, dummySalt) }
