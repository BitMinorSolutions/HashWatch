package app

import (
	"errors"
	"fmt"
	"net"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/hashwatch/hashwatch/internal/cgminer"
	"github.com/hashwatch/hashwatch/internal/model"
	"github.com/hashwatch/hashwatch/internal/sim"
	"github.com/hashwatch/hashwatch/internal/source"
	"github.com/hashwatch/hashwatch/web"
)

// fakeCtl records every command and can be told to fail.
type fakeCtl struct {
	mu     sync.Mutex
	sent   []string
	fail   int // fail this many commands, then succeed
	level  int
	soft   bool
	noSoft bool // firmware without softoff/softon
}

func (f *fakeCtl) res(sent string) (cgminer.Result, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.sent = append(f.sent, sent)
	if f.fail > 0 {
		f.fail--
		return cgminer.Result{Sent: sent, Status: "E", Message: "simulated failure"}, nil
	}
	return cgminer.Result{Sent: sent, OK: true, Status: "S", Message: "ASC 0 set OK"}, nil
}
func (f *fakeCtl) SetWorkMode(l int) (cgminer.Result, error) {
	r, err := f.res(fmt.Sprintf("workmode %d", l))
	if r.OK {
		f.level = l
	}
	return r, err
}
func (f *fakeCtl) SetLED(int, int, int, string) (cgminer.Result, error) { return f.res("ledset") }
func (f *fakeCtl) SetFanSpd(int) (cgminer.Result, error)                { return f.res("fan") }
func (f *fakeCtl) SwitchPool(int) (cgminer.Result, error)               { return f.res("switchpool") }
func (f *fakeCtl) SetPool(string, string, int, string, string, string) (cgminer.Result, error) {
	return f.res("setpool")
}
func (f *fakeCtl) Reboot() (cgminer.Result, error) { return f.res("reboot") }

// unknown is the real reply from Nano 3S firmware 25061101_97e23a6.
func (f *fakeCtl) unknown(sent, opt string) (cgminer.Result, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.sent = append(f.sent, sent)
	return cgminer.Result{Sent: sent, Status: "E", Message: "ASC 0 set failed: Unknown option: " + opt}, nil
}
func (f *fakeCtl) SoftOff(at int64) (cgminer.Result, error) {
	if f.noSoft {
		return f.unknown(fmt.Sprintf("softoff %d", at), "softoff")
	}
	r, err := f.res(fmt.Sprintf("softoff %d", at))
	if r.OK {
		f.soft = true
	}
	return r, err
}
func (f *fakeCtl) SoftOn(at int64) (cgminer.Result, error) {
	if f.noSoft {
		return f.unknown(fmt.Sprintf("softon %d", at), "softon")
	}
	r, err := f.res(fmt.Sprintf("softon %d", at))
	if r.OK {
		f.soft = false
	}
	return r, err
}
func (f *fakeCtl) log() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.sent...)
}

type thermRig struct {
	t    *testing.T
	th   *Thermal
	cfg  *Config
	al   *Alerts
	now  time.Time
	ctl  map[string]*fakeCtl
	dir  string
	kind map[string]string // model per miner
}

func newThermRig(t *testing.T, ids ...string) *thermRig {
	dir := t.TempDir()
	cfg, _ := LoadConfig(dir)
	r := &thermRig{t: t, cfg: cfg, dir: dir, now: time.Unix(1_800_000_000, 0), ctl: map[string]*fakeCtl{}, kind: map[string]string{}}
	for _, id := range ids {
		cfg.Miners = append(cfg.Miners, Miner{ID: id, Name: "Nano " + id, Host: "127.0.0.1", Port: 1, Kind: "cgminer"})
		r.ctl[id] = &fakeCtl{level: 2}
		r.kind[id] = "Nano3s"
	}
	r.al = NewAlerts(dir)
	r.al.Now = func() time.Time { return r.now }
	r.th = r.newThermal()
	return r
}

