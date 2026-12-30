package app

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/hashwatch/hashwatch/internal/lottery"
	"github.com/hashwatch/hashwatch/internal/model"
	"github.com/hashwatch/hashwatch/internal/netdata"
)

type uptimeSim struct {
	t  *testing.T
	st *Stats
	c  *clock
	up int64
	mh float64
}

func newUptimeSim(t *testing.T, start time.Time) *uptimeSim {
	st, c := newStats(t, start)
	u := &uptimeSim{t: t, st: st, c: c, up: 200000, mh: 1e9}
	u.poll(0, 5, 0)
	return u
}

func (u *uptimeSim) poll(sec int, rate float64, delta float64) {
	u.c.t = u.c.t.Add(time.Duration(sec) * time.Second)
	u.up += int64(sec)
	u.mh += delta
	s := reading(1.25e9, u.mh, 10, u.up)
	s.Hashrate = model.Hashrate{THsHero: f64(rate), THs5m: f64(5)}
	u.st.Observe("m", "Nano", s)
}

func (u *uptimeSim) offline(sec int) {
	u.c.t = u.c.t.Add(time.Duration(sec) * time.Second)
	u.up += int64(sec)
	u.st.Observe("m", "Nano", &model.Snapshot{OK: false})
}

func (u *uptimeSim) want(online, seen float64) {
	u.t.Helper()
	v := u.st.View("m", netdata.Snapshot{})
	if !closeTo(v.Today.OnlineSec, online, 0.001) || !closeTo(v.Today.SeenSec, seen, 0.001) {
		u.t.Fatalf("online %.1f seen %.1f, want online %.1f seen %.1f", v.Today.OnlineSec, v.Today.SeenSec, online, seen)
	}
	if seen > 0 && !closeTo(v.TodayUpPct, online/seen*100, 0.001) {
		u.t.Fatalf("uptime %.2f%%, want %.2f%%", v.TodayUpPct, online/seen*100)
	}
}

func TestOnlineTimeWithChunkedCounter(t *testing.T) {
	u := newUptimeSim(t, time.Date(2026, 12, 29, 10, 0, 0, 0, time.Local))
	for i := 1; i <= 120; i++ { // 10 minutes; Total MH advances every 15 s
		delta := 0.0
		if i%3 == 0 {
			delta = 15 * 5e6
		}
		u.poll(5, 5, delta)
		u.want(float64(i*5), float64(i*5))
	}
	if got := today(u.st).Hashes; !closeTo(got, 600*5e12, 1) {
		t.Fatalf("hashes %v", got)
	}
}

func TestOnlineTimeOfflineAndIdle(t *testing.T) {
	u := newUptimeSim(t, time.Date(2026, 12, 29, 10, 0, 0, 0, time.Local))
	for i := 0; i < 12; i++ {
		u.poll(5, 5, 5*5e6)
	}
	u.want(60, 60)

	for i := 0; i < 8; i++ {
		u.offline(15) // 2 minutes unreachable, no work
	}
	u.want(60, 180)
	u.poll(5, 5, 0)
	u.want(60, 185)
	d := u.st.View("m", netdata.Snapshot{}).Downtime
	if d.OfflineSec != 125 {
		t.Fatalf("downtime %v, want 125", d.OfflineSec)
	}
	if !closeTo(d.AvgHs, 5e12, 1e9) {
		t.Fatalf("downtime average %v, want 5 TH/s", d.AvgHs)
	}

	u.poll(5, 5, 5*5e6)
	u.want(65, 190)

	// Responding miner with no hashrate: only a recent counter increase counts.
	for i := 0; i < 24; i++ {
		u.poll(5, 0, 0)
	}
	u.want(185, 310)
	u.poll(5, 0, 0)
	u.want(185, 315)
	u.poll(5, 0, 5e6)
	u.want(190, 320)
}

