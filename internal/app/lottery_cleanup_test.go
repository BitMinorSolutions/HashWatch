package app

import (
	"math"
	"strings"
	"testing"
	"time"

	"github.com/hashwatch/hashwatch/internal/lottery"
	"github.com/hashwatch/hashwatch/internal/model"
	"github.com/hashwatch/hashwatch/internal/netdata"
)

const testDiff = 134.8e12

type clock struct{ t time.Time }

func newStats(t *testing.T, start time.Time) (*Stats, *clock) {
	c := &clock{t: start}
	st := NewStats(t.TempDir())
	st.Now = func() time.Time { return c.t }
	st.Alerts = NewAlerts(t.TempDir())
	st.Net = func() netdata.Snapshot { return netdata.Snapshot{Difficulty: testDiff} }
	return st, c
}

// reading builds a miner snapshot. mh is Total MH, acc accepted shares.
func reading(best, mh, acc float64, up int64) *model.Snapshot {
	return &model.Snapshot{OK: true, Hashrate: model.Hashrate{THs5m: f64(5)},
		Shares: model.Shares{BestShare: f64(best), TotalMH: f64(mh), Accepted: f64(acc)},
		Uptime: model.Uptime{Seconds: up}}
}

func today(st *Stats) DayRec { return st.View("m", netdata.Snapshot{Difficulty: testDiff}).Today }

func closeTo(a, b, tol float64) bool { return math.Abs(a-b) <= tol }

// Fix 1: daily best is a real daily best.
func TestDailyBestIsTodays(t *testing.T) {
	// Miner booted yesterday; session best 1.25G was set yesterday.
	st, c := newStats(t, time.Date(2026, 12, 28, 23, 59, 50, 0, time.Local))
	st.Observe("m", "Nano", reading(1.25e9, 1e9, 100, 90000))
	c.t = c.t.Add(5 * time.Second)
	st.Observe("m", "Nano", reading(1.25e9, 1e9, 101, 90005))
	// After midnight nothing new: today's best must be empty, not 1.25G.
	c.t = time.Date(2026, 12, 29, 0, 0, 10, 0, time.Local)
	st.Observe("m", "Nano", reading(1.25e9, 1e9, 102, 90020))
	if got := today(st).BestShare; got != 0 {
		t.Fatalf("today best %v, want 0 (session best is from yesterday)", got)
	}
	// A new session best today counts.
	c.t = c.t.Add(5 * time.Second)
	st.Observe("m", "Nano", reading(1.89e8, 1e9, 103, 90025)) // lower than session best: not visible
	c.t = c.t.Add(5 * time.Second)
	st.Observe("m", "Nano", reading(1.3e9, 1e9, 104, 90030))
	if got := today(st).BestShare; got != 1.3e9 {
		t.Fatalf("today best %v, want 1.3G", got)
	}
}

func TestDailyBestAfterRestartToday(t *testing.T) {
	st, c := newStats(t, time.Date(2026, 12, 29, 10, 0, 0, 0, time.Local))
	st.Observe("m", "Nano", reading(1.25e9, 5e9, 100, 200000)) // booted days ago
	c.t = c.t.Add(5 * time.Second)
	st.Observe("m", "Nano", reading(1.25e9, 5e9, 101, 200005))
	if got := today(st).BestShare; got != 0 {
		t.Fatalf("first sight of an old session: today best %v, want 0", got)
	}
	// Reboot at ~10:00:10; by the next poll the new session already has 300M.
	c.t = c.t.Add(60 * time.Second)
	st.Observe("m", "Nano", reading(3e8, 2e5, 12, 50))
	if got := today(st).BestShare; got != 3e8 {
		t.Fatalf("after restart today best %v, want 300M", got)
	}
	// New session best rises to 400M, below the old session's 1.25G: still today's best.
	c.t = c.t.Add(5 * time.Second)
	st.Observe("m", "Nano", reading(4e8, 3e5, 14, 55))
	if got := today(st).BestShare; got != 4e8 {
		t.Fatalf("today best %v, want 400M", got)
	}
}

func TestDailyBestWhenMinerBootedToday(t *testing.T) {
	st, c := newStats(t, time.Date(2026, 12, 29, 10, 0, 0, 0, time.Local))
	st.Observe("m", "Nano", reading(1.89e8, 1e8, 50, 3600)) // booted 09:00 today
	if got := today(st).BestShare; got != 1.89e8 {
		t.Fatalf("today best %v, want 189M", got)
	}
	_ = c
}