func (r *thermRig) newThermal() *Thermal {
	th := NewThermal(r.dir, r.cfg, nil, r.al, false)
	th.Sync, th.RetryWait, th.WakeWait = true, 0, 45*time.Second
	th.Now = func() time.Time { return r.now }
	th.Send = func(id string, do func(source.Controller) (cgminer.Result, error)) (cgminer.Result, error) {
		res, err := do(r.ctl[id])
		if err == nil && !res.OK {
			err = errors.New("the miner refused it: " + res.Message)
		}
		return res, err
	}
	return th
}

func (r *thermRig) snap(id string, temp float64) *model.Snapshot {
	l := r.ctl[id].level
	return &model.Snapshot{OK: true, Identity: model.Identity{Model: r.kind[id]}, Temps: model.Temps{Max: f64(temp)},
		Chips: model.Chips{Temps: []float64{temp - 3, temp - 1}}, Control: &model.Control{WorkLevel: &l}}
}

// feed sends one reading per step seconds for the temps given.
func (r *thermRig) feed(id string, step int, temps ...float64) {
	for _, tc := range temps {
		r.th.Observe(id, "Nano "+id, r.snap(id, tc))
		r.now = r.now.Add(time.Duration(step) * time.Second)
	}
}

func (r *thermRig) phase(id string) string { return r.th.View(id, nil)["phase"].(string) }

func (r *thermRig) alerts() []Alert { a, _ := r.al.Since(0, 0); return a }

func TestThermalThrottleThenStandbyThenResume(t *testing.T) {
	r := newThermRig(t, "a")
	r.feed("a", 5, 70, 72, 79, 79.9) // normal
	if len(r.ctl["a"].log()) != 0 {
		t.Fatal("acted on normal temps")
	}
	r.feed("a", 5, 80, 81, 80, 82, 80, 81) // 25 s at/above 80: not yet
	if len(r.ctl["a"].log()) != 0 || r.phase("a") != PhaseNormal {
		t.Fatalf("throttled before 30 s: %v", r.ctl["a"].log())
	}
	r.feed("a", 5, 81) // 30 s
	if got := r.ctl["a"].log(); len(got) != 1 || got[0] != "workmode 0" || r.phase("a") != PhaseThrottled {
		t.Fatalf("want one workmode 0, got %v phase %s", got, r.phase("a"))
	}
	v := r.th.View("a", nil)
	if v["prev_level"] != 2 || v["prev_name"] != "High" || v["temp_c"] != 81.0 {
		t.Fatalf("view %+v", v)
	}
	if !r.th.Hold("a") {
		t.Fatal("throttle should hold the schedule")
	}
	al := r.alerts()
	if len(al) != 1 || al[0].Kind != "thermal" || al[0].Level != "warn" || !strings.Contains(al[0].Title, "Low") {
		t.Fatalf("throttle alert %+v", al)
	}
	// Still hot at Low: 85 °C for 30 s → standby (once).
	r.feed("a", 5, 84, 85, 86, 85, 85, 86, 85, 86)
	got := r.ctl["a"].log()
	if len(got) != 2 || !strings.HasPrefix(got[1], "softoff ") || r.phase("a") != PhaseStopped {
		t.Fatalf("want softoff after 30 s at 85: %v phase %s", got, r.phase("a"))
	}
	at, _ := strconv.ParseInt(strings.TrimPrefix(got[1], "softoff "), 10, 64)
	if at < r.now.Unix() || at > r.now.Unix()+10 {
		t.Fatalf("softoff time %d should be a few seconds after %d", at, r.now.Unix())
	}
	if v := r.th.View("a", nil); v["prev_level"] != 2 {
		t.Fatalf("standby must keep the speed from before the throttle: %+v", v)
	}
	al = r.alerts()
	if last := al[len(al)-1]; last.Level != "bad" || !strings.Contains(last.Title, "Stopped") || !strings.Contains(last.Title, "°C") {
		t.Fatalf("stop alert %+v", last)
	}
	// No auto-resume, no repeated commands, whatever happens next.
	r.feed("a", 5, 95, 92, 60, 50, 45, 44, 44, 44)
	r.now = r.now.Add(2 * time.Hour)
	r.feed("a", 5, 40, 40)
	if n := len(r.ctl["a"].log()); n != 2 || r.phase("a") != PhaseStopped {
		t.Fatalf("must stay stopped until Resume: %v", r.ctl["a"].log())
	}
	// Manual resume: softon now, the old speed after the wake wait.
	if _, err := r.th.Resume("a", "Nano a"); err != nil {
		t.Fatal(err)
	}
	got = r.ctl["a"].log()
	if !strings.HasPrefix(got[2], "softon ") || r.phase("a") != PhaseWaking {
		t.Fatalf("resume: %v %s", got, r.phase("a"))
	}
	r.feed("a", 5, 45, 50) // too early to restore
	if len(r.ctl["a"].log()) != 3 {
		t.Fatal("restored before the wake wait")
	}
	r.now = r.now.Add(60 * time.Second)
	r.feed("a", 5, 60)
	got = r.ctl["a"].log()
	if len(got) != 4 || got[3] != "workmode 2" || r.phase("a") != PhaseNormal || r.th.Hold("a") {
		t.Fatalf("restore: %v %s", got, r.phase("a"))
	}
	// Monitoring is armed again.
	r.feed("a", 5, 88)
	if got := r.ctl["a"].log(); len(got) != 5 || !strings.HasPrefix(got[4], "softoff ") {
		t.Fatalf("re-armed: %v", got)
	}
}

