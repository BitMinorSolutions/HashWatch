package app

// Stratum V2 via a LAN translator proxy (SRI tProxy). Read-only: HashWatch never
// changes a miner's pools here. It recognises a pool URL that points at a
// configured proxy, maps it to the proxy's upstream for the pool-integrity
// check, shows the connection type, and alerts when a miner that is set up for
// the proxy falls back to a non-proxy pool or the proxy stops answering.

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/hashwatch/hashwatch/internal/model"
)

// SV2Proxy is one translator proxy endpoint (one per payout address).
type SV2Proxy struct {
	Name     string `json:"name,omitempty"`         // shown in the UI ("m180")
	Host     string `json:"host"`                   // where miners connect (LAN IP)
	Port     int    `json:"port"`                   // SV1 listen port
	Upstream string `json:"upstream"`               // SV2 pool host:port the proxy connects to
	Service  string `json:"service,omitempty"`      // systemd unit, read with "systemctl is-active" when the proxy runs on this machine
	Worker   string `json:"stats_worker,omitempty"` // worker suffix the proxy sends upstream ("" = compare the whole address)
}

func (p SV2Proxy) Endpoint() string {
	return net.JoinHostPort(strings.ToLower(p.Host), strconv.Itoa(p.Port))
}

// DefaultSV2Proxies is used when config.json has no "sv2_proxies" (nil). They only
// matter when a miner's pool URL points at them.
var DefaultSV2Proxies = []SV2Proxy{
	{Name: "m167", Host: "192.168.1.182", Port: 34255, Upstream: "stratum.ckpool.org:3336", Service: "sv2-tproxy@m167.service"},
	{Name: "m180", Host: "192.168.1.182", Port: 34256, Upstream: "stratum.ckpool.org:3336", Service: "sv2-tproxy@m180.service"},
}

