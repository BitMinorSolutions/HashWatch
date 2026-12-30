package app

import (
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"

	"github.com/hashwatch/hashwatch/internal/model"
)

// Read-only relay labels. The sv2_proxies entries are compatible with the
// Stratum V2 proxy configuration: {host, port, upstream}. Only host, port and
// upstream are read; names, services and worker identities are never exposed.
type relayDef struct {
	Host     string
	Port     int
	Upstream string
	Protocol string
	AnyLocal bool
}

var (
	relayTranslatorDir = "/etc/sv2-tproxy"
	relayLocalAddrs    = net.InterfaceAddrs
)

// The translator files on the Pi are private to the translator user. When the
// installed translator's directory exists but HashWatch cannot read it, these
// known endpoints from the SV2 setup keep the label working without privileges.
// An explicit sv2_proxies list (including an empty one) overrides them.
var defaultRelayDefs = []relayDef{
	{Host: "192.168.1.182", Port: 34255, Upstream: "stratum.ckpool.org:3336", Protocol: "sv2"},
	{Host: "192.168.1.182", Port: 34256, Upstream: "stratum.ckpool.org:3336", Protocol: "sv2"},
}

var (
	relayDNSRe = regexp.MustCompile(`^[a-z0-9_]([a-z0-9_.-]{0,251}[a-z0-9_])?$|^[a-z0-9]$`)
	relayBTCRe = regexp.MustCompile(`^(bc1[a-z0-9]{8,87}|tb1[a-z0-9]{8,87})$`)
)

type relayEndpoint struct {
	scheme string
	host   string
	port   int
}

func normRelayHost(h string) string {
	h = strings.ToLower(strings.TrimSpace(h))
	h = strings.TrimSuffix(h, ".")
	if strings.HasPrefix(h, "[") && strings.HasSuffix(h, "]") {
		h = h[1 : len(h)-1]
	}
	if ip := net.ParseIP(h); ip != nil {
		return ip.String()
	}
	return h
}

func validRelayHost(h string) bool {
	if h == "" || len(h) > 253 {
		return false
	}
	if net.ParseIP(h) != nil {
		return true
	}
	if strings.Contains(h, "..") || !relayDNSRe.MatchString(h) {
		return false
	}
	first := strings.SplitN(h, ".", 2)[0]
	return !relayBTCRe.MatchString(first)
}

func parseRelayPort(s string) int {
	if s == "" {
		return 0
	}
	for _, c := range s {
		if c < '0' || c > '9' {
			return 0
		}
	}
	n, err := strconv.Atoi(s)
	if err != nil || n < 1 || n > 65535 {
		return 0
	}
	return n
}

func parseRelayEndpoint(raw string) (relayEndpoint, bool) {
	var e relayEndpoint
	s := strings.TrimSpace(raw)
	if s == "" {
		return e, false
	}
	if i := strings.Index(s, "://"); i >= 0 {
		e.scheme = strings.ToLower(s[:i])
		s = s[i+3:]
	}
	if i := strings.IndexAny(s, "/?#"); i >= 0 {
		s = s[:i]
	}
	if i := strings.LastIndex(s, "@"); i >= 0 {
		s = s[i+1:]
	}
	var h, p string
	switch {
	case strings.HasPrefix(s, "["):
		end := strings.Index(s, "]")
		if end < 0 {
			return e, false
		}
		h = s[1:end]
		rest := s[end+1:]
		if rest != "" {
			if !strings.HasPrefix(rest, ":") {
				return e, false
			}
			p = rest[1:]
			if parseRelayPort(p) == 0 {
				return e, false
			}
		}
	case net.ParseIP(s) != nil:
		h = s
	case strings.Contains(s, ":"):
		i := strings.LastIndex(s, ":")
		h, p = s[:i], s[i+1:]
		if parseRelayPort(p) == 0 {
			return e, false
		}
	default:
		h = s
	}
	e.host = normRelayHost(h)
	e.port = parseRelayPort(p)
	if !validRelayHost(e.host) {
		return relayEndpoint{}, false
	}
	return e, true
}

