package auto

import (
	"math"
	"testing"
	"time"
)

func TestClampThermal(t *testing.T) {
	cases := []struct {
		in   [3]float64
		want [3]float64
	}{
		{[3]float64{0, 0, 0}, [3]float64{80, 85, 88}},                    // defaults
		{[3]float64{60, 70, 70}, [3]float64{70, 75, 80}},                 // below every range
		{[3]float64{99, 99, 99}, [3]float64{85, 88, 90}},                 // above every range
		{[3]float64{82, 80, 85}, [3]float64{82, 83, 85}},                 // standby must be above throttle
		{[3]float64{75, 88, 80}, [3]float64{75, 88, 88}},                 // instant can't be below standby
		{[3]float64{80.4, 84.6, 89.5}, [3]float64{80, 85, 90}},           // whole degrees
		{[3]float64{math.NaN(), math.Inf(1), 0}, [3]float64{80, 85, 88}}, // junk = default
	}
	for _, c := range cases {
		g := ClampThermal(c.in[0], c.in[1], c.in[2])
		got := [3]float64{g.ThrottleC, g.StandbyC, g.InstantC}
		if got != c.want {
			t.Errorf("ClampThermal(%v) = %v, want %v", c.in, got, c.want)
		}
		if !(g.ThrottleC < g.StandbyC && g.StandbyC <= g.InstantC) {
			t.Errorf("ordering broken for %v: %v", c.in, got)
		}
		if g.ThrottleC < ThrottleMinC || g.ThrottleC > ThrottleMaxC || g.StandbyC < StandbyMinC || g.StandbyC > StandbyMaxC || g.InstantC < InstantMinC || g.InstantC > InstantMaxC {
			t.Errorf("out of range for %v: %v", c.in, got)
		}
		if g.Hold != 30*time.Second {
			t.Errorf("hold %v", g.Hold)
		}
	}
	// exhaustive: every combination stays ordered and in range
	for a := 60.0; a <= 95; a++ {
		for b := 60.0; b <= 95; b++ {
			for c := 60.0; c <= 95; c++ {
				g := ClampThermal(a, b, c)
				if !(g.ThrottleC < g.StandbyC && g.StandbyC <= g.InstantC) || g.StandbyC > StandbyMaxC || g.InstantC > InstantMaxC {
					t.Fatalf("ClampThermal(%v,%v,%v) = %+v", a, b, c, g)
				}
			}
		}
	}
}

func TestValidTempAndHottest(t *testing.T) {
	for _, v := range []float64{-273, -1, 0, 150.1, 200, 65535, math.NaN()} {
		if ValidTemp(v) {
			t.Errorf("%v should be invalid", v)
		}
	}
	for _, v := range []float64{0.5, 22, 71, 88, 150} {
		if !ValidTemp(v) {
			t.Errorf("%v should be valid", v)
		}
	}
	f := func(v float64) *float64 { return &v }
	if v, ok := HottestChip(f(71), []float64{60, 66, 69}); !ok || v != 71 {
		t.Fatal(v, ok)
	}
	if v, ok := HottestChip(f(-273), []float64{60, 74, -273, 300}); !ok || v != 74 {
		t.Fatalf("broken TMax should fall back to valid chips: %v %v", v, ok)
	}
	if v, ok := HottestChip(f(70), []float64{82}); !ok || v != 82 {
		t.Fatalf("hottest chip above TMax: %v", v)
	}
	if _, ok := HottestChip(f(0), []float64{-273, 0, 999}); ok {
		t.Fatal("no valid reading must be !ok")
	}
	if _, ok := HottestChip(nil, nil); ok {
		t.Fatal("nothing must be !ok")
	}
}

type reading struct {
	at   int // seconds
	temp float64
	ok   bool
}

func run(t *testing.T, w *ThermalWatch, cfg ThermalCfg, rs []reading) []ThermalAction {
	t.Helper()
	base := time.Unix(1_800_000_000, 0)
	var out []ThermalAction
	for _, r := range rs {
		a, _ := w.Step(cfg, base.Add(time.Duration(r.at)*time.Second), r.temp, r.ok)
		out = append(out, a)
	}
	return out
}

func v(at int, temp float64) reading { return reading{at, temp, true} }

func TestThermalThrottleAfterHold(t *testing.T) {
	cfg := DefaultThermal()
	var w ThermalWatch
	got := run(t, &w, cfg, []reading{v(0, 80), v(5, 81), v(10, 82), v(15, 80), v(20, 83), v(25, 84), v(30, 80)})
	for i, a := range got[:6] {
		if a != ThermalNone {
			t.Fatalf("reading %d acted early: %v", i, a)
		}
	}
	if got[6] != ThermalThrottle {
		t.Fatalf("want throttle at 30 s, got %v", got[6])
	}
	w.Throttled = true
	if a := run(t, &w, cfg, []reading{v(35, 82), v(40, 82)}); a[0] != ThermalNone || a[1] != ThermalNone {
		t.Fatal("throttled twice")
	}
}

func TestThermalBelowThresholdNeverActs(t *testing.T) {
	var w ThermalWatch
	var rs []reading
	for i := 0; i < 200; i++ {
		rs = append(rs, v(i*5, 79.9))
	}
	for _, a := range run(t, &w, DefaultThermal(), rs) {
		if a != ThermalNone {
			t.Fatal("acted below 80 °C")
		}
	}
}

