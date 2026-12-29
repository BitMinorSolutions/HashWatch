package app

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"time"
)

const (
	sessionsFileName   = "sessions.json"
	maxSessionsAccount = 10
	maxSessionsTotal   = 50
	sessionsFlushEvery = 10 * time.Minute
	maxSessionsFile    = 1 << 20
)

type sessionStore struct {
	path      string
	dirty     bool // in-memory changes not yet on disk
	failed    bool // the last write failed
	writes    int  // successful writes, for tests
	lastWrite time.Time
	seq       uint64
}

// storedSession is what goes to disk. Only the SHA-256 of the cookie token is
// saved, never the token itself.
type storedSession struct {
	TokenHash  string    `json:"token_sha256"`
	ID         string    `json:"id"`
	Role       string    `json:"role"`
	Created    time.Time `json:"created"`
	LastSeen   time.Time `json:"last_seen"`
	Exp        time.Time `json:"exp"`
	IP         string    `json:"ip,omitempty"`
	UA         string    `json:"ua,omitempty"`
	Remote     bool      `json:"remote,omitempty"`
	Via        string    `json:"via"`
	User       string    `json:"user,omitempty"`
	Credential string    `json:"credential"`
}

type storedSessions struct {
	Version  int             `json:"version"`
	Sessions []storedSession `json:"sessions"`
}

func sessionHash(token string) string {
	h := sha256.Sum256([]byte(token))
	return hex.EncodeToString(h[:])
}

func credentialHash(parts ...string) string {
	h := sha256.New()
	for _, p := range parts {
		io.WriteString(h, strconv.Itoa(len(p))+":"+p)
	}
	// 128 bits is plenty to tell whether the credentials are still the same.
	return hex.EncodeToString(h.Sum(nil)[:16])
}

func sessionExpired(se *session, now time.Time) bool {
	return !now.Before(se.Exp) || now.Sub(se.Created) >= sessTTL || now.Sub(se.LastSeen) >= sessTTL
}

// sessionCredential returns a fingerprint of the credentials behind a session,
// or false when the session's role or account no longer allows it. A crash
// between saving config.json and saving sessions.json therefore can't bring a
// revoked sign-in back.
func (s *Server) sessionCredential(se *session) (string, bool) {
	c := s.Cfg
	if c == nil || se == nil {
		return "", false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.PasswordHash == "" {
		return "", false
	}
	if se.Remote && (se.Role != RoleView || se.Via != "view-link") {
		return "", false
	}
	owner := credentialHash("owner", c.PasswordHash, c.PasswordSalt)
	switch se.Role {
	case RoleAdmin:
		if se.User != "" || se.Via != "password" {
			return "", false
		}
		return owner, true
	case RoleUser:
		if se.User == "" || se.Via != "user-password" {
			return "", false
		}
		for _, u := range c.Users {
			if u.ID == se.User {
				if u.Disabled {
					return "", false
				}
				return credentialHash("user", owner, u.ID, u.Hash, u.Salt), true
			}
		}
	case RoleView:
		if se.User != "" {
			return "", false
		}
		switch se.Via {
		case "view-password":
			// Replacing the view-only password keeps existing viewers signed in;
			// removing it signs them out.
			if c.Security.ViewHash != "" {
				return credentialHash("view-password", owner), true
			}
		case "view-link":
			if c.Remote.Enabled && c.Security.ViewLink != "" {
				return credentialHash("view-link", owner, c.Security.ViewLink), true
			}
		}
	}
	return "", false
}

func sessionAccount(se *session) string {
	if se.Role == RoleUser {
		return "user:" + se.User
	}
	return se.Role
}

// sortedSessionsLocked returns sessions from oldest sign-in to newest.
func (s *Server) sortedSessionsLocked() []string {
	keys := make([]string, 0, len(s.sessions))
	for k := range s.sessions {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool {
		a, b := s.sessions[keys[i]], s.sessions[keys[j]]
		if !a.Created.Equal(b.Created) {
			return a.Created.Before(b.Created)
		}
		if a.seq != b.seq {
			return a.seq < b.seq
		}
		return keys[i] < keys[j]
	})
	return keys
}

// trimSessionsLocked drops expired sessions and enforces the caps. The newest
// sign-ins are kept. protected, when set, is the session just issued.
func (s *Server) trimSessionsLocked(protected string) {
	now := s.Now()
	for k, se := range s.sessions {
		if se == nil || sessionExpired(se, now) {
			delete(s.sessions, k)
		}
	}
	keys := s.sortedSessionsLocked()
	if protected != "" {
		for i, k := range keys {
			if k == protected {
				keys = append(append(keys[:i:i], keys[i+1:]...), k)
				break
			}
		}
	}
	counts := map[string]int{}
	keep := 0
	for i := len(keys) - 1; i >= 0; i-- {
		k := keys[i]
		acct := sessionAccount(s.sessions[k])
		if counts[acct] >= maxSessionsAccount || keep >= maxSessionsTotal {
			delete(s.sessions, k)
			continue
		}
		counts[acct]++
		keep++
	}
}

func (s *Server) loadSessionsLocked() {
	s.sessions = map[string]*session{}
	if s.Cfg == nil || s.Cfg.path == "" {
		return
	}
	p := filepath.Join(filepath.Dir(s.Cfg.path), sessionsFileName)
	s.sessStore.path = p
	fail := func(err error) {
		s.sessions = map[string]*session{}
		log.Printf("sessions: can't read %s (%v); starting with no saved sign-ins", sessionsFileName, err)
	}
	f, err := os.Open(p)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			log.Printf("sessions: no saved %s yet; starting with no saved sign-ins", sessionsFileName)
		} else {
			fail(err)
		}
		return
	}
	b, err := io.ReadAll(io.LimitReader(f, maxSessionsFile+1))
	info, statErr := f.Stat()
	f.Close()
	if err != nil {
		fail(err)
		return
	}
	if len(b) > maxSessionsFile {
		fail(errors.New("file too large"))
		return
	}
	var data storedSessions
	if err := json.Unmarshal(b, &data); err != nil {
		fail(err)
		return
	}
	if data.Version != 1 || data.Sessions == nil {
		fail(errors.New("unexpected format"))
		return
	}
	now := s.Now()
	for _, d := range data.Sessions {
		raw, err := hex.DecodeString(d.TokenHash)
		if err != nil || len(raw) != sha256.Size || hex.EncodeToString(raw) != d.TokenHash || d.ID == "" || d.Created.IsZero() || d.LastSeen.IsZero() || d.Exp.IsZero() {
			fail(errors.New("invalid session entry"))
			return
		}
		if _, dup := s.sessions[d.TokenHash]; dup {
			fail(errors.New("duplicate session entry"))
			return
		}
		s.sessStore.seq++
		se := &session{ID: d.ID, Role: d.Role, Created: d.Created, LastSeen: d.LastSeen, Exp: d.Exp,
			IP: d.IP, UA: d.UA, Remote: d.Remote, Via: d.Via, User: d.User, credential: d.Credential, seq: s.sessStore.seq}
		if sessionExpired(se, now) {
			continue
		}
		cred, ok := s.sessionCredential(se)
		if !ok || cred != se.credential {
			continue
		}
		// Never extend a session beyond the normal lifetime.
		if limit := se.Created.Add(sessTTL); se.Exp.After(limit) {
			se.Exp = limit
		}
		s.sessions[d.TokenHash] = se
	}
	s.trimSessionsLocked("")
	if statErr == nil && runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
		if err := os.Chmod(p, 0o600); err != nil {
			log.Printf("sessions: can't restrict permissions on %s: %v", sessionsFileName, err)
		}
	}
	// Startup itself doesn't write. The next periodic flush or shutdown saves
	// the cleaned list, and loading again would drop the same entries anyway.
	if len(s.sessions) != len(data.Sessions) {
		s.sessStore.dirty = true
	}
}