func poolRelayEndpoint(p model.Pool) (relayEndpoint, bool) {
	var e relayEndpoint
	var ok bool
	if strings.TrimSpace(p.URL) != "" {
		e, ok = parseRelayEndpoint(p.URL)
		if !ok {
			return relayEndpoint{}, false
		}
		if r, rok := parseRelayEndpoint(p.StratumURL); rok && r.host == e.host {
			if e.port == 0 {
				e.port = r.port
			}
			if e.scheme == "" {
				e.scheme = r.scheme
			}
		}
	} else {
		e, ok = parseRelayEndpoint(p.StratumURL)
	}
	if !ok || e.port == 0 {
		return relayEndpoint{}, false
	}
	// The LAN listener speaks plain Stratum V1.
	if e.scheme != "" && e.scheme != "stratum+tcp" {
		return relayEndpoint{}, false
	}
	return e, true
}

func relayLocalChecker() func(string) bool {
	var addrs []net.Addr
	loaded := false
	return func(host string) bool {
		host = normRelayHost(host)
		if host == "localhost" {
			return true
		}
		ip := net.ParseIP(host)
		if ip == nil {
			return false
		}
		if ip.IsLoopback() {
			return true
		}
		if !loaded {
			addrs, _ = relayLocalAddrs()
			loaded = true
		}
		for _, a := range addrs {
			switch n := a.(type) {
			case *net.IPNet:
				if n.IP.Equal(ip) {
					return true
				}
			case *net.IPAddr:
				if n.IP.Equal(ip) {
					return true
				}
			}
		}
		return false
	}
}

func sanitizedUpstream(s string) string {
	e, ok := parseRelayEndpoint(s)
	if !ok || e.port == 0 {
		return ""
	}
	return net.JoinHostPort(e.host, strconv.Itoa(e.port))
}

func relayProtocol(s string) string {
	switch strings.ToLower(strings.TrimSpace(s)) {
	case "sv2":
		return "sv2"
	case "sv1":
		return "sv1"
	}
	return ""
}

// resolve a local alias only for comparing configured and reported hosts.
func sameRelayHost(a, b string) bool {
	a, b = normRelayHost(a), normRelayHost(b)
	if a == b {
		return true
	}
	loop := func(h string) bool {
		if h == "localhost" {
			return true
		}
		ip := net.ParseIP(h)
		return ip != nil && ip.IsLoopback()
	}
	// localhost is an alias of the loopback addresses.
	return (a == "localhost" || b == "localhost") && loop(a) && loop(b)
}

func relayForPool(list []relayDef, p model.Pool, local func(string) bool) *model.PoolRelay {
	e, ok := poolRelayEndpoint(p)
	if !ok || !local(e.host) {
		return nil
	}
	var found *model.PoolRelay
	for _, d := range list {
		if d.Port != e.port {
			continue
		}
		if !d.AnyLocal && !sameRelayHost(d.Host, e.host) {
			continue
		}
		r := &model.PoolRelay{
			Endpoint: net.JoinHostPort(e.host, strconv.Itoa(e.port)),
			Upstream: sanitizedUpstream(d.Upstream),
			Protocol: relayProtocol(d.Protocol),
		}
		if found != nil && *found != *r {
			return nil // conflicting definitions: don't guess
		}
		found = r
	}
	return found
}

func configuredRelays(raw json.RawMessage) []relayDef {
	var entries []json.RawMessage
	if json.Unmarshal(raw, &entries) != nil {
		return nil
	}
	if len(entries) > 16 {
		return nil
	}
	var out []relayDef
	for _, entry := range entries {
		var c struct {
			Host     string  `json:"host"`
			Port     int     `json:"port"`
			Upstream string  `json:"upstream"`
			Protocol *string `json:"protocol"`
		}
		if json.Unmarshal(entry, &c) != nil || c.Port < 1 || c.Port > 65535 {
			continue
		}
		h := normRelayHost(c.Host)
		d := relayDef{Host: h, Port: c.Port, Upstream: sanitizedUpstream(c.Upstream), Protocol: "sv2"}
		if c.Protocol != nil {
			d.Protocol = relayProtocol(*c.Protocol)
		}
		if h == "" || h == "0.0.0.0" || h == "::" {
			d.AnyLocal = true
		} else if !validRelayHost(h) {
			continue
		}
		out = append(out, d)
	}
	return out
}