// Fix 3: tickets from Total MH deltas.
func TestTicketsFromTotalMH(t *testing.T) {
	st, c := newStats(t, time.Date(2026, 12, 29, 10, 0, 0, 0, time.Local))
	st.Observe("m", "Nano", reading(1e6, 1e9, 10, 50000))
	for i := 1; i <= 12; i++ {
		c.t = c.t.Add(5 * time.Second)
		st.Observe("m", "Nano", reading(1e6, 1e9+float64(i)*2.5e7, float64(10+i), 50000+int64(i*5)))
	}
	// 12 × 25M MH = 300M MH = 3e14 hashes
	if got := today(st).Hashes; !closeTo(got, 3e14, 1) {
		t.Fatalf("tickets %v want 3e14", got)
	}
	// Pi misses polls for 10 minutes while the miner keeps hashing: counted from Total MH.
	c.t = c.t.Add(10 * time.Minute)
	st.Observe("m", "Nano", reading(1e6, 1e9+12*2.5e7+3e9, 200, 50000+60+600))
	if got := today(st).Hashes; !closeTo(got, 3e14+3e15, 1) {
		t.Fatalf("gap tickets %v want %v", got, 3e14+3e15)
	}
}

func TestTicketsRestartAndMidnight(t *testing.T) {
	st, c := newStats(t, time.Date(2026, 12, 29, 10, 0, 0, 0, time.Local))
	st.Observe("m", "Nano", reading(1e6, 1e10, 10, 50000))
	// Restart: Total MH back to 1.5e8 MH after 30 s of uptime.
	c.t = c.t.Add(60 * time.Second)
	st.Observe("m", "Nano", reading(1e5, 1.5e8, 3, 30))
	if got := today(st).Hashes; !closeTo(got, 1.5e14, 1) {
		t.Fatalf("after restart tickets %v want 1.5e14", got)
	}
	// Across midnight: half the interval is yesterday.
	c.t = time.Date(2026, 12, 29, 23, 59, 50, 0, time.Local)
	st.Observe("m", "Nano", reading(1e5, 2e8, 4, 30+3600))
	before := today(st).Hashes
	c.t = time.Date(2026, 12, 30, 0, 0, 10, 0, time.Local)
	st.Observe("m", "Nano", reading(1e5, 3e8, 5, 30+3620))
	if got := today(st).Hashes; !closeTo(got, 0.5e14, 1e6) {
		t.Fatalf("midnight split today %v want 5e13 (before %v)", got, before)
	}
}

func TestTicketsNoCounterFallbackIgnoresStaleShortRate(t *testing.T) {
	st, c := newStats(t, time.Date(2026, 12, 29, 10, 0, 0, 0, time.Local))
	snap := func() *model.Snapshot {
		return &model.Snapshot{OK: true, Hashrate: model.Hashrate{THs5m: f64(0), THs5s: f64(5)}, Uptime: model.Uptime{Seconds: 100}}
	}
	st.Observe("m", "Nano", snap())
	c.t = c.t.Add(5 * time.Second)
	st.Observe("m", "Nano", snap())
	if got := today(st).Hashes; got != 0 {
		t.Fatalf("idle miner counted %v tickets from the 5 s rate", got)
	}
}

// Fix 4: shares found before the first poll after a restart.
func TestShareCountAcrossRestart(t *testing.T) {
	st, c := newStats(t, time.Date(2026, 12, 29, 10, 0, 0, 0, time.Local))
	st.Observe("m", "Nano", reading(1e6, 1e9, 1000, 50000))
	c.t = c.t.Add(5 * time.Second)
	st.Observe("m", "Nano", reading(1e6, 1e9, 1005, 50005))
	if got := today(st).Shares; got != 5 {
		t.Fatalf("shares %d", got)
	}
	// Restart; 7 shares found before HashWatch's first poll of the new session.
	c.t = c.t.Add(40 * time.Second)
	st.Observe("m", "Nano", reading(1e5, 1e8, 7, 30))
	if got := today(st).Shares; got != 12 {
		t.Fatalf("shares after restart %d, want 12", got)
	}
	c.t = c.t.Add(5 * time.Second)
	st.Observe("m", "Nano", reading(1e5, 1e8, 9, 35))
	if got := today(st).Shares; got != 14 {
		t.Fatalf("shares %d, want 14", got)
	}
}

