package app

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/hashwatch/hashwatch/internal/model"
)

var testProxies = []SV2Proxy{
	{Name: "m167", Host: "192.168.1.182", Port: 34255, Upstream: "stratum.ckpool.org:3336", Service: "sv2-tproxy@m167.service"},
	{Name: "m180", Host: "192.168.1.182", Port: 34256, Upstream: "stratum.ckpool.org:3336", Service: "sv2-tproxy@m180.service"},
}

func TestProxyFor(t *testing.T) {
	for u, want := range map[string]string{
		"stratum+tcp://192.168.1.182:34256":  "m180",
		"192.168.1.182:34255":                "m167",
		"STRATUM+TCP://192.168.1.182:34256/": "m180",
		"stratum+tcp://192.168.1.182:34257":  "",
		"stratum+tcp://192.168.1.183:34256":  "",
		"stratum+ssl://192.168.1.182:34256":  "", // the proxy speaks plain SV1
		"stratum+tcp://solo.ckpool.org:3333": "",
		"":                                   "",
	} {
		p, ok := ProxyFor(testProxies, u)
		if got := p.Name; ok != (want != "") || got != want {
			t.Errorf("%q: got %q/%v want %q", u, got, ok, want)
		}
	}
}

func TestValidateSV2Proxies(t *testing.T) {
	if err := ValidateSV2Proxies(testProxies); err != nil {
		t.Fatal(err)
	}
	if err := ValidateSV2Proxies(DefaultSV2Proxies); err != nil {
		t.Fatal("defaults:", err)
	}
	bad := []SV2Proxy{
		{Host: "", Port: 1, Upstream: "a:1"},
		{Host: "h", Port: 0, Upstream: "a:1"},
		{Host: "h", Port: 70000, Upstream: "a:1"},
		{Host: "stratum+tcp://h", Port: 1, Upstream: "a:1"},
		{Host: "h", Port: 1, Upstream: "nope"},
		{Host: "h", Port: 1, Upstream: "a:0"},
		{Host: "h", Port: 1, Upstream: "a:1", Service: "-H evil"},
		{Host: "h", Port: 1, Upstream: "a:1", Service: "x;reboot"},
		{Host: "h", Port: 1, Upstream: "a:1", Worker: "a b"},
		{Host: "h;rm", Port: 1, Upstream: "a:1"},
	}
	for _, b := range bad {
		if ValidateSV2Proxies([]SV2Proxy{b}) == nil {
			t.Errorf("should refuse %+v", b)
		}
	}
	if ValidateSV2Proxies([]SV2Proxy{testProxies[0], testProxies[0]}) == nil {
		t.Error("duplicate endpoint accepted")
	}
}

type sv2Rig struct {
	t         *testing.T
	v         *SV2
	al        *Alerts
	now       time.Time
	mu        sync.Mutex
	listen    map[int]bool
	unit      map[string]string
	upstream  int
	dialOK    bool
	unitCalls []string
	on        bool
}

func newSV2Rig(t *testing.T) *sv2Rig {
	r := &sv2Rig{t: t, now: time.Unix(1795600000, 0), listen: map[int]bool{34255: true, 34256: true},
		unit: map[string]string{"sv2-tproxy@m167.service": "active", "sv2-tproxy@m180.service": "active"}, upstream: 2, on: true}
	dir := t.TempDir()
	r.al = NewAlerts(dir)
	r.al.Now = func() time.Time { return r.now }
	r.v = NewSV2(func() []SV2Proxy { return testProxies }, r.al)
	r.v.Now = func() time.Time { return r.now }
	r.v.Enabled = func() bool { return r.on }
	r.v.IsLocal = func(h string) bool { return h == "192.168.1.182" }
	r.v.Listening = func(p int) (bool, error) { r.mu.Lock(); defer r.mu.Unlock(); return r.listen[p], nil }
	r.v.UnitActive = func(u string) (string, error) {
		r.mu.Lock()
		defer r.mu.Unlock()
		r.unitCalls = append(r.unitCalls, u)
		st := r.unit[u]
		if st != "active" {
			return st, errors.New("exit status 3")
		}
		return st, nil
	}
	r.v.Upstream = func(int) (int, error) { return r.upstream, nil }
	r.v.Dial = func(string, time.Duration) error {
		if r.dialOK {
			return nil
		}
		return errors.New("refused")
	}
	return r
}

