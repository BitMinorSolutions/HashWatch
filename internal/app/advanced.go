package app

import (
	"encoding/json"
	"net/http"
	"strconv"

	"github.com/hashwatch/hashwatch/internal/cgminer"
	"github.com/hashwatch/hashwatch/internal/source"
)

func (s *Server) advancedOK() bool {
	s.Cfg.mu.Lock()
	defer s.Cfg.mu.Unlock()
	return s.Cfg.Advanced
}

// requireAdminPassword re-checks the HashWatch admin password (never the
// view-only password). Advanced writes always need this, even with a live session.
func (s *Server) requireAdminPassword(w http.ResponseWriter, pw string) bool {
	if s.Cfg.PasswordHash == "" {
		writeJSON(w, 403, map[string]string{"error": "Set an admin password in Settings first. Advanced miner controls need it."})
		return false
	}
	if !s.Cfg.CheckPassword(pw) {
		writeJSON(w, 403, map[string]string{"error": "That isn't the admin password."})
		return false
	}
	return true
}

// requireMinerPassword re-checks the admin password on every miner write
// (workmode, ledset, setpool, reboot). The view-only password never matches.
// If no HashWatch password is set, the write is allowed only because mutating()
// has already blocked non-localhost clients.
func (s *Server) requireMinerPassword(w http.ResponseWriter, r *http.Request, pw string) bool {
	if s.role(r) == RoleUser {
		return s.requireUserPassword(w, r, pw)
	}
	if s.Cfg.PasswordHash == "" {
		return true
	}
	if !s.Cfg.CheckPassword(pw) {
		writeJSON(w, 403, map[string]string{"error": "That isn't the admin password."})
		return false
	}
	return true
}

// requireUserPassword re-checks a user account's own password (the per-user
// equivalent of the admin password re-check on every miner write).
func (s *Server) requireUserPassword(w http.ResponseWriter, r *http.Request, pw string) bool {
	u, ok := s.currentUser(r)
	if !ok {
		writeJSON(w, 403, map[string]string{"error": "That isn't your password."})
		return false
	}
	// Wrong re-checks count toward the same per-address lockout as sign-in,
	// so a stolen session can't be used to guess the password.
	ip := clientIP(r)
	if wait := s.blocked(ip, false); wait > 0 {
		tooMany(w, wait)
		return false
	}
	if !u.checkPassword(pw) {
		s.fail(ip, false)
		if wait := s.blocked(ip, false); wait > 0 {
			tooMany(w, wait)
			return false
		}
		writeJSON(w, 403, map[string]string{"error": "That isn't your password."})
		return false
	}
	return true
}

// requireWritePassword is requireAdminPassword for the owner and
// requireUserPassword for a user account.
func (s *Server) requireWritePassword(w http.ResponseWriter, r *http.Request, pw string) bool {
	if s.role(r) == RoleUser {
		if s.Cfg.PasswordHash == "" {
			writeJSON(w, 403, map[string]string{"error": "Set an admin password in Settings first. Advanced miner controls need it."})
			return false
		}
		return s.requireUserPassword(w, r, pw)
	}
	return s.requireAdminPassword(w, pw)
}

func (s *Server) requireAdvanced(w http.ResponseWriter, r *http.Request, id string) bool {
	if !s.advancedOK() {
		writeJSON(w, 403, map[string]string{"error": "Advanced miner controls are off. Turn them on in Settings first."})
		return false
	}
	return s.minerAllowed(w, r, id)
}

// auditOK logs a user account's successful miner command (owner commands aren't logged).
func (s *Server) auditOK(r *http.Request, minerID string, res cgminer.Result, err error, what, action string) {
	if err == nil && res.OK && s.role(r) == RoleUser {
		s.auditUser(r, minerID, what, action)
	}
}

func (s *Server) ctlPool(w http.ResponseWriter, r *http.Request) {
	var b struct {
		Miner      string `json:"miner"`
		URL        string `json:"url"`
		Worker     string `json:"worker"`
		WorkerPass string `json:"worker_pass"`
		WebUser    string `json:"web_user"`
		WebPass    string `json:"web_pass"`
		Password   string `json:"password"`
		Pool       int    `json:"pool"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8<<10)).Decode(&b); err != nil {
		writeJSON(w, 400, map[string]string{"error": "bad request"})
		return
	}
	if !s.requireWritePassword(w, r, b.Password) || !s.requireAdvanced(w, r, b.Miner) {
		return
	}
	if b.Worker == "" && s.role(r) == RoleUser {
		// A user never sees the pool user (it may hold a payout address), so an
		// empty worker means "keep the one already on this pool".
		if snap := s.Poll.Latest(b.Miner); snap != nil && b.Pool >= 0 && b.Pool < len(snap.Pools) {
			b.Worker = snap.Pools[b.Pool].User
		}
	}
	if _, err := cgminer.SetPoolParam(b.WebUser, b.WebPass, b.Pool, b.URL, b.Worker, b.WorkerPass); err != nil {
		writeJSON(w, 400, map[string]string{"error": err.Error()})
		return
	}
	res, snap, err := s.Poll.Control(b.Miner, func(c source.Controller) (cgminer.Result, error) {
		return c.SetPool(b.WebUser, b.WebPass, b.Pool, b.URL, b.Worker, b.WorkerPass)
	}, nil)
	s.auditOK(r, b.Miner, res, err, "Changed pool "+strconv.Itoa(b.Pool+1), "pool")
	s.ctlReply(w, r, res, snap, err)
}

func (s *Server) ctlReboot(w http.ResponseWriter, r *http.Request) {
	var b struct {
		Miner    string `json:"miner"`
		Password string `json:"password"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&b); err != nil {
		writeJSON(w, 400, map[string]string{"error": "bad request"})
		return
	}
	if !s.requireWritePassword(w, r, b.Password) || !s.requireAdvanced(w, r, b.Miner) {
		return
	}
	// Don't wait to read the miner back: a real reboot drops the API.
	res, err := s.Poll.Command(b.Miner, func(c source.Controller) (cgminer.Result, error) {
		return c.Reboot()
	})
	s.auditOK(r, b.Miner, res, err, "Rebooted the miner", "power")
	s.ctlReply(w, r, res, s.Poll.Latest(b.Miner), err)
}
