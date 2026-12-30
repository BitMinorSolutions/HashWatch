package app

import (
	"encoding/json"
	"math"
	"testing"
	"time"

	"github.com/hashwatch/hashwatch/internal/model"
)

func paceTestHistory(now time.Time, minutes, up0 int64, rate func(i int) float64) ([]model.Sample, *model.Snapshot) {
	high := 11.3 * 8192 * hashesPerDiff1 / 60 / 1e12
	boot := up0
	start := now.Unix() - minutes*60
	acc := float64(boot-minutes*60) / 60 * 8.3
	var hs []model.Sample
	var snap *model.Snapshot
	for i := 0; i <= int(minutes); i++ {
		if i > 0 {
			acc += rate(i)
		}
		snap = &model.Snapshot{
			OK: true, FetchedAt: start + int64(i)*60,
			Hashrate: model.Hashrate{THsHero: f64(high)},
			Uptime:   model.Uptime{Seconds: boot - minutes*60 + int64(i)*60},
			Shares:   model.Shares{Accepted: f64(acc)},
			Pools:    []model.Pool{{StratumActive: true, WorkDifficulty: f64(8192)}},
		}
		hs = append(hs, snap.Sample())
	}
	return hs, snap
}

func TestPaceLastHourAfterSwitchToHigh(t *testing.T) {
	now := time.Unix(1798669200, 0)
	hs, snap := paceTestHistory(now, 60, 3*86400, func(int) float64 { return 10.5 })
	boot := computeSharePaceFromSnap(snap)
	if boot.Status != "lagging" {
		t.Fatalf("test setup: since-boot pace should lag: %+v", boot)
	}
	old := model.Sample{T: now.Unix() - 3660, Acc: f64(0), HHero: f64(1)}
	p := &Poller{m: map[string]*minerState{"m": {History: append([]model.Sample{old}, hs...)}}}
	got := computeRecentSharePace(snap, p.HistorySince("m", now.Unix()-3600), now)
	if got.Status != "on_pace" || got.ActualPerMin != 10.5 || got.ExpectedPerMin != 11.3 || got.WindowSec != 3600 {
		t.Fatalf("high pace %+v; since boot %+v", got, boot)
	}
	b, err := json.Marshal(got)
	if err != nil {
		t.Fatal(err)
	}
	var fields map[string]any
	_ = json.Unmarshal(b, &fields)
	if fields["window_sec"] != float64(3600) {
		t.Fatalf("window_sec missing: %s", b)
	}
	h := healthView(&MinerStats{Health: paceTestHealth(now, 70, func(int) (float64, float64) { return 0, 0 }, .94)}, now)
	if h.Status != "ok" {
		t.Fatalf("unexpected health warning: %+v", h)
	}
}

func TestPaceLastHourThresholdAndFallback(t *testing.T) {
	now := time.Unix(1798669200, 0)
	for _, c := range []struct {
		rate float64
		want string
	}{
		{11.3 * .86, "on_pace"},
		{11.3 * .84, "lagging"},
	} {
		hs, snap := paceTestHistory(now, 60, 100000, func(int) float64 { return c.rate })
		if got := computeRecentSharePace(snap, hs, now); got.Status != c.want {
			t.Errorf("rate %.2f: %+v, want %s", c.rate, got, c.want)
		}
	}
	hs, snap := paceTestHistory(now, 14, 100000, func(int) float64 { return 10.5 })
	want := computeSharePaceFromSnap(snap)
	want.Status = "on_pace"
	if got := computeRecentSharePace(snap, hs, now); got != want || got.WindowSec != 0 {
		t.Fatalf("short history: %+v, want fallback %+v", got, want)
	}
	if got := computeRecentSharePace(snap, nil, now); got != want {
		t.Fatalf("no history: %+v", got)
	}
	hs, snap = paceTestHistory(now, 15, 100000, func(int) float64 { return 5 })
	if got := computeRecentSharePace(snap, hs, now); got.WindowSec != 900 || got.Status != "lagging" {
		t.Fatalf("15 minutes: %+v", got)
	}
	snap.OK = false
	if got := computeRecentSharePace(snap, hs, now); got.Status != "offline" {
		t.Fatalf("offline: %+v", got)
	}
}