func TestThermalInstantStandbyOnOneReading(t *testing.T) {
	r := newThermRig(t, "a")
	r.feed("a", 5, 70, 88)
	if got := r.ctl["a"].log(); len(got) != 1 || !strings.HasPrefix(got[0], "softoff ") {
		t.Fatalf("88 should stop at once: %v", got)
	}
	v := r.th.View("a", nil)
	if v["why"] != "instant" || v["prev_level"] != 2 {
		t.Fatalf("%+v", v)
	}
	// Resume from a stop with no throttle restores High.
	r.th.Resume("a", "Nano a")
	r.now = r.now.Add(time.Minute)
	r.feed("a", 5, 55)
	if got := r.ctl["a"].log(); got[len(got)-1] != "workmode 2" {
		t.Fatalf("%v", got)
	}
}

func TestThermalGlitchReadingsNeverAct(t *testing.T) {
	r := newThermRig(t, "a")
	for i := 0; i < 50; i++ {
		for _, v := range []float64{-273, 0, 200, 151, 65535} {
			s := r.snap("a", v)
			s.Chips.Temps = []float64{v, v}
			r.th.Observe("a", "Nano a", s)
			r.now = r.now.Add(5 * time.Second)
		}
	}
	// offline snapshots too
	for i := 0; i < 20; i++ {
		r.th.Observe("a", "Nano a", &model.Snapshot{OK: false, Temps: model.Temps{Max: f64(99)}})
		r.now = r.now.Add(5 * time.Second)
	}
	if got := r.ctl["a"].log(); len(got) != 0 {
		t.Fatalf("glitches acted: %v", got)
	}
	// A broken TMax with a hot run around it doesn't reset the run.
	r.feed("a", 10, 82)
	s := r.snap("a", -273)
	s.Chips.Temps = []float64{-273}
	r.th.Observe("a", "Nano a", s)
	r.now = r.now.Add(10 * time.Second)
	r.feed("a", 10, 82, 82)
	if got := r.ctl["a"].log(); len(got) != 1 || got[0] != "workmode 0" {
		t.Fatalf("glitch reset the timer: %v", got)
	}
}

func TestThermalStandbyFailsThenGivesUp(t *testing.T) {
	r := newThermRig(t, "a")
	r.ctl["a"].fail = 100
	r.feed("a", 5, 90)
	if got := r.ctl["a"].log(); len(got) != 3 {
		t.Fatalf("want 3 attempts, got %v", got)
	}
	if r.phase("a") != PhaseStopFailed {
		t.Fatal(r.phase("a"))
	}
	al := r.alerts()
	if len(al) != 1 || !strings.Contains(al[0].Title, "Couldn't stop") || al[0].Level != "bad" {
		t.Fatalf("%+v", al)
	}
	r.feed("a", 5, 90, 91, 92, 90, 90, 90, 90, 90, 90)
	if got := r.ctl["a"].log(); len(got) != 3 {
		t.Fatalf("must not loop: %d commands", len(got))
	}
	acts := r.th.View("a", nil)["actions"].([]Action)
	if len(acts) == 0 || acts[0].OK || acts[0].Err == "" {
		t.Fatalf("failure not logged: %+v", acts)
	}
}