// snap: pools with the given URLs; active = index of the active pool (-1 = none).
func sv2Snap(active int, urls ...string) *model.Snapshot {
	s := &model.Snapshot{OK: true}
	for i, u := range urls {
		s.Pools = append(s.Pools, model.Pool{ID: i, URL: u, User: testAddr, Status: "Alive", StratumActive: i == active})
	}
	return s
}

const (
	px180 = "stratum+tcp://192.168.1.182:34256"
	ckV1  = "stratum+tcp://solo.ckpool.org:3333"
)

func (r *sv2Rig) run(d time.Duration, s *model.Snapshot) {
	for end := r.now.Add(d); r.now.Before(end); r.now = r.now.Add(10 * time.Second) {
		r.v.Observe("m180", "Nano .180", s)
		r.v.CheckOnce()
	}
}

func (r *sv2Rig) alerts() []Alert { a, _ := r.al.Since(0, 0); return a }

func (r *sv2Rig) count(sub string) int {
	n := 0
	for _, a := range r.alerts() {
		if strings.Contains(a.Title, sub) {
			n++
		}
	}
	return n
}

func (r *sv2Rig) noLeak() {
	r.t.Helper()
	v, _ := json.Marshal(r.v.View("m180"))
	a, _ := json.Marshal(r.alerts())
	for _, s := range []string{string(v), string(a)} {
		if strings.Contains(s, testAddr) || strings.Contains(s, "bc1q") {
			r.t.Fatalf("payout address leaked: %s", s)
		}
	}
}

func TestSV2ViewOnProxy(t *testing.T) {
	r := newSV2Rig(t)
	r.run(time.Minute, sv2Snap(0, px180, px180, ckV1))
	v := r.v.View("m180")
	if v["mode"] != "proxy" || v["uses_proxy"] != true || v["pool_host"] != "192.168.1.182:34256" {
		t.Fatalf("view: %v", v)
	}
	px := v["proxy"].(map[string]any)
	if px["upstream"] != "stratum.ckpool.org:3336" || px["name"] != "m180" {
		t.Fatalf("proxy: %v", px)
	}
	h := px["health"].(map[string]any)
	if h["listening"] != true || h["service"] != "active" || h["upstream_conns"] != 2 || h["down"] != false {
		t.Fatalf("health: %v", h)
	}
	if slots := v["proxy_slots"].([]bool); !slots[0] || !slots[1] || slots[2] {
		t.Fatalf("slots: %v", slots)
	}
	if len(r.alerts()) != 0 {
		t.Fatalf("no alerts expected: %v", r.alerts())
	}
	r.noLeak()
}

func TestSV2FallbackAlert(t *testing.T) {
	r := newSV2Rig(t)
	r.run(time.Minute, sv2Snap(0, px180, px180, ckV1))
	// Fails over to the plain backup: nothing for the first 2 minutes.
	r.run(110*time.Second, sv2Snap(2, px180, px180, ckV1))
	if n := r.count("fell back"); n != 0 {
		t.Fatalf("alerted too early (%d)", n)
	}
	if v := r.v.View("m180"); v["mode"] != "plain" || v["off_since_unix"] == nil {
		t.Fatalf("view during fallback: %v", v)
	}
	r.run(30*time.Second, sv2Snap(2, px180, px180, ckV1))
	if n := r.count("fell back"); n != 1 {
		t.Fatalf("want 1 fallback alert, got %d", n)
	}
	r.run(5*time.Minute, sv2Snap(2, px180, px180, ckV1))
	if n := r.count("fell back"); n != 1 {
		t.Fatalf("alert repeated (%d)", n)
	}
	for _, a := range r.alerts() {
		if a.Kind != "sv2" || a.Level != "bad" || !strings.Contains(a.Body, "solo.ckpool.org:3333") {
			t.Fatalf("alert: %+v", a)
		}
	}
	r.run(20*time.Second, sv2Snap(0, px180, px180, ckV1))
	if n := r.count("back on the Stratum V2 proxy"); n != 1 {
		t.Fatalf("want recovery alert, got %d", n)
	}
	r.noLeak()
}

func TestSV2ShortBlipNoAlert(t *testing.T) {
	r := newSV2Rig(t)
	r.run(time.Minute, sv2Snap(0, px180, ckV1))
	r.run(90*time.Second, sv2Snap(1, px180, ckV1))
	r.run(time.Minute, sv2Snap(0, px180, ckV1))
	r.run(90*time.Second, sv2Snap(1, px180, ckV1)) // timer restarts after it came back
	if len(r.alerts()) != 0 {
		t.Fatalf("blips alerted: %v", r.alerts())
	}
}