var (
	sv2UnitRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9@._:-]{0,120}$`)
	sv2NameRe = regexp.MustCompile(`^[A-Za-z0-9 ._-]{0,32}$`)
	sv2HostRe = regexp.MustCompile(`^[A-Za-z0-9.:-]{1,253}$`)
	sv2WorkRe = regexp.MustCompile(`^[A-Za-z0-9._-]{0,64}$`)
)

// ValidateSV2Proxies checks a proxy list from the settings API.
func ValidateSV2Proxies(ps []SV2Proxy) error {
	if len(ps) > 16 {
		return errors.New("at most 16 proxies")
	}
	seen := map[string]bool{}
	for i, p := range ps {
		at := fmt.Sprintf("proxy %d: ", i+1)
		if !sv2HostRe.MatchString(p.Host) || strings.Contains(p.Host, "://") {
			return errors.New(at + "host must be an IP address or hostname")
		}
		if p.Port < 1 || p.Port > 65535 {
			return errors.New(at + "port must be 1-65535")
		}
		uh, up, err := net.SplitHostPort(p.Upstream)
		if err != nil || !sv2HostRe.MatchString(uh) {
			return errors.New(at + "upstream must be host:port, e.g. stratum.ckpool.org:3336")
		}
		if n, err := strconv.Atoi(up); err != nil || n < 1 || n > 65535 {
			return errors.New(at + "upstream port must be 1-65535")
		}
		if p.Service != "" && (!sv2UnitRe.MatchString(p.Service) || strings.HasPrefix(p.Service, "-")) {
			return errors.New(at + "service must be a systemd unit name")
		}
		if !sv2NameRe.MatchString(p.Name) || !sv2WorkRe.MatchString(p.Worker) {
			return errors.New(at + "name / worker may only use letters, digits, . _ -")
		}
		if seen[p.Endpoint()] {
			return errors.New(at + p.Endpoint() + " is listed twice")
		}
		seen[p.Endpoint()] = true
	}
	return nil
}

// SV2Proxies returns the configured proxies (defaults when unset).
func (c *Config) SV2Proxies() []SV2Proxy {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.SV2ProxyList == nil {
		return append([]SV2Proxy(nil), DefaultSV2Proxies...)
	}
	return append([]SV2Proxy(nil), (*c.SV2ProxyList)...)
}

// ProxyFor finds the proxy a pool URL points at.
func ProxyFor(list []SV2Proxy, poolURL string) (SV2Proxy, bool) {
	if poolScheme(poolURL) != "plain" { // the proxy speaks plain SV1 on the LAN
		return SV2Proxy{}, false
	}
	hp := poolHostPort(poolURL)
	h, p, err := net.SplitHostPort(hp)
	if err != nil {
		return SV2Proxy{}, false
	}
	n, _ := strconv.Atoi(p)
	for _, x := range list {
		if strings.EqualFold(x.Host, h) && x.Port == n {
			return x, true
		}
	}
	return SV2Proxy{}, false
}

// Timings (vars so tests can shorten them).
var (
	sv2FallbackAfter = 2 * time.Minute  // off the proxy this long = alert
	sv2CheckEvery    = 30 * time.Second // proxy health check
	sv2RemoteEvery   = 2 * time.Minute  // a proxy on another machine: TCP connect, less often
	sv2DownAfter     = 2                // consecutive failed checks before "unreachable"
)

const sv2Kind = "sv2"

type sv2Health struct {
	Listening    *bool  // nil = not checked
	Service      string // "active", "inactive", "failed", ... ; "" = not checked
	UpstreamConn int    // established connections to the upstream port (local proxies only); -1 = unknown
	Err          string
	Checked      time.Time
	Fails        int
	Down         bool
	DownSince    time.Time
	Fired        bool
	Local        bool
	next         time.Time
}

type sv2Miner struct {
	name      string
	uses      bool   // at least one pool points at a proxy
	mode      string // "proxy" | "plain" | "tls" | "sv2" | "other" | "none"
	activeIdx int
	activeHP  string
	proxy     string // endpoint of the active proxy
	offSince  time.Time
	offFired  bool
	proxySlot []bool
	endpoints []string
}

// SV2 watches proxy use and health.
type SV2 struct {
	Proxies func() []SV2Proxy
	Alerts  *Alerts
	Enabled func() bool
	Now     func() time.Time

	// Probes (replaceable in tests).
	IsLocal    func(host string) bool
	Listening  func(port int) (bool, error)             // this machine has a listener on port
	Dial       func(addr string, d time.Duration) error // another machine
	UnitActive func(unit string) (string, error)
	Upstream   func(port int) (int, error) // established TCP connections to remote port

	mu     sync.Mutex
	miners map[string]*sv2Miner
	health map[string]*sv2Health
}

func NewSV2(proxies func() []SV2Proxy, alerts *Alerts) *SV2 {
	return &SV2{Proxies: proxies, Alerts: alerts, Now: time.Now, IsLocal: isLocalAddr, Listening: procListening,
		Dial: tcpDial, UnitActive: systemdActive, Upstream: procEstablished,
		miners: map[string]*sv2Miner{}, health: map[string]*sv2Health{}}
}

func (v *SV2) on() bool { return v.Enabled == nil || v.Enabled() }

// Observe is called after every miner poll.
func (v *SV2) Observe(id, name string, snap *model.Snapshot) {
	if v == nil || snap == nil || !snap.OK {
		return
	}
	list := v.Proxies()
	now := v.Now()
	var fire []Alert
	v.mu.Lock()
	m := v.miners[id]
	if m == nil {
		m = &sv2Miner{activeIdx: -1}
		v.miners[id] = m
	}
	m.name = name
	m.uses, m.proxySlot, m.endpoints = false, make([]bool, len(snap.Pools)), nil
	for i, p := range snap.Pools {
		if x, ok := ProxyFor(list, p.URL); ok {
			m.uses, m.proxySlot[i] = true, true
			m.endpoints = append(m.endpoints, x.Endpoint())
		}
	}
	act := -1
	for i, p := range snap.Pools {
		if p.StratumActive && (p.Status == "" || strings.EqualFold(p.Status, "Alive")) {
			act = i
			break
		}
	}
	m.activeIdx, m.activeHP, m.proxy = act, "", ""
	switch {
	case act < 0:
		m.mode = "none"
	default:
		p := snap.Pools[act]
		m.activeHP = poolHostPort(p.URL)
		if x, ok := ProxyFor(list, p.URL); ok {
			m.mode, m.proxy = "proxy", x.Endpoint()
		} else {
			m.mode = poolScheme(p.URL)
		}
	}
	// Fallback: set up for the proxy, but mining on something else. No active
	// pool at all is the Pool alert's job, so the timer only runs while hashing elsewhere.
	if m.uses && act >= 0 && m.mode != "proxy" {
		if m.offSince.IsZero() {
			m.offSince = now
		}
		if !m.offFired && now.Sub(m.offSince) >= sv2FallbackAfter && v.on() {
			m.offFired = true
			what := "plain Stratum V1, unencrypted"
			if m.mode == "tls" {
				what = "TLS without the proxy"
			} else if m.mode == "sv2" {
				what = "a direct Stratum V2 pool"
			}
			fire = append(fire, Alert{Miner: id, MinerName: name, Kind: sv2Kind, Level: "bad",
				Title: name + " fell back off the Stratum V2 proxy",
				Body: fmt.Sprintf("For %s it has been mining on Pool %d (%s), %s, instead of the SV2 proxy. Its shares aren't protected against a connection hijack until it's back. Check that the proxy is running and reachable.",
					ago(now.Sub(m.offSince)), act+1, m.activeHP, what)})
		}
	} else if m.mode == "proxy" || !m.uses {
		if m.offFired && m.mode == "proxy" {
			fire = append(fire, Alert{Miner: id, MinerName: name, Kind: sv2Kind, Level: "good",
				Title: name + " is back on the Stratum V2 proxy", Body: fmt.Sprintf("Mining through %s again.", m.proxy)})
		}
		m.offSince, m.offFired = time.Time{}, false
	}
	v.mu.Unlock()
	for _, a := range fire {
		v.Alerts.Fire(a)
	}
}

// inUse lists the proxies some miner's pools point at.
func (v *SV2) inUse(list []SV2Proxy) []SV2Proxy {
	v.mu.Lock()
	used := map[string]bool{}
	for _, m := range v.miners {
		for _, e := range m.endpoints {
			used[e] = true
		}
	}
	v.mu.Unlock()
	var out []SV2Proxy
	for _, p := range list {
		if used[p.Endpoint()] {
			out = append(out, p)
		}
	}
	return out
}

// Run checks the health of the proxies in use until ctx ends.
func (v *SV2) Run(ctx context.Context) {
	t := time.NewTicker(5 * time.Second)
	defer t.Stop()
	for {
		v.CheckOnce()
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

// CheckOnce runs every due health check (read-only probes).
func (v *SV2) CheckOnce() {
	list := v.inUse(v.Proxies())
	now := v.Now()
	upCount := map[int]int{} // upstream port -> proxies sharing it (local)
	for _, p := range list {
		if v.IsLocal(p.Host) {
			_, up, _ := net.SplitHostPort(p.Upstream)
			n, _ := strconv.Atoi(up)
			upCount[n]++
		}
	}
	var fire []Alert
	for _, p := range list {
		key := p.Endpoint()
		v.mu.Lock()
		h := v.health[key]
		if h == nil {
			h = &sv2Health{UpstreamConn: -1}
			v.health[key] = h
		}
		due := !now.Before(h.next)
		v.mu.Unlock()
		if !due {
			continue
		}
		local := v.IsLocal(p.Host)
		var listening *bool
		svc, upc, errS := "", -1, ""
		if local {
			if ok, err := v.Listening(p.Port); err == nil {
				listening = &ok
			} else {
				errS = "couldn't read listeners"
			}
			if p.Service != "" && sv2UnitRe.MatchString(p.Service) {
				if st, err := v.UnitActive(p.Service); err == nil || st != "" {
					svc = st
				}
			}
			_, up, _ := net.SplitHostPort(p.Upstream)
			if n, _ := strconv.Atoi(up); n > 0 {
				if c, err := v.Upstream(n); err == nil {
					upc = c
				}
			}
		} else {
			ok := v.Dial(key, 4*time.Second) == nil
			listening = &ok
		}
		bad := (listening != nil && !*listening) || (svc != "" && svc != "active")
		every := sv2CheckEvery
		if !local {
			every = sv2RemoteEvery
		}
		v.mu.Lock()
		h.Listening, h.Service, h.Err, h.Checked, h.Local, h.next = listening, svc, errS, now, local, now.Add(every)
		h.UpstreamConn = upc
		if bad {
			h.Fails++
			if h.Fails >= sv2DownAfter && !h.Down {
				h.Down, h.DownSince = true, now
			}
			if h.Down && !h.Fired && v.on() {
				h.Fired = true
				why := "isn't accepting connections"
				if svc != "" && svc != "active" {
					why = "service " + p.Service + " is " + svc
				}
				fire = append(fire, Alert{Kind: sv2Kind, Level: "bad", Title: "Stratum V2 proxy unreachable (" + key + ")",
					Body: fmt.Sprintf("The proxy%s at %s %s. Miners pointed at it can't mine through it: they fall back to a backup pool (if one is set) or stop. %s",
						nameSuffix(p.Name), key, why, v.minersOn(key))})
			}
		} else {
			if h.Fired {
				fire = append(fire, Alert{Kind: sv2Kind, Level: "good", Title: "Stratum V2 proxy back (" + key + ")",
					Body: fmt.Sprintf("The proxy%s at %s is accepting connections again.", nameSuffix(p.Name), key)})
			}
			h.Fails, h.Down, h.Fired, h.DownSince = 0, false, false, time.Time{}
		}
		v.mu.Unlock()
	}
	for _, a := range fire {
		v.Alerts.Fire(a)
	}
}

func nameSuffix(n string) string {
	if n == "" {
		return ""
	}
	return " " + n
}

// minersOn names the miners set up for a proxy. Locked by caller.
func (v *SV2) minersOn(ep string) string {
	var names []string
	for _, m := range v.miners {
		for _, e := range m.endpoints {
			if e == ep {
				names = append(names, m.name)
				break
			}
		}
	}
	sort.Strings(names)
	if len(names) == 0 {
		return ""
	}
	return "Set up on: " + strings.Join(names, ", ") + "."
}

// View is the dashboard payload for one miner. It never contains a username.
func (v *SV2) View(id string) map[string]any {
	if v == nil {
		return nil
	}
	list := v.Proxies()
	v.mu.Lock()
	defer v.mu.Unlock()
	m := v.miners[id]
	if m == nil {
		return map[string]any{"mode": "waiting", "on": v.on()}
	}
	out := map[string]any{"mode": m.mode, "uses_proxy": m.uses, "proxy_slots": m.proxySlot, "on": v.on(),
		"fallback_after_sec": int(sv2FallbackAfter.Seconds())}
	if m.activeIdx >= 0 {
		out["pool"] = fmt.Sprintf("Pool %d", m.activeIdx+1)
		out["pool_host"] = m.activeHP
	}
	if !m.offSince.IsZero() {
		out["off_since_unix"] = m.offSince.Unix()
	}
	ep := m.proxy
	if ep == "" && len(m.endpoints) > 0 {
		ep = m.endpoints[0]
	}
	for _, p := range list {
		if p.Endpoint() != ep {
			continue
		}
		px := map[string]any{"endpoint": ep, "upstream": p.Upstream, "name": p.Name}
		if h := v.health[ep]; h != nil && !h.Checked.IsZero() {
			hv := map[string]any{"checked_unix": h.Checked.Unix(), "local": h.Local, "down": h.Down}
			if h.Listening != nil {
				hv["listening"] = *h.Listening
			}
			if h.Service != "" {
				hv["service"] = h.Service
				hv["unit"] = p.Service
			}
			if h.UpstreamConn >= 0 {
				hv["upstream_conns"] = h.UpstreamConn
			}
			if !h.DownSince.IsZero() {
				hv["down_since_unix"] = h.DownSince.Unix()
			}
			px["health"] = hv
		}
		out["proxy"] = px
		break
	}
	return out
}

// --- read-only probes -------------------------------------------------------

func isLocalAddr(host string) bool {
	if isLoopbackHost(host) {
		return true
	}
	ip := net.ParseIP(host)
	if ip == nil {
		return false
	}
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		return false
	}
	for _, a := range addrs {
		if n, ok := a.(*net.IPNet); ok && n.IP.Equal(ip) {
			return true
		}
	}
	return false
}

func tcpDial(addr string, d time.Duration) error {
	c, err := net.DialTimeout("tcp", addr, d)
	if err != nil {
		return err
	}
	return c.Close()
}

// procTCP reads /proc/net/tcp and tcp6 (Linux). Other systems: error.
var procTCPFiles = []string{"/proc/net/tcp", "/proc/net/tcp6"}

func procTCP(f func(localPort, remotePort int, state string)) error {
	read := 0
	for _, fn := range procTCPFiles {
		fh, err := os.Open(fn)
		if err != nil {
			continue
		}
		read++
		sc := bufio.NewScanner(fh)
		sc.Scan() // header
		for sc.Scan() {
			fs := strings.Fields(sc.Text())
			if len(fs) < 4 {
				continue
			}
			lp, rp := hexPort(fs[1]), hexPort(fs[2])
			f(lp, rp, fs[3])
		}
		fh.Close()
	}
	if read == 0 {
		return errors.New("no /proc/net/tcp")
	}
	return nil
}

func hexPort(a string) int {
	i := strings.LastIndexByte(a, ':')
	if i < 0 {
		return -1
	}
	n, err := strconv.ParseInt(a[i+1:], 16, 32)
	if err != nil {
		return -1
	}
	return int(n)
}

func procListening(port int) (bool, error) {
	found := false
	err := procTCP(func(lp, _ int, st string) {
		if st == "0A" && lp == port {
			found = true
		}
	})
	return found, err
}

func procEstablished(port int) (int, error) {
	n := 0
	err := procTCP(func(_, rp int, st string) {
		if st == "01" && rp == port {
			n++
		}
	})
	return n, err
}

func systemdActive(unit string) (string, error) {
	if !sv2UnitRe.MatchString(unit) || strings.HasPrefix(unit, "-") {
		return "", errors.New("bad unit")
	}
	if _, err := exec.LookPath("systemctl"); err != nil {
		return "", err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "systemctl", "is-active", "--", unit).Output()
	st := strings.TrimSpace(string(out))
	if i := strings.IndexByte(st, '\n'); i >= 0 {
		st = st[:i]
	}
	if len(st) > 24 {
		st = st[:24]
	}
	return st, err // is-active exits non-zero for inactive/failed but still prints the state
}

// --- settings API -----------------------------------------------------------

func (s *Server) sv2Get(w http.ResponseWriter, r *http.Request) {
	s.Cfg.mu.Lock()
	custom := s.Cfg.SV2ProxyList != nil
	s.Cfg.mu.Unlock()
	writeJSON(w, 200, map[string]any{"proxies": s.Cfg.SV2Proxies(), "default": !custom})
}

func (s *Server) sv2Set(w http.ResponseWriter, r *http.Request) {
	var b struct {
		Proxies *[]SV2Proxy `json:"proxies"`
		Reset   bool        `json:"reset"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10)).Decode(&b); err != nil {
		writeJSON(w, 400, map[string]string{"error": "bad request"})
		return
	}
	if !b.Reset && b.Proxies == nil {
		writeJSON(w, 400, map[string]string{"error": "nothing to change"})
		return
	}
	var list *[]SV2Proxy
	if !b.Reset {
		ps := *b.Proxies
		for i := range ps {
			ps[i].Host, ps[i].Upstream = strings.TrimSpace(ps[i].Host), strings.TrimSpace(ps[i].Upstream)
		}
		if err := ValidateSV2Proxies(ps); err != nil {
			writeJSON(w, 400, map[string]string{"error": err.Error()})
			return
		}
		list = &ps
	}
	s.Cfg.mu.Lock()
	s.Cfg.SV2ProxyList = list
	s.Cfg.mu.Unlock()
	if err := s.Cfg.Save(); err != nil {
		writeJSON(w, 500, map[string]string{"error": "couldn't save settings"})
		return
	}
	s.sv2Get(w, r)
}