func TestThermalRetrySucceeds(t *testing.T) {
	r := newThermRig(t, "a")
	r.ctl["a"].fail = 2
	r.feed("a", 5, 89)
	if got := r.ctl["a"].log(); len(got) != 3 || r.phase("a") != PhaseStopped {
		t.Fatalf("%v %s", got, r.phase("a"))
	}
}

func TestThermalThrottleFailure(t *testing.T) {
	r := newThermRig(t, "a")
	r.ctl["a"].fail = 3
	r.feed("a", 10, 81, 81, 81, 81)
	got := r.ctl["a"].log()
	if len(got) != 3 || r.phase("a") != PhaseNormal {
		t.Fatalf("%v %s", got, r.phase("a"))
	}
	if al := r.alerts(); len(al) != 1 || !strings.Contains(al[0].Title, "Couldn't lower") {
		t.Fatalf("%+v", al)
	}
	r.feed("a", 10, 82, 82, 82, 82) // not retried
	if len(r.ctl["a"].log()) != 3 {
		t.Fatal("throttle retried in a loop")
	}
	r.feed("a", 10, 85, 85, 85, 85) // standby still works
	if got := r.ctl["a"].log(); len(got) != 4 || r.phase("a") != PhaseStopped {
		t.Fatalf("%v", got)
	}
}

func TestThermalRestoreAfterThrottle(t *testing.T) {
	r := newThermRig(t, "a")
	r.ctl["a"].level = 1
	r.feed("a", 10, 80, 80, 80, 80)
	if r.phase("a") != PhaseThrottled {
		t.Fatal(r.phase("a"))
	}
	if _, err := r.th.Resume("a", "Nano a"); err != nil {
		t.Fatal(err)
	}
	if got := r.ctl["a"].log(); got[len(got)-1] != "workmode 1" || r.phase("a") != PhaseNormal {
		t.Fatalf("%v %s", got, r.phase("a"))
	}
	if _, err := r.th.Resume("a", "Nano a"); !errors.Is(err, ErrNothingToResume) {
		t.Fatalf("resume when normal: %v", err)
	}
	// Already on Low: no command, just the hold and the alert.
	r2 := newThermRig(t, "b")
	r2.ctl["b"].level = 0
	r2.feed("b", 10, 81, 81, 81, 81)
	if len(r2.ctl["b"].log()) != 0 || r2.phase("b") != PhaseThrottled || len(r2.alerts()) != 1 {
		t.Fatalf("already Low: %v %s", r2.ctl["b"].log(), r2.phase("b"))
	}
}

func TestThermalResumeFailure(t *testing.T) {
	r := newThermRig(t, "a")
	r.feed("a", 5, 90)
	r.ctl["a"].fail = 10
	if _, err := r.th.Resume("a", "Nano a"); err == nil {
		t.Fatal("want error")
	}
	if r.phase("a") != PhaseStopped {
		t.Fatal("a failed wake must stay stopped")
	}
	r.ctl["a"].fail = 0
	if _, err := r.th.Resume("a", "Nano a"); err != nil || r.phase("a") != PhaseWaking {
		t.Fatal(err, r.phase("a"))
	}
	// Work mode restore keeps failing: bounded, then gives up with an alert.
	r.ctl["a"].fail = 1000
	for i := 0; i < 20; i++ {
		r.now = r.now.Add(time.Minute)
		r.feed("a", 5, 50)
	}
	n := len(r.ctl["a"].log())
	if r.phase("a") != PhaseNormal || n > 1+3+1+3*4 {
		t.Fatalf("restore loop: %d commands, phase %s", n, r.phase("a"))
	}
	al := r.alerts()
	if !strings.Contains(al[len(al)-1].Title, "Couldn't restore") {
		t.Fatalf("%+v", al[len(al)-1])
	}
}