func TestSV2NoPoolIsNotFallback(t *testing.T) {
	r := newSV2Rig(t)
	r.run(10*time.Minute, sv2Snap(-1, px180, px180))
	if r.count("fell back") != 0 {
		t.Fatal("no active pool is the Pool alert's job")
	}
}

func TestSV2PlainMinerNoAlerts(t *testing.T) {
	r := newSV2Rig(t)
	r.run(10*time.Minute, sv2Snap(0, ckV1, "stratum+tcp://eusolo.ckpool.org:3333"))
	v := r.v.View("m180")
	if v["mode"] != "plain" || v["uses_proxy"] != false || v["proxy"] != nil {
		t.Fatalf("view: %v", v)
	}
	if len(r.alerts()) != 0 || len(r.unitCalls) != 0 {
		t.Fatalf("a miner not set up for the proxy must not alert or probe: %v %v", r.alerts(), r.unitCalls)
	}
}

func TestSV2ProxyDownAndBack(t *testing.T) {
	r := newSV2Rig(t)
	r.run(time.Minute, sv2Snap(0, px180, px180))
	r.mu.Lock()
	r.listen[34256] = false
	r.mu.Unlock()
	r.run(25*time.Second, sv2Snap(-1, px180, px180)) // one failed check
	if r.count("unreachable") != 0 {
		t.Fatal("alerted on a single failed check")
	}
	r.run(40*time.Second, sv2Snap(-1, px180, px180))
	if n := r.count("unreachable (192.168.1.182:34256)"); n != 1 {
		t.Fatalf("want 1 unreachable alert, got %d: %v", n, r.alerts())
	}
	if h := r.v.View("m180")["proxy"].(map[string]any)["health"].(map[string]any); h["down"] != true || h["listening"] != false {
		t.Fatalf("health: %v", h)
	}
	r.run(3*time.Minute, sv2Snap(-1, px180, px180))
	if r.count("unreachable") != 1 {
		t.Fatal("repeated")
	}
	r.mu.Lock()
	r.listen[34256] = true
	r.mu.Unlock()
	r.run(40*time.Second, sv2Snap(0, px180, px180))
	if r.count("proxy back") != 1 {
		t.Fatalf("want recovery: %v", r.alerts())
	}
	r.noLeak()
}

func TestSV2ServiceFailed(t *testing.T) {
	r := newSV2Rig(t)
	r.run(time.Minute, sv2Snap(0, px180))
	r.mu.Lock()
	r.unit["sv2-tproxy@m180.service"] = "failed"
	r.mu.Unlock()
	r.run(90*time.Second, sv2Snap(0, px180))
	al := r.alerts()
	if len(al) != 1 || !strings.Contains(al[0].Body, "sv2-tproxy@m180.service is failed") {
		t.Fatalf("alerts: %v", al)
	}
	// The m167 instance isn't used by this miner: never probed.
	for _, u := range r.unitCalls {
		if u != "sv2-tproxy@m180.service" {
			t.Fatalf("probed unused unit %q", u)
		}
	}
}

func TestSV2RemoteProxyDial(t *testing.T) {
	r := newSV2Rig(t)
	r.v.IsLocal = func(string) bool { return false }
	r.dialOK = true
	r.run(time.Minute, sv2Snap(0, px180))
	h := r.v.View("m180")["proxy"].(map[string]any)["health"].(map[string]any)
	if h["listening"] != true || h["local"] != false || h["service"] != nil || h["upstream_conns"] != nil {
		t.Fatalf("remote health: %v", h)
	}
	if len(r.unitCalls) != 0 {
		t.Fatal("systemctl must only be used for a proxy on this machine")
	}
}

func TestSV2AlertToggleOff(t *testing.T) {
	r := newSV2Rig(t)
	r.on = false
	r.run(time.Minute, sv2Snap(0, px180, ckV1))
	r.run(5*time.Minute, sv2Snap(1, px180, ckV1))
	if len(r.alerts()) != 0 {
		t.Fatalf("toggle off still alerted: %v", r.alerts())
	}
}