func TestPaceSkipsCounterAndUptimeResets(t *testing.T) {
	now := time.Unix(1798669200, 0)
	for _, kind := range []string{"counter", "uptime", "legacy uptime"} {
		t.Run(kind, func(t *testing.T) {
			hs, snap := paceTestHistory(now, 60, 100000, func(int) float64 { return 10 })
			// At minute 30 the miner or its counters reset.
			before := *hs[29].Acc
			for i := 30; i < len(hs); i++ {
				switch kind {
				case "counter":
					hs[i].Acc = f64(float64(i-30) * 10)
				default:
					hs[i].Acc = f64(before + 1000 + float64(i-30)*10)
					up := int64(i-30) * 60
					hs[i].Uptime = &up
				}
			}
			snap.Uptime.Seconds = *hs[len(hs)-1].Uptime
			if kind == "legacy uptime" {
				for i := range hs {
					hs[i].Uptime = nil
				}
			}
			got := computeRecentSharePace(snap, hs, now)
			if got.WindowSec != 59*60 || got.ActualPerMin != 10 || got.ExpectedPerMin != 11.3 {
				t.Fatalf("%+v", got)
			}
		})
	}
}

func TestPaceExpectedUsesAverageHistoryHashrate(t *testing.T) {
	now := time.Unix(1798669200, 0)
	hs, snap := paceTestHistory(now, 60, 100000, func(int) float64 { return 10 })
	var sum float64
	for i := range hs {
		if i < 30 {
			hs[i].HHero = f64(5)
		}
		sum += *hs[i].HHero
	}
	want := math.Round(sum/float64(len(hs))*1e12/(8192*hashesPerDiff1)*60*10) / 10
	if got := computeRecentSharePace(snap, hs, now); got.ExpectedPerMin != want {
		t.Fatalf("got %+v, want expected %.1f", got, want)
	}
}

func paceTestHealth(now time.Time, minutes int, loss func(i int) (float64, float64), credit float64) []HealthSample {
	var hs []HealthSample
	rejected, stale := 0.0, 0.0
	for i := 0; i <= minutes; i++ {
		if i > 0 {
			r, s := loss(i)
			rejected += r * 100000
			stale += s * 100000
		}
		hs = append(hs, HealthSample{
			T: now.Unix() - int64(minutes-i)*60, MH: 1e9 + float64(i)*1e8,
			DiffAcc: 1e6 + float64(i)*100000*credit, DiffRej: rejected, DiffStl: stale,
			Uptime: 100000 + int64(i)*60,
		})
	}
	return hs
}

func TestShareHealthWarnsOnlyOnSustainedLoss(t *testing.T) {
	now := time.Unix(1798669200, 0)
	type losses struct{ rejected, stale float64 }
	for _, c := range []struct {
		name    string
		minutes int
		credit  float64
		first   losses
		second  losses
		want    string
	}{
		{"firmware overreport", 70, .94, losses{}, losses{}, "ok"},
		{"sustained rejects", 70, .90, losses{.10, 0}, losses{.10, 0}, "warn"},
		{"sustained stales", 70, .90, losses{0, .10}, losses{0, .10}, "warn"},
		{"combined rejects and stales", 70, .94, losses{.015, .015}, losses{.015, .015}, "warn"},
		{"exactly 2 percent", 70, .98, losses{.01, .01}, losses{.01, .01}, "ok"},
		{"less than an hour", 50, .90, losses{.10, 0}, losses{.10, 0}, "ok"},
		{"only first half", 70, .90, losses{.10, 0}, losses{}, "ok"},
		{"only second half", 70, .90, losses{}, losses{.10, 0}, "ok"},
	} {
		t.Run(c.name, func(t *testing.T) {
			ms := &MinerStats{Health: paceTestHealth(now, c.minutes, func(i int) (float64, float64) {
				if c.minutes-i >= 30 {
					return c.first.rejected, c.first.stale
				}
				return c.second.rejected, c.second.stale
			}, c.credit)}
			h := healthView(ms, now)
			if h.Status != c.want {
				t.Fatalf("status %s, want %s: %+v", h.Status, c.want, h.H1)
			}
			ms.HealthWarmUntil = now.Unix() + 60
			if h := healthView(ms, now); h.Status == "warn" {
				t.Fatal("warned during restart warm-up")
			}
		})
	}
}