// Fix 5: near miss and new best today both fire.
func TestNearMissWithNewBestToday(t *testing.T) {
	st, c := newStats(t, time.Date(2026, 12, 29, 10, 0, 0, 0, time.Local))
	st.Fun = func() FunSettings { return FunSettings{NearMissDiff: 1e8} }
	var events []string
	st.OnEvent = func(_, k string) { events = append(events, k) }
	obs := func(best float64, up int64) {
		c.t = c.t.Add(5 * time.Second)
		st.Observe("m", "Nano", reading(best, 1e9, 10, up))
	}
	obs(5e9, 100000) // all-time best
	obs(5e9, 100005)
	obs(1e7, 10)   // restart
	obs(5e7, 15)   // session best 50M
	obs(1.5e8, 20) // restart today: counts as today's best, below PB
	obs(3e8, 25)   // new best today AND above the 100M threshold
	all, _ := st.Alerts.Since(0, 0)
	for _, a := range all {
		t.Logf("alert %s %s %s", a.Kind, a.Title, a.Body)
	}
	near := 0
	for _, a := range all {
		if a.Title == "Near miss!" && strings.Contains(a.Body, "300.00M") {
			near++
		}
	}
	hl := 0
	for _, h := range st.View("m", netdata.Snapshot{}).Highlights {
		if h.Kind == "best_today" && h.Value == 3e8 {
			hl++
		}
	}
	if near != 1 || hl != 1 {
		t.Fatalf("near miss alerts %d, best-today highlights %d, want 1 and 1 (events %v)", near, hl, events)
	}
}

// Additions a, b, c.
func TestOddsEarnedShareHealthDowntime(t *testing.T) {
	st, c := newStats(t, time.Date(2026, 12, 29, 10, 0, 0, 0, time.Local))
	mk := func(mh, da float64, up int64) *model.Snapshot {
		s := reading(1e6, mh, 10, up)
		s.Shares.DiffAccepted = f64(da)
		s.Shares.DiffRejected = f64(max(0, mh*1e6/lottery.TwoPow32-da))
		s.Shares.DiffStale = f64(0)
		return s
	}
	// 5 TH/s: 25,000 MH per 5 s = 5.82 diff-1 units.
	mh, da := 1e9, 1e9*1e6/lottery.TwoPow32
	st.Observe("m", "Nano", mk(mh, da, 50000))
	for i := 1; i <= 480; i++ { // 40 minutes: below 98%, but not yet a full hour
		c.t = c.t.Add(5 * time.Second)
		mh += 2.5e7
		da += 2.5e7 * 1e6 / lottery.TwoPow32 * 0.9 // pool credits only 90%
		st.Observe("m", "Nano", mk(mh, da, 50000+int64(i*5)))
	}
	v := st.View("m", netdata.Snapshot{Difficulty: testDiff})
	oe := v.OddsEarned
	if oe.HashesToday != v.TicketsDay || oe.ExpectedToday != v.ExpectedDay || oe.ExpectedToday <= 0 {
		t.Fatalf("odds earned %+v", oe)
	}
	if !closeTo(oe.OneIn, 1/(-math.Expm1(-oe.ExpectedToday)), 1e-6*oe.OneIn) {
		t.Fatalf("one in %v", oe.OneIn)
	}
	h := v.Health
	if !h.Available || !closeTo(h.SinceBoot.Ratio, 0.9, 0.01) || !closeTo(h.H1.Ratio, 0.9, 0.001) {
		t.Fatalf("health %+v", h)
	}
	if h.Status != "ok" {
		t.Fatalf("status %s after 40 min, want ok (warn needs a full 1h window)", h.Status)
	}
	for i := 481; i <= 780; i++ { // past a full hour at 90%
		c.t = c.t.Add(5 * time.Second)
		mh += 2.5e7
		da += 2.5e7 * 1e6 / lottery.TwoPow32 * 0.9
		st.Observe("m", "Nano", mk(mh, da, 50000+int64(i*5)))
	}
	if h := st.View("m", netdata.Snapshot{Difficulty: testDiff}).Health; h.Status != "warn" {
		t.Fatalf("status %s after 65 min at 90%%, want warn", h.Status)
	}

	// Healthy miner: 100% credited → ok.
	st2, c2 := newStats(t, time.Date(2026, 12, 29, 10, 0, 0, 0, time.Local))
	mh, da = 1e9, 1e9*1e6/lottery.TwoPow32
	st2.Observe("m", "Nano", mk(mh, da, 50000))
	for i := 1; i <= 480; i++ {
		c2.t = c2.t.Add(5 * time.Second)
		mh += 2.5e7
		da += 2.5e7 * 1e6 / lottery.TwoPow32
		st2.Observe("m", "Nano", mk(mh, da, 50000+int64(i*5)))
	}
	if h := st2.View("m", netdata.Snapshot{}).Health; h.Status != "ok" || !closeTo(h.H24.Ratio, 1, 0.001) {
		t.Fatalf("healthy %+v", h)
	}
}