func TestProcTCPParse(t *testing.T) {
	dir := t.TempDir()
	f4 := filepath.Join(dir, "tcp")
	f6 := filepath.Join(dir, "tcp6")
	os.WriteFile(f4, []byte(`  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000:85CF 00000000:0000 0A 00000000:00000000 00:00000000 00000000   999        0 1 1 0000000000000000 100 0 0 10 0
   1: B601A8C0:D2F0 0F1E2D3C:0D08 01 00000000:00000000 00:00000000 00000000   999        0 2 1 0000000000000000 20 4 30 10 -1
`), 0o600)
	os.WriteFile(f6, []byte(`  sl  local_address                         remote_address                        st
   0: 00000000000000000000000000000000:BC90 00000000000000000000000000000000:0000 0A
   1: 0017002600B0C934000000001000000000:88FC 0F2DC02604000000000000000100000000:0D08 01
`), 0o600)
	old := procTCPFiles
	procTCPFiles = []string{f4, f6}
	defer func() { procTCPFiles = old }()
	for port, want := range map[int]bool{34255: true, 48272: true, 34256: false} {
		if got, err := procListening(port); err != nil || got != want {
			t.Errorf("listening %d: %v %v", port, got, err)
		}
	}
	if n, err := procEstablished(3336); err != nil || n != 2 {
		t.Errorf("established: %d %v", n, err)
	}
	procTCPFiles = []string{filepath.Join(dir, "missing")}
	if _, err := procListening(1); err == nil {
		t.Error("missing files should be an error, not 'not listening'")
	}
}

// Integrity through the proxy: the pool URL is the LAN proxy, the stats come
// from the proxy's upstream (stratum.ckpool.org -> raw.stats.ckpool.org).
func TestIntegrityThroughProxy(t *testing.T) {
	r := newIntegRig(t)
	r.g.Proxies = func() []SV2Proxy { return testProxies }
	r.body = r.ck("5.0T", 20*time.Second)
	mk := func() *model.Snapshot {
		s := r.snap(0, testAddr)
		s.Pools[0].URL = px180
		return s
	}
	r.run(2*time.Minute, mk)
	v := r.g.View("m1")
	if v["state"] == "unsupported" || v["scheme"] != "sv2proxy" {
		t.Fatalf("view: %v", v)
	}
	if v["source"] != "raw.stats.ckpool.org" {
		t.Fatalf("source: %v", v["source"])
	}
	if vp, _ := v["via_proxy"].(map[string]any); vp == nil || vp["upstream"] != "stratum.ckpool.org:3336" {
		t.Fatalf("via_proxy: %v", v["via_proxy"])
	}
	r.mu.Lock()
	hits := append([]string(nil), r.hits...)
	r.mu.Unlock()
	if len(hits) == 0 || !strings.HasPrefix(hits[0], "/raw.stats.ckpool.org/users/") {
		t.Fatalf("fetched %v", hits)
	}
	if v["state"] != "ok" {
		t.Fatalf("state %v: %v", v["state"], v["reason"])
	}
	r.noLeak()
}

func TestIntegrityProxyUnknownUpstream(t *testing.T) {
	r := newIntegRig(t)
	r.g.Proxies = func() []SV2Proxy {
		return []SV2Proxy{{Host: "192.168.1.182", Port: 34256, Upstream: "pool.example.com:3336"}}
	}
	mk := func() *model.Snapshot { s := r.snap(0, testAddr); s.Pools[0].URL = px180; return s }
	r.run(2*time.Minute, mk)
	v := r.g.View("m1")
	if v["state"] != "unsupported" || !strings.Contains(v["reason"].(string), "upstream pool.example.com") {
		t.Fatalf("view: %v", v)
	}
}

func TestConfigSV2Defaults(t *testing.T) {
	c, err := LoadConfig(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if got := c.SV2Proxies(); len(got) != 2 || got[1].Port != 34256 {
		t.Fatalf("defaults: %v", got)
	}
	empty := []SV2Proxy{}
	c.SV2ProxyList = &empty
	if len(c.SV2Proxies()) != 0 {
		t.Fatal("an explicit empty list turns the defaults off")
	}
	if err := c.Save(); err != nil {
		t.Fatal(err)
	}
	c2, _ := LoadConfig(filepath.Dir(c.path))
	if c2.SV2ProxyList == nil || len(c2.SV2Proxies()) != 0 {
		t.Fatal("empty list didn't persist")
	}
}
