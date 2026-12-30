package app

import (
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/hashwatch/hashwatch/internal/model"
)

func relayTestEnv(t *testing.T) {
	t.Helper()
	oldDir, oldAddrs := relayTranslatorDir, relayLocalAddrs
	relayTranslatorDir = filepath.Join(t.TempDir(), "translator")
	relayLocalAddrs = func() ([]net.Addr, error) {
		return []net.Addr{
			&net.IPNet{IP: net.ParseIP("192.168.1.182"), Mask: net.CIDRMask(24, 32)},
			&net.IPAddr{IP: net.ParseIP("fd00::1")},
		}, nil
	}
	t.Cleanup(func() { relayTranslatorDir, relayLocalAddrs = oldDir, oldAddrs })
}

func writeRelayTestFile(t *testing.T, name, content string) {
	t.Helper()
	if err := os.MkdirAll(relayTranslatorDir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(relayTranslatorDir, name), []byte(content), 0600); err != nil {
		t.Fatal(err)
	}
}

func TestRelayDetection(t *testing.T) {
	relayTestEnv(t)
	list := configuredRelays(json.RawMessage(`[
		{"host":"192.168.1.182","port":34255,"upstream":"stratum.ckpool.org:3336"},
		{"host":"localhost","port":34256,"upstream":""},
		{"host":"192.168.1.99","port":34257,"upstream":"stratum.ckpool.org:3336"},
		{"host":"0.0.0.0","port":34258,"upstream":"[fd00::2]:3336","protocol":"sv1"}
	]`))
	local := &model.PoolRelay{Endpoint: "192.168.1.182:34255", Upstream: "stratum.ckpool.org:3336", Protocol: "sv2"}
	tests := []struct {
		name string
		pool model.Pool
		want *model.PoolRelay
	}{
		{"local relay", model.Pool{URL: "stratum+tcp://192.168.1.182:34255"}, local},
		{"port from stratum url", model.Pool{URL: "stratum+tcp://192.168.1.182", StratumURL: "192.168.1.182:34255"}, local},
		{"stratum url only", model.Pool{StratumURL: "192.168.1.182:34255"}, local},
		{"unknown upstream", model.Pool{URL: "localhost:34256"}, &model.PoolRelay{Endpoint: "localhost:34256", Protocol: "sv2"}},
		{"loopback alias", model.Pool{URL: "127.0.0.1:34256"}, &model.PoolRelay{Endpoint: "127.0.0.1:34256", Protocol: "sv2"}},
		{"ipv6 wildcard", model.Pool{URL: "stratum+tcp://[fd00::1]:34258"}, &model.PoolRelay{Endpoint: "[fd00::1]:34258", Upstream: "[fd00::2]:3336", Protocol: "sv1"}},
		{"sanitized", model.Pool{URL: "stratum+tcp://secretuser@192.168.1.182:34255/path?x=secret#frag"}, local},
		{"direct pool", model.Pool{URL: "stratum+tcp://solo.ckpool.org:3333"}, nil},
		{"different port", model.Pool{URL: "stratum+tcp://192.168.1.182:3333"}, nil},
		{"no port", model.Pool{URL: "stratum+tcp://192.168.1.182"}, nil},
		{"different hosts", model.Pool{URL: "192.168.1.182", StratumURL: "127.0.0.1:34255"}, nil},
		{"not this machine", model.Pool{URL: "stratum+tcp://192.168.1.99:34257"}, nil},
		{"tls", model.Pool{URL: "stratum+ssl://192.168.1.182:34255"}, nil},
		{"direct sv2", model.Pool{URL: "stratum2+tcp://192.168.1.182:34255"}, nil},
		{"same port different host", model.Pool{URL: "stratum+tcp://203.0.113.5:34255"}, nil},
		{"redacted", model.Pool{}, nil},
		{"invalid port", model.Pool{URL: "192.168.1.182:99999"}, nil},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := relayForPool(list, tc.pool, relayLocalChecker())
			if !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("got %+v, want %+v", got, tc.want)
			}
		})
	}
}

