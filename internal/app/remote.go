package app

import (
	"encoding/json"
	"net/http"
	"os"
	"strings"
	"sync"

	"github.com/hashwatch/hashwatch/internal/autostart"
	"github.com/hashwatch/hashwatch/internal/qr"
	"github.com/hashwatch/hashwatch/internal/tunnel"
)

var remoteMu sync.Mutex // serialises enable/disable

func (s *Server) ping(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, 200, map[string]any{"app": AppName, "app_id": AppID, "id": s.InstanceID, "pid": os.Getpid(), "version": s.Version})
}

// Share: the Cloudflare tunnel only ever hands out the view-only link
// (tunnel URL + /v/<token>). The tunnel's own address, where an admin would
// sign in, is never shown, and nothing but watching works through it.

// shareURL is the link to send people, or "" while the tunnel isn't up.
func (s *Server) shareURL() string {
	if s.Tunnel == nil {
		return ""
	}
	u := s.Tunnel.Status().URL
	s.Cfg.mu.Lock()
	tok := s.Cfg.Security.ViewLink
	s.Cfg.mu.Unlock()
	if u == "" || tok == "" {
		return ""
	}
	return strings.TrimRight(u, "/") + "/v/" + tok
}

// shareStatus is the tunnel status with the share link in place of the tunnel's address.
func (s *Server) shareStatus() tunnel.Status {
	if s.Tunnel == nil {
		return tunnel.Status{State: "off"}
	}
	st := s.Tunnel.Status()
	st.URL = s.shareURL()
	return st
}

// EnsureShareLink makes sure a view-only link token exists (Share on, or an
// older config that had remote access on).
func (s *Server) EnsureShareLink() {
	s.Cfg.mu.Lock()
	made := s.Cfg.Security.ViewLink == ""
	if made {
		s.Cfg.Security.ViewLink = randToken(18)
	}
	s.Cfg.mu.Unlock()
	if made {
		s.Cfg.Save()
	}
}

func (s *Server) remoteBrief() map[string]any {
	out := map[string]any{"available": s.Tunnel != nil && !s.Locked, "enabled": s.Cfg.Remote.Enabled}
	if s.Tunnel != nil {
		st := s.shareStatus()
		out["state"], out["url"] = st.State, st.URL
	}
	return out
}

func (s *Server) remoteGet(w http.ResponseWriter, r *http.Request) {
	out := map[string]any{"available": s.Tunnel != nil && !s.Locked, "enabled": s.Cfg.Remote.Enabled,
		"local_viewer": IsLocal(r), "password_set": s.Cfg.PasswordHash != "", "hostname": s.Cfg.Remote.Hostname,
		"named": s.Cfg.Remote.Token != ""}
	if s.Locked {
		out["note"] = "Share is turned off in this preview. In your own copy of " + AppName + " you can switch it on here."
	}
	if s.Tunnel != nil {
		out["status"] = s.shareStatus()
	}
	if s.AutoStart.Exe != "" {
		st := autostart.Get(s.AutoStart)
		if autostart.Transient(s.AutoStart.Exe) {
			st.Note = "Move " + AppName + " out of your Downloads or temporary folder first, then turn this on."
		}
		out["autostart"] = st
	}
	writeJSON(w, 200, out)
}

func (s *Server) remoteQR(w http.ResponseWriter, r *http.Request) {
	u := r.URL.Query().Get("u")
	if s.Tunnel == nil || u == "" || u != s.shareURL() { // only ever encodes our own share link
		http.NotFound(w, r)
		return
	}
	c, err := qr.Encode([]byte(u))
	if err != nil {
		http.Error(w, err.Error(), 500)
		return
	}
	w.Header().Set("Content-Type", "image/svg+xml")
	w.Header().Set("Cache-Control", "no-store")
	w.Write([]byte(c.SVG("#0b0c0e", "#ffffff")))
}