func TestThermalOffAndUnsupported(t *testing.T) {
	r := newThermRig(t, "a", "old")
	r.kind["old"] = "nano3"
	r.feed("old", 5, 90, 91, 92, 93, 92, 91, 90, 92)
	if len(r.ctl["old"].log()) != 0 {
		t.Fatal("acted on an original Nano 3")
	}
	r.cfg.Thermal.Off = true
	r.feed("a", 5, 95, 95, 95, 95, 95, 95, 95, 95)
	if len(r.ctl["a"].log()) != 0 {
		t.Fatal("acted while off")
	}
	r.cfg.Thermal.Off = false
	r.feed("a", 5, 95)
	if len(r.ctl["a"].log()) != 1 {
		t.Fatal("on again")
	}
}

func TestThermalMultipleMinersIndependent(t *testing.T) {
	r := newThermRig(t, "m167", "m180")
	for i := 0; i < 8; i++ {
		r.th.Observe("m167", "Nano m167", r.snap("m167", 82))
		r.th.Observe("m180", "Nano m180", r.snap("m180", 66))
		r.now = r.now.Add(5 * time.Second)
	}
	if got := r.ctl["m167"].log(); len(got) != 1 || got[0] != "workmode 0" {
		t.Fatalf(".167: %v", got)
	}
	if got := r.ctl["m180"].log(); len(got) != 0 {
		t.Fatalf(".180 must be left alone: %v", got)
	}
	r.th.Observe("m180", "Nano m180", r.snap("m180", 89))
	if r.phase("m180") != PhaseStopped || r.phase("m167") != PhaseThrottled {
		t.Fatal(r.phase("m180"), r.phase("m167"))
	}
	for _, a := range r.alerts() {
		if a.Miner == "" || !strings.Contains(a.Title, a.MinerName) && !strings.Contains(a.Body, a.MinerName) && a.MinerName == "" {
			t.Fatalf("alert without miner: %+v", a)
		}
	}
}

func TestThermalCustomThresholdsAndPersistence(t *testing.T) {
	r := newThermRig(t, "a")
	r.cfg.Thermal = ThermalSettings{ThrottleC: 72, StandbyC: 76, InstantC: 81}
	r.feed("a", 5, 81)
	if r.phase("a") != PhaseStopped {
		t.Fatal("custom instant")
	}
	// Restart HashWatch: still stopped, still no action, Resume still works.
	r.th = r.newThermal()
	if r.phase("a") != PhaseStopped || !r.th.Hold("a") {
		t.Fatal("stop state not kept across restart")
	}
	r.feed("a", 5, 90, 90)
	if len(r.ctl["a"].log()) != 1 {
		t.Fatal("acted again after restart")
	}
	if _, err := r.th.Resume("a", "Nano a"); err != nil {
		t.Fatal(err)
	}
}

func TestThermalAlertsKeptWhenNotificationOff(t *testing.T) {
	r := newThermRig(t, "a")
	r.cfg.AlertsOff = map[string]bool{"thermal": true}
	r.al.Enabled = r.cfg.AlertOn
	var pushed []Alert
	var mu sync.Mutex
	r.al.Push = func(a Alert) { mu.Lock(); pushed = append(pushed, a); mu.Unlock() }
	r.feed("a", 5, 90)
	if len(r.alerts()) != 1 {
		t.Fatal("history entry must always be kept")
	}
	time.Sleep(50 * time.Millisecond)
	mu.Lock()
	defer mu.Unlock()
	if len(pushed) != 0 {
		t.Fatal("pushed although the thermal notification is off")
	}
	if !(NtfySettings{}).kindOn("thermal") {
		t.Fatal("thermal should be an ntfy kind that defaults on")
	}
}

func TestScheduleWaitsWhileThermalHolds(t *testing.T) {
	r := newThermRig(t, "a")
	r.feed("a", 10, 81, 81, 81, 81)
	if !r.th.Hold("a") {
		t.Fatal("hold")
	}
	m, _ := r.cfg.minerByID("a")
	m.Opts.Schedule = ScheduleOpts{On: true, Default: "high"}
	r.cfg.updateMiner("a", func(x *Miner) { *x = m })
	au := &Automations{Cfg: r.cfg, Now: func() time.Time { return r.now }, Sync: true, Hold: r.th.Hold, st: map[string]*autoState{},
		Send: func(id string, do func(source.Controller) (cgminer.Result, error)) (cgminer.Result, error) {
			return do(r.ctl[id])
		}}
	before := len(r.ctl["a"].log())
	au.Observe("a", "Nano a", r.snap("a", 81))
	for _, c := range r.ctl["a"].log()[before:] {
		if strings.HasPrefix(c, "workmode") {
			t.Fatalf("schedule changed the work speed during a heat hold: %v", c)
		}
	}
}