const maxRelayFile = 64 << 10

func readRelayFile(path string) ([]byte, error) {
	st, err := os.Stat(path)
	if err != nil {
		return nil, err
	}
	if !st.Mode().IsRegular() {
		return nil, errors.New("not a regular file")
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	b, err := io.ReadAll(io.LimitReader(f, maxRelayFile+1))
	if err != nil {
		return nil, err
	}
	if len(b) > maxRelayFile {
		return nil, errors.New("relay config too large")
	}
	return b, nil
}

// tomlRelayString reads a single-line basic or literal TOML string.
// Host names and IP addresses never need escape sequences.
func tomlRelayString(v string) (string, bool) {
	v = strings.TrimSpace(v)
	if len(v) < 2 || (v[0] != '"' && v[0] != '\'') {
		return "", false
	}
	end := strings.IndexByte(v[1:], v[0])
	if end < 0 {
		return "", false
	}
	out := v[1 : end+1]
	rest := strings.TrimSpace(v[end+2:])
	if strings.ContainsRune(out, '\\') {
		return "", false
	}
	if rest != "" && !strings.HasPrefix(rest, "#") {
		return "", false
	}
	return out, true
}

func tomlRelayInt(v string) int {
	if i := strings.IndexByte(v, '#'); i >= 0 {
		v = v[:i]
	}
	return parseRelayPort(strings.ReplaceAll(strings.TrimSpace(v), "_", ""))
}

// parseTranslatorRelay extracts only listener and primary upstream fields from
// an SRI translator_sv2 TOML file. Other fields, including payout identities,
// are ignored.
func parseTranslatorRelay(b []byte) (relayDef, bool) {
	section := ""
	upstreamIndex := -1
	upAddr := ""
	upPort := 0
	d := relayDef{Protocol: "sv2", Host: "0.0.0.0", AnyLocal: true}
	seen := map[string]bool{}
	for _, line := range strings.Split(string(b), "\n") {
		line = strings.TrimSpace(strings.TrimPrefix(line, "\ufeff"))
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		if strings.HasPrefix(line, "[") {
			h := line
			if i := strings.IndexByte(h, '#'); i >= 0 {
				h = strings.TrimSpace(h[:i])
			}
			h = strings.ReplaceAll(h, " ", "")
			section = h
			if h == "[[upstreams]]" {
				upstreamIndex++
			}
			continue
		}
		k, v, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		k = strings.TrimSpace(k)
		primary := section == "[[upstreams]]" && upstreamIndex == 0
		root := section == ""
		if !(root && (k == "downstream_address" || k == "downstream_port") ||
			primary && (k == "address" || k == "port")) {
			continue
		}
		key := section + "." + k
		if seen[key] {
			return relayDef{}, false
		}
		seen[key] = true
		switch key {
		case ".downstream_port":
			d.Port = tomlRelayInt(v)
		case ".downstream_address":
			s, ok := tomlRelayString(v)
			if !ok {
				return relayDef{}, false
			}
			d.Host = normRelayHost(s)
			d.AnyLocal = d.Host == "0.0.0.0" || d.Host == "::"
			if !d.AnyLocal && !validRelayHost(d.Host) {
				return relayDef{}, false
			}
		case "[[upstreams]].address":
			upAddr, _ = tomlRelayString(v)
		case "[[upstreams]].port":
			upPort = tomlRelayInt(v)
		}
	}
	if d.Port == 0 {
		return relayDef{}, false
	}
	if up := normRelayHost(upAddr); validRelayHost(up) && upPort != 0 {
		d.Upstream = net.JoinHostPort(up, strconv.Itoa(upPort))
	}
	return d, true
}

func translatorRelays(dir string) []relayDef {
	f, err := os.Open(dir)
	if err != nil {
		if os.IsPermission(err) {
			return append([]relayDef(nil), defaultRelayDefs...)
		}
		return nil
	}
	defer f.Close()
	names, err := f.Readdirnames(256)
	if err != nil && err != io.EOF {
		return nil
	}
	var out []relayDef
	blocked := map[string]bool{}
	for _, name := range names {
		if !strings.HasSuffix(name, ".toml") {
			continue
		}
		b, err := readRelayFile(filepath.Join(dir, name))
		if err != nil {
			if os.IsPermission(err) {
				blocked[name] = true
			}
			continue
		}
		if d, ok := parseTranslatorRelay(b); ok {
			out = append(out, d)
		}
	}
	for i, name := range []string{"m167.toml", "m180.toml"} {
		if blocked[name] {
			out = append(out, defaultRelayDefs[i])
		}
	}
	return out
}

func (s *Server) relayDefinitions() []relayDef {
	if s.Cfg == nil {
		return nil
	}
	s.Cfg.mu.Lock()
	raw := append(json.RawMessage(nil), s.Cfg.SV2ProxyList...)
	s.Cfg.mu.Unlock()
	if len(raw) > 0 && strings.TrimSpace(string(raw)) != "null" {
		return configuredRelays(raw)
	}
	return translatorRelays(relayTranslatorDir)
}

func cleanRemoteRelay(p model.Pool) *model.PoolRelay {
	if p.Relay == nil {
		return nil
	}
	e, ok := poolRelayEndpoint(p)
	if !ok {
		return nil
	}
	r, ok := parseRelayEndpoint(p.Relay.Endpoint)
	if !ok || r.host != e.host || r.port != e.port {
		return nil
	}
	return &model.PoolRelay{
		Endpoint: net.JoinHostPort(e.host, strconv.Itoa(e.port)),
		Upstream: sanitizedUpstream(p.Relay.Upstream),
		Protocol: relayProtocol(p.Relay.Protocol),
	}
}

func clearPoolRelays(src *model.Snapshot) *model.Snapshot {
	if src == nil {
		return nil
	}
	has := false
	for _, p := range src.Pools {
		if p.Relay != nil {
			has = true
			break
		}
	}
	if !has {
		return src
	}
	c := *src
	c.Pools = append([]model.Pool(nil), src.Pools...)
	for i := range c.Pools {
		c.Pools[i].Relay = nil
	}
	return &c
}

// relayView returns a response copy; the poller's cached snapshot is unchanged.
func (s *Server) relayView(r *http.Request, id string, data any) any {
	d, ok := data.(*model.Snapshot)
	if !ok || d == nil || len(d.Pools) == 0 {
		return data
	}
	if s.Cfg == nil {
		return clearPoolRelays(d)
	}
	if s.role(r) == RoleUser {
		if u, ok := s.currentUser(r); id == "" || !ok || !u.owns(id) {
			return clearPoolRelays(d)
		}
	} else if s.role(r) == "" {
		return clearPoolRelays(d)
	}
	m, known := s.Cfg.minerByID(id)
	remote := d.Source == "remote" || (known && m.Kind == "remote")

	var list []relayDef
	loaded := false
	local := relayLocalChecker()
	var c *model.Snapshot
	for i, p := range d.Pools {
		var relay *model.PoolRelay
		if remote {
			relay = cleanRemoteRelay(p)
		} else if e, ok := poolRelayEndpoint(p); ok && local(e.host) {
			if !loaded {
				list = s.relayDefinitions()
				loaded = true
			}
			relay = relayForPool(list, p, local)
		}
		if relay == nil && p.Relay == nil {
			continue
		}
		if c == nil {
			cp := *d
			cp.Pools = append([]model.Pool(nil), d.Pools...)
			c = &cp
		}
		c.Pools[i].Relay = relay
	}
	if c == nil {
		return d
	}
	return c
}