func TestOnlineTimeConnectionLossAndRestart(t *testing.T) {
	u := newUptimeSim(t, time.Date(2026, 12, 29, 10, 0, 0, 0, time.Local))
	u.poll(5, 5, 5*5e6)
	for i := 0; i < 4; i++ {
		u.offline(30)
	}
	u.mh += 125 * 5e6
	u.poll(5, 5, 0) // miner kept hashing while HashWatch couldn't reach it
	u.want(130, 130)

	for i := 0; i < 2; i++ {
		u.offline(30)
	}
	u.c.t = u.c.t.Add(30 * time.Second)
	u.up = 20
	u.mh = 20 * 5e6
	u.st.Observe("m", "Nano", reading(1e6, u.mh, 1, u.up))
	u.want(150, 220) // only the 20 s since reboot

	// HashWatch itself stopped for 10 minutes: neither online nor seen.
	u.poll(600, 5, 600*5e6)
	u.want(150, 220)
}

func TestOnlineTimeMidnightPersistenceAndMigration(t *testing.T) {
	u := newUptimeSim(t, time.Date(2026, 12, 29, 23, 59, 40, 0, time.Local))
	u.poll(10, 5, 0)
	u.want(10, 10)
	u.offline(30)
	u.st.Save()

	st2 := NewStats(u.st.dir)
	st2.Now = u.st.Now
	u.st = st2
	u.mh += 30 * 5e6
	u.poll(0, 5, 0) // recovery: connection-only outage, split across midnight
	u.want(30, 30)
	ms := u.st.get("m")
	var prev DayRec
	for _, d := range ms.Days {
		if d.Date == "2026-12-29" {
			prev = d
		}
	}
	if prev.OnlineSec != 10 {
		t.Fatalf("previous day online %v, want 10 (seen time is assigned to the poll's day)", prev.OnlineSec)
	}

	// A day saved by v0.9.15: its earlier offline stretch remains subtracted
	// from the downtime average, while new offline stretches are not.
	legacy := NewStats(t.TempDir())
	now := time.Date(2026, 12, 29, 12, 0, 0, 0, time.Local)
	legacy.Now = func() time.Time { return now }
	legacy.m["m"] = &MinerStats{Badges: map[string]int64{}, Days: []DayRec{{
		Date: "2026-12-29", Hashes: 100 * 5e12, OnlineSec: 120, SeenSec: 120, OfflineSec: 20,
	}}}
	legacy.Observe("m", "Nano", reading(1e6, 1e9, 1, 100000))
	now = now.Add(5 * time.Second)
	legacy.Observe("m", "Nano", reading(1e6, 1e9, 1, 100005))
	v := legacy.View("m", netdata.Snapshot{})
	if v.Today.OnlineSec != 125 || !closeTo(v.Downtime.AvgHs, 100*5e12/105, 1e9) {
		t.Fatalf("legacy day %+v downtime %+v", v.Today, v.Downtime)
	}
}