// saveSessionsLocked writes the current sessions atomically. Caller holds s.mu.
func (s *Server) saveSessionsLocked() error {
	s.trimSessionsLocked("")
	p := s.sessStore.path
	if p == "" {
		return nil
	}
	data := storedSessions{Version: 1, Sessions: []storedSession{}}
	for _, k := range s.sortedSessionsLocked() {
		se := s.sessions[k]
		data.Sessions = append(data.Sessions, storedSession{TokenHash: k, ID: se.ID, Role: se.Role,
			Created: se.Created.UTC(), LastSeen: se.LastSeen.UTC(), Exp: se.Exp.UTC(),
			IP: se.IP, UA: se.UA, Remote: se.Remote, Via: se.Via, User: se.User, Credential: se.credential})
	}
	err := writeSessionsFile(p, data, &s.sessStore.writes)
	if err != nil {
		s.sessStore.dirty = true
		s.sessStore.failed = true
		log.Printf("sessions: can't save %s: %v", sessionsFileName, err)
		return err
	}
	s.sessStore.dirty = false
	s.sessStore.failed = false
	s.sessStore.lastWrite = time.Now()
	return nil
}

// saveRevokedLocked persists a revocation. If the new file can't be written,
// remove the old one so revoked sign-ins don't return after a restart.
func (s *Server) saveRevokedLocked() {
	if err := s.saveSessionsLocked(); err != nil {
		p := s.sessStore.path
		if rm := os.Remove(p); rm != nil && !errors.Is(rm, os.ErrNotExist) {
			log.Printf("sessions: can't remove %s after failed revocation save: %v", sessionsFileName, rm)
		}
	}
}

func writeSessionsFile(p string, data storedSessions, writes *int) error {
	b, err := json.Marshal(data)
	if err != nil {
		return err
	}
	b = append(b, '\n')
	dir := filepath.Dir(p)
	f, err := os.CreateTemp(dir, ".sessions-*.tmp")
	if err != nil {
		return err
	}
	tmp := f.Name()
	defer os.Remove(tmp)
	if err := f.Chmod(0o600); err != nil {
		f.Close()
		return err
	}
	if _, err := f.Write(b); err != nil {
		f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmp, p); err != nil {
		return err
	}
	*writes++
	if runtime.GOOS != "windows" {
		if d, err := os.Open(dir); err == nil {
			_ = d.Sync()
			_ = d.Close()
		}
	}
	return nil
}

// flushSessions saves deferred activity only if something changed.
func (s *Server) flushSessions(periodic bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.sessStore.path == "" || !s.sessStore.dirty {
		return
	}
	if periodic && !s.sessStore.lastWrite.IsZero() && time.Since(s.sessStore.lastWrite) < sessionsFlushEvery {
		return
	}
	s.saveSessionsLocked()
}

// RunSessionFlusher writes deferred last-seen times at most every 10 minutes.
func (s *Server) RunSessionFlusher(ctx context.Context) {
	s.Handler()
	t := time.NewTicker(time.Minute) // memory-only check; writes are at least 10 minutes apart
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			s.flushSessions(true)
		}
	}
}

// CloseSessions is the final flush on a clean shutdown.
func (s *Server) CloseSessions() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.sessStore.path != "" && s.sessStore.dirty {
		s.saveSessionsLocked()
	}
}
