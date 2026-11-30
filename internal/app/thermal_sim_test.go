package app

import (
	"net"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/hashwatch/hashwatch/internal/model"
	"github.com/hashwatch/hashwatch/internal/sim"
)

// End to end against the simulator (real poller, real cgminer commands, real
// time): a glitchy sensor does nothing; rising temperatures throttle, then
// stop the miner; it stays stopped; Resume wakes it and restores High.
func TestThermalIntegrationSimulator(t *testing.T) {
	if testing.Short() {
		t.Skip("real-time simulator test")
	}
	m := sim.New()
	m.Nano3S = true
	ln, err := m.Listen("127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	h, ps, _ := net.SplitHostPort(ln.Addr().String())
	port, _ := strconv.Atoi(ps)
	dir := t.TempDir()
	cfg, _ := LoadConfig(dir)
	cfg.Miners = []Miner{{ID: "sim", Name: "Sim 3S", Host: h, Port: port, Kind: "cgminer"}}
	al := NewAlerts(dir)
	p := NewPoller(dir, 400*time.Millisecond)
	th := NewThermal(dir, cfg, p, al, false)
	th.HoldFor, th.WakeWait, th.RetryWait = 2*time.Second, time.Second, 200*time.Millisecond
	p.OnPoll = func(id, name string, s *model.Snapshot, _ []model.Sample) { th.Observe(id, name, s) }
	m.SetTemp(66)
	p.Start(cfg.Miners[0])
	defer p.Stop("sim")

	waitFor := func(what string, d time.Duration, ok func() bool) {
		t.Helper()
		end := time.Now().Add(d)
		for time.Now().Before(end) {
			if ok() {
				return
			}
			time.Sleep(100 * time.Millisecond)
		}
		t.Fatalf("timed out waiting for %s (phase %v, sim log %v)", what, th.View("sim", nil)["phase"], m.Log())
	}
	writes := func() []string {
		var out []string
		for _, l := range m.Log() {
			if strings.HasPrefix(l, "ascset") {
				out = append(out, l)
			}
		}
		return out
	}

	// Broken sensor readings for a while: nothing is sent.
	time.Sleep(1200 * time.Millisecond)
	m.Glitch(8, -273)
	time.Sleep(3 * time.Second)
	m.Glitch(8, 0)
	time.Sleep(3 * time.Second)
	if w := writes(); len(w) != 0 {
		t.Fatalf("glitches sent %v", w)
	}

	// Rising temperature: 78 °C climbing 1 °C/s.
	m.SetTemp(78)
	m.Ramp(1)
	waitFor("throttle to Low", 10*time.Second, func() bool { return m.Level() == 0 })
	waitFor("standby", 20*time.Second, func() bool { return m.InStandby() })
	m.SetTemp(60) // cooled down (the sim reports ~44 °C while in standby)
	w := writes()
	if len(w) != 2 || w[0] != "ascset|0,workmode,set,0" || !regexp.MustCompile(`^ascset\|0,softoff,1:[0-9]{10}$`).MatchString(w[1]) {
		t.Fatalf("commands: %v", w)
	}
	v := th.View("sim", nil)
	if v["phase"] != PhaseStopped || v["prev_name"] != "High" {
		t.Fatalf("view %+v", v)
	}
	// Stays stopped: no auto-resume.
	time.Sleep(3 * time.Second)
	if len(writes()) != 2 || !m.InStandby() {
		t.Fatalf("auto-resumed or resent: %v", writes())
	}
	// Manual resume.
	if _, err := th.Resume("sim", "Sim 3S"); err != nil {
		t.Fatal(err)
	}
	waitFor("wake", 10*time.Second, func() bool { return !m.InStandby() })
	waitFor("High restored", 15*time.Second, func() bool { return m.Level() == 2 && th.View("sim", nil)["phase"] == PhaseNormal })
	w = writes()
	if !regexp.MustCompile(`^ascset\|0,softon,1:[0-9]{10}$`).MatchString(w[2]) || w[len(w)-1] != "ascset|0,workmode,set,2" {
		t.Fatalf("resume commands: %v", w)
	}
	items, _ := al.Since(0, 0)
	var titles []string
	for _, a := range items {
		if a.Kind != "thermal" {
			t.Fatalf("unexpected alert %+v", a)
		}
		titles = append(titles, a.Title)
	}
	if len(items) < 4 {
		t.Fatalf("want throttle, stop, resume and restore alerts, got %v", titles)
	}
}