func TestNoNewDailyRecordDisplayData(t *testing.T) {
	st, c := newStats(t, time.Date(2026, 12, 28, 23, 50, 0, 0, time.Local))
	decode := func() map[string]any {
		b, err := json.Marshal(st.View("m", netdata.Snapshot{}))
		if err != nil {
			t.Fatal(err)
		}
		var out map[string]any
		if err := json.Unmarshal(b, &out); err != nil {
			t.Fatal(err)
		}
		return out
	}
	for i := 0; i <= 12; i++ {
		s := reading(1.25e9, 1e9+float64(i)*1e7, 10, 200000+int64(i*30))
		s.Shares.DiffAccepted = f64(1000 + float64(i))
		st.Observe("m", "Nano", s)
		c.t = c.t.Add(30 * time.Second)
	}
	td := decode()["today"].(map[string]any)
	if v, ok := td["best_share"]; !ok || v != nil || td["no_new_record"] != true {
		t.Fatalf("today %v", td)
	}
	if _, ok := td["separate_online"]; ok {
		t.Fatal("internal accounting field leaked into API")
	}

	c.t = time.Date(2026, 12, 29, 0, 0, 10, 0, time.Local)
	st.Observe("m", "Nano", reading(1.25e9, 1e9+13*1e7, 10, 200610))
	v := st.View("m", netdata.Snapshot{})
	if len(v.Summaries) != 1 {
		t.Fatalf("summaries %+v", v.Summaries)
	}
	sm := decode()["summaries"].([]any)[0].(map[string]any)
	if v, ok := sm["best_share"]; !ok || v != nil || sm["no_new_record"] != true {
		t.Fatalf("summary %v", sm)
	}
	alerts, _ := st.Alerts.Since(0, 0)
	found := false
	for _, a := range alerts {
		if a.Kind == "summary" {
			found = true
			if !strings.Contains(a.Body, "No new record yesterday") || strings.Contains(a.Body, "best share 0") {
				t.Fatalf("alert %q", a.Body)
			}
		}
	}
	if !found {
		t.Fatal("no summary alert")
	}

	c.t = c.t.Add(5 * time.Second)
	st.Observe("m", "Nano", reading(1.3e9, 1e9+14*1e7, 10, 200615))
	td = decode()["today"].(map[string]any)
	if td["best_share"] != 1.3e9 || td["no_new_record"] != false {
		t.Fatalf("today after new record %v", td)
	}

	// Existing saved data with numeric zero still loads and renders as null.
	var old MinerStats
	if err := json.Unmarshal([]byte(`{"days":[{"date":"2026-12-29","best_share":0}]}`), &old); err != nil {
		t.Fatal(err)
	}
	legacy := displayAlert(Alert{Kind: "summary", Title: "Yesterday on Nano", Body: "Avg 5.00 TH/s · online 100% · best share 0 · 3 thousand tickets."})
	if !strings.Contains(legacy.Body, "No new record yesterday · 3 thousand tickets.") {
		t.Fatalf("legacy alert %q", legacy.Body)
	}
	keep := "Avg 5.00 TH/s · best share 189.00M · 3 thousand tickets."
	if got := displayAlert(Alert{Kind: "summary", Title: "Yesterday on Nano", Body: keep}).Body; got != keep {
		t.Fatalf("changed nonzero alert: %q", got)
	}
	if got := summaryRecordText(Summary{Kind: "weekly"}); got != "No new record this week" {
		t.Fatal(got)
	}
	if h := displayHighlight(Highlight{Kind: "best_today", T: c.t.Unix()}, c.t); h.Title != "No new record today" {
		t.Fatalf("highlight %+v", h)
	}
	_, body := dailyBody("Nano", dailyWindow{SpanSec: 3600, OnlineSec: 3600, UptimePct: 100}, lottery.Odds{})
	if !strings.Contains(body, "No new record in the last 24 hours") {
		t.Fatalf("daily briefing %q", body)
	}
	_, body = dailyBody("Nano", dailyWindow{}, lottery.Odds{})
	if strings.Contains(body, "best share 0") {
		t.Fatalf("empty briefing %q", body)
	}
}

func TestShareHealthReportsActualWindow(t *testing.T) {
	st, c := newStats(t, time.Date(2026, 12, 29, 20, 23, 0, 0, time.Local))
	start := c.t
	ms := st.get("m")
	ms.Health = []HealthSample{{T: start.Unix(), MH: 1000, DiffAcc: 1000}, {T: start.Unix() + 480, MH: 2000, DiffAcc: 2000}}
	c.t = start.Add(480 * time.Second)
	check := func(name string, w HealthWindow, complete bool, fullAt int64) {
		t.Helper()
		if w.Complete == nil || *w.Complete != complete || w.FullAt != fullAt {
			t.Fatalf("%s: complete %v full_at %v, want %v %v", name, w.Complete, w.FullAt, complete, fullAt)
		}
	}
	h := healthView(ms, c.t)
	if h.H1.SpanSec != 480 {
		t.Fatalf("span %v", h.H1.SpanSec)
	}
	check("h1 partial", h.H1, false, start.Unix()+3600)
	check("h24 partial", h.H24, false, start.Unix()+86400)
	h = healthView(ms, start.Add(time.Hour))
	check("h1 full", h.H1, true, 0)
	check("h24 still partial", h.H24, false, start.Unix()+86400)
	h = healthView(ms, start.Add(24*time.Hour))
	check("h24 full", h.H24, true, 0)
}