func TestRelayConfigurationAndFallbacks(t *testing.T) {
	relayTestEnv(t)
	cfgDir := t.TempDir()
	load := func(extra string) *Server {
		t.Helper()
		body := `{"config_version":2,"miners":[],"daily_summary_at":"08:00"` + extra + "}"
		if err := os.WriteFile(filepath.Join(cfgDir, "config.json"), []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
		c, err := LoadConfig(cfgDir)
		if err != nil {
			t.Fatal(err)
		}
		return &Server{Cfg: c}
	}
	if got := load("").relayDefinitions(); len(got) != 0 {
		t.Fatalf("missing files should give no relays: %+v", got)
	}
	writeRelayTestFile(t, "m167.toml", strings.Join([]string{
		`downstream_address = "0.0.0.0" # all interfaces`,
		"downstream_port = 34255",
		"supported_extensions = [",
		"  0x0002,",
		"]",
		"[downstream_difficulty_config]",
		`address = "ignored.example.com"`,
		"[[upstreams]]",
		`address = "Stratum.CKPool.org"`,
		"port = 3336",
		`authority_pubkey = "not-exposed"`,
		`user_identity = "bc1qprivatepayoutaddress0000000000.privateworker"`,
		"[[upstreams]]",
		`address = "backup.example.com"`,
		"port = 4444",
	}, string(rune(10))))
	writeRelayTestFile(t, "unknown.toml", `downstream_address = '127.0.0.1'
downstream_port = 34256`)
	writeRelayTestFile(t, "bad.toml", `downstream_port = "oops"`)
	got := load("").relayDefinitions()
	want := map[int]relayDef{
		34255: {Host: "0.0.0.0", Port: 34255, Upstream: "stratum.ckpool.org:3336", Protocol: "sv2", AnyLocal: true},
		34256: {Host: "127.0.0.1", Port: 34256, Protocol: "sv2"},
	}
	if len(got) != len(want) {
		t.Fatalf("got %+v", got)
	}
	for _, d := range got {
		if w, ok := want[d.Port]; !ok || d != w {
			t.Fatalf("unexpected definition %+v", d)
		}
	}
	encode := func(v any) string {
		b, _ := json.Marshal(v)
		return `,"sv2_proxies":` + string(b)
	}
	explicit := encode([]map[string]any{{"host": "127.0.0.1", "port": 35000, "upstream": "stratum2+tcp://user:pass@Pool.Example.com:3336/secret?q=x"}})
	override := load(explicit).relayDefinitions()
	if len(override) != 1 || override[0].Port != 35000 || override[0].Upstream != "pool.example.com:3336" {
		t.Fatalf("explicit config did not override and sanitize: %+v", override)
	}
	for _, extra := range []string{encode([]any{}), encode("invalid"), encode([]map[string]any{{"port": -1}})} {
		if got := load(extra).relayDefinitions(); len(got) != 0 {
			t.Fatalf("%s: got %+v", extra, got)
		}
	}
	c := load(explicit).Cfg
	if err := c.Save(); err != nil {
		t.Fatal(err)
	}
	again, err := LoadConfig(cfgDir)
	if err != nil || len((&Server{Cfg: again}).relayDefinitions()) != 1 {
		t.Fatalf("relay config lost on save: %v", err)
	}
	writeRelayTestFile(t, "huge.toml", strings.Repeat("x", maxRelayFile+1))
	if got := translatorRelays(relayTranslatorDir); len(got) != 2 {
		t.Fatalf("oversized file was not ignored: %+v", got)
	}
	for _, up := range []string{"bc1qprivatepayoutaddress0000000000:3336", "<script>:3336", "pool.example.com"} {
		if got := sanitizedUpstream(up); got != "" {
			t.Fatalf("unsafe upstream %q returned as %q", up, got)
		}
	}
}

func TestRelayUnreadableTranslatorUsesKnownLocalDefaults(t *testing.T) {
	relayTestEnv(t)
	if os.Geteuid() == 0 {
		t.Skip("root can read files regardless of permissions")
	}
	writeRelayTestFile(t, "m167.toml", `downstream_port = 34255`)
	if err := os.Chmod(relayTranslatorDir, 0000); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(relayTranslatorDir, 0700) })
	got := translatorRelays(relayTranslatorDir)
	if !reflect.DeepEqual(got, defaultRelayDefs) {
		t.Fatalf("got %+v", got)
	}
	relayLocalAddrs = func() ([]net.Addr, error) { return nil, nil }
	if r := relayForPool(got, model.Pool{URL: "192.168.1.182:34255"}, relayLocalChecker()); r != nil {
		t.Fatalf("default relay matched on another machine: %+v", r)
	}
}

func TestRelayLivePrivacy(t *testing.T) {
	relayTestEnv(t)
	r := newUserRig(t)
	r.s.Cfg.mu.Lock()
	r.s.Cfg.SV2ProxyList = json.RawMessage(`[{"name":"private-proxy","host":"127.0.0.1","port":34255,"upstream":"stratum.ckpool.org:3336","stats_worker":"private-worker"}]`)
	r.s.Cfg.mu.Unlock()
	snapshots := map[string]*model.Snapshot{}
	r.s.Poll.mu.Lock()
	for _, id := range []string{"own", "gm"} {
		st := r.s.Poll.m[id]
		cp := *st.Latest
		cp.Pools = []model.Pool{{URL: "stratum+tcp://127.0.0.1:34255", Status: "Alive", StratumActive: true, User: testPayoutAddr + ".worker"}}
		st.Latest = &cp
		snapshots[id] = &cp
	}
	r.s.Poll.mu.Unlock()

	check := func(c *tclient, id string, visible bool) {
		t.Helper()
		res, out := c.do("GET", "/api/live?miner="+id, "")
		if res.StatusCode != 200 {
			t.Fatalf("live %s: %d", id, res.StatusCode)
		}
		p := out["data"].(map[string]any)["pools"].([]any)[0].(map[string]any)
		relay, has := p["relay"]
		if has != visible {
			t.Fatalf("miner %s relay=%v, want visible=%v", id, relay, visible)
		}
		if has {
			m := relay.(map[string]any)
			want := map[string]any{"endpoint": "127.0.0.1:34255", "protocol": "sv2", "upstream": "stratum.ckpool.org:3336"}
			if !reflect.DeepEqual(m, want) {
				t.Fatalf("unexpected relay payload %v", m)
			}
		}
	}
	check(r.admin, "own", true)
	check(r.grumpy, "gm", true)
	check(r.grumpy, "own", false)
	for id, s := range snapshots {
		if s.Pools[0].Relay != nil {
			t.Fatalf("cached snapshot for %s was modified", id)
		}
	}
}

func TestRemoteRelayMetadata(t *testing.T) {
	p := model.Pool{URL: "stratum+tcp://192.168.1.182:34255", Relay: &model.PoolRelay{
		Endpoint: "192.168.1.182:34255",
		Upstream: "stratum2+tcp://user@stratum.ckpool.org:3336/private",
		Protocol: "sv2",
	}}
	got := cleanRemoteRelay(p)
	if got == nil || got.Upstream != "stratum.ckpool.org:3336" {
		t.Fatalf("got %+v", got)
	}
	p.URL = ""
	if got := cleanRemoteRelay(p); got != nil {
		t.Fatalf("redacted pool retained relay: %+v", got)
	}
}