func TestThermalHTTP(t *testing.T) {
	m := sim.New()
	m.Nano3S = true
	ln, err := m.Listen("127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	h, p, _ := net.SplitHostPort(ln.Addr().String())
	port, _ := strconv.Atoi(p)
	dir := t.TempDir()
	cfg, _ := LoadConfig(dir)
	cfg.Miners = []Miner{{ID: "n3s", Name: "Nano 3S", Host: h, Port: port, Kind: "cgminer"}}
	cfg.SetPassword("adminpass1")
	poll := NewPoller(t.TempDir(), time.Hour)
	poll.Start(cfg.Miners[0])
	defer poll.Stop("n3s")
	th := NewThermal(dir, cfg, poll, NewAlerts(dir), false)
	th.RetryWait, th.Sync = 0, true
	s := &Server{Cfg: cfg, Poll: poll, Static: web.FS, InstanceID: NewID(), Thermal: th}
	ts := httptest.NewServer(s.Handler())
	t.Cleanup(ts.Close)
	admin := &tclient{t: t, ts: ts}
	if r, _ := admin.do("POST", "/api/login", `{"password":"adminpass1"}`); r.StatusCode != 200 {
		t.Fatal("login")
	}
	r, out := admin.do("GET", "/api/thermal?miner=n3s", "")
	if r.StatusCode != 200 || out["enabled"] != true || out["throttle_c"] != 80.0 || out["standby_c"] != 85.0 || out["instant_c"] != 88.0 || out["hold_s"] != 30.0 {
		t.Fatalf("defaults: %d %v", r.StatusCode, out)
	}
	// clamped
	r, out = admin.do("POST", "/api/thermal", `{"throttle_c":60,"standby_c":99,"instant_c":70}`)
	if r.StatusCode != 200 || out["throttle_c"] != 70.0 || out["standby_c"] != 88.0 || out["instant_c"] != 88.0 {
		t.Fatalf("clamp: %d %v", r.StatusCode, out)
	}
	r, out = admin.do("POST", "/api/thermal", `{"enabled":false}`)
	if out["enabled"] != false || out["throttle_c"] != 70.0 {
		t.Fatalf("toggle: %v", out)
	}
	reload, _ := LoadConfig(dir)
	if !reload.Thermal.Off || reload.Thermal.ThrottleC != 70 {
		t.Fatalf("not saved: %+v", reload.Thermal)
	}
	admin.do("POST", "/api/thermal", `{"enabled":true,"throttle_c":80,"standby_c":85,"instant_c":88}`)
	// Nothing to resume yet
	if r, _ := admin.do("POST", "/api/thermal/resume", `{"miner":"n3s","password":"adminpass1"}`); r.StatusCode != 409 {
		t.Fatalf("resume normal: %d", r.StatusCode)
	}
	// Stop it through the poller + sim, then resume through the API.
	m.SetTemp(89)
	th.Observe("n3s", "Nano 3S", source.CGMiner{Addr: ln.Addr().String()}.Fetch())
	if th.View("n3s", nil)["phase"] != PhaseStopped {
		t.Fatalf("phase %v (log %v)", th.View("n3s", nil)["phase"], m.Log())
	}
	if r, out := admin.do("POST", "/api/thermal/resume", `{"miner":"n3s","password":"wrong"}`); r.StatusCode != 403 {
		t.Fatalf("wrong password: %d %v", r.StatusCode, out)
	}
	if r, _ := admin.do("POST", "/api/security/view", `{"password":"lookonly1"}`); r.StatusCode != 200 {
		t.Fatal("view pw")
	}
	viewer := &tclient{t: t, ts: ts}
	if r, _ := viewer.do("POST", "/api/login", `{"password":"lookonly1"}`); r.StatusCode != 200 {
		t.Fatal("view login")
	}
	if r, _ := viewer.do("POST", "/api/thermal/resume", `{"miner":"n3s","password":"lookonly1"}`); r.StatusCode != 403 {
		t.Fatalf("view-only resume: %d", r.StatusCode)
	}
	if r, _ := viewer.do("POST", "/api/thermal", `{"enabled":false}`); r.StatusCode != 403 {
		t.Fatalf("view-only settings: %d", r.StatusCode)
	}
	m.SetTemp(60)
	r, out = admin.do("POST", "/api/thermal/resume", `{"miner":"n3s","password":"adminpass1"}`)
	if r.StatusCode != 200 || out["ok"] != true {
		t.Fatalf("resume: %d %v", r.StatusCode, out)
	}
	var sawOn bool
	for _, l := range m.Log() {
		if strings.HasPrefix(l, "ascset|0,softon,1:") {
			sawOn = true
		}
	}
	if !sawOn {
		t.Fatalf("softon not sent: %v", m.Log())
	}
	r, out = admin.do("GET", "/api/live?miner=n3s", "")
	if tv, _ := out["thermal"].(map[string]any); r.StatusCode != 200 || tv == nil || tv["phase"] != PhaseWaking {
		t.Fatalf("live thermal: %v", out["thermal"])
	}
}

// Real Nano 3S firmware 25061101 answers softoff with "Unknown option":
// one attempt only, a clear alert, and Resume sends no softon.
func TestThermalStandbyUnsupportedFirmware(t *testing.T) {
	// Instant standby from normal: the speed was never changed.
	r := newThermRig(t, "a")
	r.ctl["a"].noSoft, r.ctl["a"].level = true, 1
	r.feed("a", 5, 89)
	if got := r.ctl["a"].log(); len(got) != 1 || !strings.HasPrefix(got[0], "softoff ") {
		t.Fatalf("want exactly one softoff, got %v", got)
	}
	v := r.th.View("a", nil)
	if v["phase"] != PhaseStopFailed || v["no_standby"] != true || v["prev_level"] != nil {
		t.Fatalf("%+v", v)
	}
	al := r.alerts()
	if len(al) != 1 || !strings.Contains(al[0].Title, "Couldn't stop") || !strings.Contains(al[0].Body, "doesn't support standby") || !strings.Contains(al[0].Body, "Unknown option: softoff") {
		t.Fatalf("%+v", al)
	}
	r.feed("a", 5, 90, 91, 90, 90, 90, 90, 90, 90)
	if len(r.ctl["a"].log()) != 1 {
		t.Fatalf("must not loop: %v", r.ctl["a"].log())
	}
	if _, err := r.th.Resume("a", "Nano a"); err != nil {
		t.Fatal(err)
	}
	if got := r.ctl["a"].log(); len(got) != 1 {
		t.Fatalf("resume must not send softon or change the speed: %v", got)
	}
	if r.phase("a") != PhaseNormal || r.th.View("a", nil)["no_standby"] != nil {
		t.Fatal(r.th.View("a", nil))
	}

	// Throttled first (High -> Low), then standby refused: Resume restores High, no softon.
	r = newThermRig(t, "b")
	r.ctl["b"].noSoft = true
	r.feed("b", 5, 81, 81, 81, 81, 81, 81, 81) // 30 s -> Low
	if r.phase("b") != PhaseThrottled || r.ctl["b"].level != 0 {
		t.Fatal(r.phase("b"), r.ctl["b"].log())
	}
	r.feed("b", 5, 89)
	v = r.th.View("b", nil)
	if v["phase"] != PhaseStopFailed || v["no_standby"] != true || v["prev_name"] != "High" {
		t.Fatalf("%+v", v)
	}
	if _, err := r.th.Resume("b", "Nano b"); err != nil {
		t.Fatal(err)
	}
	got := r.ctl["b"].log()
	if len(got) != 3 || got[0] != "workmode 0" || !strings.HasPrefix(got[1], "softoff ") || got[2] != "workmode 2" {
		t.Fatalf("%v", got)
	}
	if r.phase("b") != PhaseNormal || r.ctl["b"].level != 2 {
		t.Fatal(r.phase("b"))
	}
}