func (s *Server) remoteSet(w http.ResponseWriter, r *http.Request) {
	if s.Tunnel == nil || s.Locked {
		writeJSON(w, 403, map[string]string{"error": "Share is turned off in this preview."})
		return
	}
	var b struct {
		Enabled         bool
		Password        string
		Token, Hostname *string
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8192)).Decode(&b); err != nil {
		writeJSON(w, 400, map[string]string{"error": "bad request"})
		return
	}
	remoteMu.Lock()
	defer remoteMu.Unlock()
	if s.Cfg.PasswordHash != "" && !s.authed(r) {
		writeJSON(w, 401, map[string]string{"error": "auth"})
		return
	}
	if b.Token != nil || b.Hostname != nil {
		tok, host := strings.TrimSpace(deref(b.Token)), strings.TrimSpace(deref(b.Hostname))
		host = strings.TrimSuffix(strings.TrimPrefix(strings.TrimPrefix(host, "https://"), "http://"), "/")
		if (tok == "") != (host == "") || strings.ContainsAny(host, " /") || len(tok) > 4096 {
			writeJSON(w, 400, map[string]string{"error": "For a permanent link, enter both the tunnel token and its hostname (or clear both)."})
			return
		}
		s.Cfg.mu.Lock()
		s.Cfg.Remote.Token, s.Cfg.Remote.Hostname = tok, host
		s.Cfg.mu.Unlock()
		s.Tunnel.Token, s.Tunnel.Hostname = tok, host
		if s.Tunnel.Running() {
			s.Tunnel.Stop()
			s.Tunnel.Start()
		}
	}
	if b.Enabled {
		if s.Cfg.PasswordHash == "" {
			if len(b.Password) < 6 {
				writeJSON(w, 412, map[string]string{"error": "Create a password (at least 6 characters) first. It keeps your settings safe; people you share with don't need it."})
				return
			}
			s.Cfg.SetPassword(b.Password)
			s.mu.Lock()
			s.sessions = map[string]*session{}
			s.saveRevokedLocked()
			s.mu.Unlock()
			s.issue(w, r, RoleAdmin)
		}
		s.EnsureShareLink()
		s.Cfg.Remote.Enabled = true
		s.Tunnel.Start()
	} else {
		// Off: the tunnel stops and the link dies with it, right away.
		s.Cfg.mu.Lock()
		s.Cfg.Remote.Enabled = false
		s.Cfg.Security.ViewLink = ""
		s.Cfg.mu.Unlock()
		s.Tunnel.Stop()
		s.revokeShare()
	}
	if err := s.Cfg.Save(); err != nil {
		writeJSON(w, 500, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, 200, map[string]any{"ok": true, "status": s.shareStatus()})
}