func TestThermalCoolReadingResetsRun(t *testing.T) {
	var w ThermalWatch
	got := run(t, &w, DefaultThermal(), []reading{v(0, 82), v(15, 82), v(20, 79), v(25, 82), v(50, 82), v(55, 82)})
	for i, a := range got {
		want := ThermalNone
		if i == 5 { // 25 → 55 is the first full 30 s
			want = ThermalThrottle
		}
		if a != want {
			t.Fatalf("reading %d: got %v want %v (%v)", i, a, want, got)
		}
	}
}

func TestThermalGlitchesIgnored(t *testing.T) {
	cfg := DefaultThermal()
	// Broken readings in the middle of a hot run neither reset nor trigger it.
	var w ThermalWatch
	got := run(t, &w, cfg, []reading{v(0, 81), {5, -273, true}, {10, 0, true}, {15, 0, false}, {20, 999, true}, {25, 200, true}, v(30, 81)})
	for i, a := range got[:6] {
		if a != ThermalNone {
			t.Fatalf("glitch %d acted: %v", i, a)
		}
	}
	if got[6] != ThermalThrottle {
		t.Fatalf("glitches must not reset the running timer: %v", got)
	}
	// Absurd values (a glitchy 200 °C, 65535) never cause an instant standby.
	var w2 ThermalWatch
	for _, a := range run(t, &w2, cfg, []reading{{0, 200, true}, {5, 151, true}, {10, 65535, true}, {15, -273, true}, {20, 0, true}}) {
		if a != ThermalNone {
			t.Fatal("invalid reading triggered an action")
		}
	}
	// Only invalid readings, ever: nothing.
	var w3 ThermalWatch
	var rs []reading
	for i := 0; i < 100; i++ {
		rs = append(rs, reading{i * 5, -273, true})
	}
	for _, a := range run(t, &w3, cfg, rs) {
		if a != ThermalNone {
			t.Fatal("dead sensor acted")
		}
	}
}

func TestThermalStandbyHeldAndInstant(t *testing.T) {
	cfg := DefaultThermal()
	var w ThermalWatch
	got := run(t, &w, cfg, []reading{v(0, 85), v(10, 86), v(20, 87), v(30, 85)})
	if got[3] != ThermalStandby {
		t.Fatalf("85 °C for 30 s should be standby (not just throttle): %v", got)
	}
	var w2 ThermalWatch
	if a := run(t, &w2, cfg, []reading{v(0, 87.9)}); a[0] != ThermalNone {
		t.Fatal("87.9 is below instant")
	}
	if a, why := w2.Step(cfg, time.Unix(1_800_000_001, 0), 88, true); a != ThermalStandby || why != "instant" {
		t.Fatalf("88 on one reading should be instant standby: %v %q", a, why)
	}
	// After a throttle, the standby step still escalates.
	var w3 ThermalWatch
	got = run(t, &w3, cfg, []reading{v(0, 81), v(30, 82)})
	if got[1] != ThermalThrottle {
		t.Fatal(got)
	}
	w3.Throttled = true
	got = run(t, &w3, cfg, []reading{v(35, 85), v(50, 85), v(64, 86), v(65, 85)})
	if got[2] != ThermalNone || got[3] != ThermalStandby {
		t.Fatalf("escalation: %v", got)
	}
	// Stopped: nothing more, whatever the reading.
	w3.Stopped = true
	if a := run(t, &w3, cfg, []reading{v(70, 95), v(110, 95)}); a[0] != ThermalNone || a[1] != ThermalNone {
		t.Fatal("acted while stopped")
	}
	w3.Reset()
	if w3.Stopped || w3.Throttled {
		t.Fatal("reset")
	}
}

func TestThermalCustomThresholds(t *testing.T) {
	cfg := ClampThermal(75, 80, 82)
	var w ThermalWatch
	if a := run(t, &w, cfg, []reading{v(0, 82)}); a[0] != ThermalStandby {
		t.Fatal("custom instant")
	}
	var w2 ThermalWatch
	if a := run(t, &w2, cfg, []reading{v(0, 76), v(30, 76)}); a[1] != ThermalThrottle {
		t.Fatal("custom throttle")
	}
}

func TestThermalLongGapRestartsRun(t *testing.T) {
	var w ThermalWatch
	// hot, then no valid reading for 2 minutes (offline): the next hot reading starts a new run
	got := run(t, &w, DefaultThermal(), []reading{v(0, 82), {60, 0, false}, v(120, 82), v(140, 82), v(150, 82)})
	if got[2] != ThermalNone || got[3] != ThermalNone || got[4] != ThermalThrottle {
		t.Fatalf("gap: %v", got)
	}
}

func TestThermalFailedThrottleNotRetriedUntilCool(t *testing.T) {
	cfg := DefaultThermal()
	var w ThermalWatch
	run(t, &w, cfg, []reading{v(0, 82), v(30, 82)})
	w.NoThrottle = true
	if a := run(t, &w, cfg, []reading{v(35, 82), v(65, 82), v(95, 82)}); a[0]+a[1]+a[2] != ThermalNone {
		t.Fatal("retried a failed throttle")
	}
	run(t, &w, cfg, []reading{v(100, 70)}) // cooled well down
	if w.NoThrottle {
		t.Fatal("cooling should re-arm")
	}
}