func TestDowntimeToday(t *testing.T) {
	st, c := newStats(t, time.Date(2026, 12, 29, 10, 0, 0, 0, time.Local))
	st.Observe("m", "Nano", reading(1e6, 1e9, 10, 50000))
	for i := 1; i <= 120; i++ { // 10 minutes at 5 TH/s
		c.t = c.t.Add(5 * time.Second)
		st.Observe("m", "Nano", reading(1e6, 1e9+float64(i)*2.5e7, 10, 50000+int64(i*5)))
	}
	// Unreachable for 2 minutes (polls fail every 5 s), then back.
	for i := 0; i < 24; i++ {
		c.t = c.t.Add(5 * time.Second)
		st.Observe("m", "Nano", &model.Snapshot{OK: false})
	}
	c.t = c.t.Add(5 * time.Second)
	st.Observe("m", "Nano", reading(1e6, 1e9+120*2.5e7+2.5e7, 10, 50000+725))
	td := today(st)
	t.Logf("hashes %v online %v offline %v", td.Hashes, td.OnlineSec, td.OfflineSec)
	d := st.View("m", netdata.Snapshot{}).Downtime
	if !closeTo(d.OfflineSec, 125, 0.1) {
		t.Fatalf("offline %v want 125", d.OfflineSec)
	}
	if !closeTo(d.AvgHs, 5e12, 1e11) {
		t.Fatalf("avg %v want 5e12", d.AvgHs)
	}
	if !closeTo(d.MissedHashes, 125*5e12, 2e13) {
		t.Fatalf("missed %v", d.MissedHashes)
	}
}

// Share health warns only when rejected shares stayed above 2% for a full 1h window.
func TestShareHealthWarnFullHour(t *testing.T) {
	type seg struct {
		minutes int
		credit  float64 // credited / expected in this segment
	}
	run := func(uptime0 int64, segs ...seg) ShareHealth {
		st, c := newStats(t, time.Date(2026, 12, 29, 10, 0, 0, 0, time.Local))
		mh, da := 1e9, 1e9*1e6/lottery.TwoPow32
		dr := 0.0
		up := uptime0
		mk := func() *model.Snapshot {
			s := reading(1e6, mh, 10, up)
			s.Shares.DiffAccepted = f64(da)
			s.Shares.DiffRejected = f64(dr)
			s.Shares.DiffStale = f64(0)
			return s
		}
		st.Observe("m", "Nano", mk())
		for _, sg := range segs {
			for i := 0; i < sg.minutes*12; i++ {
				c.t = c.t.Add(5 * time.Second)
				up += 5
				mh += 2.5e7
				da += 2.5e7 * 1e6 / lottery.TwoPow32 * sg.credit
				dr += 2.5e7 * 1e6 / lottery.TwoPow32 * (1 - sg.credit)
				st.Observe("m", "Nano", mk())
			}
		}
		return st.View("m", netdata.Snapshot{}).Health
	}
	cases := []struct {
		name    string
		uptime0 int64
		segs    []seg
		want    string
	}{
		{"97% for 70 min", 50000, []seg{{70, 0.97}}, "warn"},
		{"96.5% for 70 min", 50000, []seg{{70, 0.965}}, "warn"},
		{"98.5% for 70 min", 50000, []seg{{70, 0.985}}, "ok"},
		{"99.98% for 70 min", 50000, []seg{{70, 0.9998}}, "ok"},
		{"90% for 50 min", 50000, []seg{{50, 0.90}}, "ok"},
		{"short dip: 60 min ok then 10 min at 50%", 50000, []seg{{60, 1.0}, {10, 0.5}}, "ok"},
		{"recovered: 40 min at 90% then 30 min at 100%", 50000, []seg{{40, 0.9}, {30, 1.0}}, "ok"},
		// Miner up for days, but HashWatch has watched it for only 45 min.
		{"since boot low, only 45 min observed", 3 * 86400, []seg{{45, 0.90}}, "ok"},
	}
	for _, tc := range cases {
		h := run(tc.uptime0, tc.segs...)
		if h.Status != tc.want {
			t.Errorf("%s: status %s, want %s (h1 %+v, boot %+v)", tc.name, h.Status, tc.want, h.H1, h.SinceBoot)
		}
	}
}