func deref(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

// TunnelURL is called by the tunnel when a link comes up; it remembers the
// link and raises a "link changed" alert when it differs from the last one.
func (s *Server) TunnelURL(u string) {
	s.Cfg.mu.Lock()
	old := s.Cfg.Remote.LastURL
	s.Cfg.Remote.LastURL = u
	tok := s.Cfg.Security.ViewLink
	s.Cfg.mu.Unlock()
	s.Cfg.Save()
	if old != "" && old != u && s.Alerts != nil {
		share := ""
		if tok != "" {
			share = strings.TrimRight(u, "/") + "/v/" + tok
		}
		s.Alerts.Fire(Alert{Kind: "link", Level: "info", Title: "New share link", URL: share,
			Body: "Your share link changed. Send the new link to anyone you share with."})
	}
}

func (s *Server) autostartSet(w http.ResponseWriter, r *http.Request) {
	var b struct{ Enabled bool }
	json.NewDecoder(http.MaxBytesReader(w, r.Body, 1024)).Decode(&b)
	if s.AutoStart.Exe == "" {
		writeJSON(w, 400, map[string]string{"error": "Auto-start isn't available here."})
		return
	}
	var st autostart.Status
	var err error
	if b.Enabled {
		if autostart.Transient(s.AutoStart.Exe) {
			writeJSON(w, 409, map[string]string{"error": "Move " + AppName + " out of your Downloads or temporary folder first (for example into Applications or your home folder), run it from there, then turn this on."})
			return
		}
		st, err = autostart.Enable(s.AutoStart)
	} else {
		st, err = autostart.Disable(s.AutoStart)
	}
	if err != nil {
		writeJSON(w, 500, map[string]any{"error": err.Error(), "autostart": st})
		return
	}
	writeJSON(w, 200, map[string]any{"ok": true, "autostart": st})
}

func (s *Server) alertsGet(w http.ResponseWriter, r *http.Request) {
	items, latest := s.Alerts.Since(0, 0)
	for i, j := 0, len(items)-1; i < j; i, j = i+1, j-1 { // newest first
		items[i], items[j] = items[j], items[i]
	}
	var kinds []map[string]any
	for _, k := range AlertKinds {
		kinds = append(kinds, map[string]any{"kind": k.Kind, "label": k.Label, "desc": k.Desc, "on": s.Cfg.AlertOn(k.Kind)})
	}
	at := s.Cfg.DailySummaryAt
	if at == "" {
		at = DefaultDailySummaryAt
	}
	if s.role(r) == RoleUser { // notification settings are the owner's; users only read the history
		writeJSON(w, 200, map[string]any{"items": s.hideShareLinks(r, items), "latest": latest})
		return
	}
	writeJSON(w, 200, map[string]any{"items": items, "latest": latest, "kinds": kinds,
		"desktop": !s.Cfg.NotifyOff && !s.Locked, "desktop_available": !s.Locked,
		"daily_summary_at": at})
}

// hideShareLinks drops the share link stored on "New share link" alerts for a
// user account (users never see the share link). Other roles get items as is.
func (s *Server) hideShareLinks(r *http.Request, items []Alert) []Alert {
	if s.role(r) != RoleUser {
		return items
	}
	out := make([]Alert, len(items))
	copy(out, items)
	for i := range out {
		if out[i].Kind == "link" {
			out[i].URL = ""
		}
	}
	return out
}

func (s *Server) alertsSet(w http.ResponseWriter, r *http.Request) {
	var b struct {
		Kinds   map[string]bool `json:"kinds"`
		Desktop *bool           `json:"desktop"`
		DailyAt *string         `json:"daily_summary_at"`
	}
	json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&b)
	s.Cfg.mu.Lock()
	if s.Cfg.AlertsOff == nil {
		s.Cfg.AlertsOff = map[string]bool{}
	}
	for _, k := range AlertKinds {
		if on, ok := b.Kinds[k.Kind]; ok {
			if on {
				delete(s.Cfg.AlertsOff, k.Kind)
			} else {
				s.Cfg.AlertsOff[k.Kind] = true
			}
		}
	}
	if b.Desktop != nil {
		s.Cfg.NotifyOff = !*b.Desktop
	}
	if b.DailyAt != nil {
		at, err := normalizeDailyAt(*b.DailyAt)
		if err != nil {
			s.Cfg.mu.Unlock()
			writeJSON(w, 400, map[string]string{"error": err.Error()})
			return
		}
		s.Cfg.DailySummaryAt = at
	}
	s.Cfg.mu.Unlock()
	s.Cfg.Save()
	s.alertsGet(w, r)
}

func (s *Server) alertsClear(w http.ResponseWriter, r *http.Request) {
	s.Alerts.Clear()
	writeJSON(w, 200, map[string]bool{"ok": true})
}

func (s *Server) alertsTest(w http.ResponseWriter, r *http.Request) {
	a, _ := s.Alerts.Fire(Alert{Kind: "test", Level: "info", Title: "Test notification", Body: "Alerts from " + AppName + " will look like this."})
	writeJSON(w, 200, map[string]any{"ok": true, "alert": a})
}
