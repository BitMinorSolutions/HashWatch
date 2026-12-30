package app

import (
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/hashwatch/hashwatch/internal/lottery"
	"github.com/hashwatch/hashwatch/internal/netdata"
)

func TestLifetimeSharesDerivedFromDisplayedHashes(t *testing.T) {
	const per = 8192.0 * 4294967296.0
	for _, tc := range []struct {
		name               string
		tickets, estimated float64
		raw                int64
		days               int
		want               float64
	}{
		{"owner", 7527620647779572000, 8320518955735388000, 759314, 19, 450431},
		{"grumpy", 4279417422272671000, 8373061683565935000, 622501, 19, 359605},
		{"recorded only", 7.288e18, 0, 999999, 0, 207137},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			st := NewStats(dir)
			ms := st.get("m")
			ms.FirstSeen = time.Date(2026, 11, 21, 0, 0, 0, 0, time.UTC).Unix()
			ms.SharesAllSeeded = true
			ms.TicketsAll, ms.EstimatedHashes = tc.tickets, tc.estimated
			ms.EstimatedDays, ms.SharesAll = tc.days, tc.raw
			st.Save()

			for reload := 0; reload < 2; reload++ {
				v := st.View("m", netdata.Snapshot{})
				if v.LifetimeHashes != tc.tickets+tc.estimated {
					t.Fatalf("lifetime hashes changed: %.0f", v.LifetimeHashes)
				}
				if v.LifetimeShares != v.LifetimeHashes/per {
					t.Fatalf("lifetime shares %.6f != lifetime hashes / (8192 * 2^32)", v.LifetimeShares)
				}
				if math.Abs(v.LifetimeShares-tc.want) > 1 {
					t.Fatalf("lifetime shares %.2f, want about %.0f", v.LifetimeShares, tc.want)
				}
				if v.EstimatedDays != tc.days || v.LifetimeEstimated != (tc.days > 0) {
					t.Fatalf("estimate flag changed: %+v", v)
				}
				b, err := json.Marshal(v)
				if err != nil {
					t.Fatal(err)
				}
				var api map[string]any
				if err := json.Unmarshal(b, &api); err != nil {
					t.Fatal(err)
				}
				if _, exists := api["shares_all"]; exists {
					t.Fatal("API still exposes ambiguous shares_all")
				}
				if api["raw_shares_all"] != float64(tc.raw) || api["lifetime_shares"] != v.LifetimeShares {
					t.Fatalf("unexpected API values: raw=%v lifetime=%v", api["raw_shares_all"], api["lifetime_shares"])
				}
				st.Save()
				stored, err := os.ReadFile(filepath.Join(dir, "stats-m.json"))
				if err != nil {
					t.Fatal(err)
				}
				var saved MinerStats
				if err := json.Unmarshal(stored, &saved); err != nil {
					t.Fatal(err)
				}
				if saved.SharesAll != tc.raw || saved.TicketsAll != tc.tickets || saved.EstimatedHashes != tc.estimated {
					t.Fatal("saved history was changed")
				}
				st = NewStats(dir)
			}
		})
	}
}

func TestShareGapWithoutRebootCountsOnceAfterReload(t *testing.T) {
	for _, tc := range []struct {
		name   string
		reload bool
		gap    time.Duration
	}{
		{"eight-day gap across monitor restart", true, 8 * 24 * time.Hour},
		{"eight-day gap in same process", false, 8 * 24 * time.Hour},
	} {
		t.Run(tc.name, func(t *testing.T) {
			start := time.Date(2026, 12, 18, 10, 0, 0, 0, time.UTC)
			st, c := newStats(t, start)
			mh, acc, up := 1e9, 100.0, int64(100000)
			observe := func() {
				st.Observe("m", "Nano", reading(1e6, mh, acc, up))
			}
			advance := func(d time.Duration) {
				c.t = c.t.Add(d)
				up += int64(d.Seconds())
				mh += 5e12 * d.Seconds() / 1e6
				acc += math.Round(5e12 * d.Seconds() / (8192 * 4294967296.0))
			}
			reload := func() {
				st.Save()
				next := NewStats(st.dir)
				next.Now, next.Net = st.Now, st.Net
				st = next
			}

			// Two recorded polls give the baseline; record across a day.
			observe()
			for i := 0; i < 24; i++ {
				advance(24 * time.Hour / 24)
				observe()
			}
			before := st.View("m", netdata.Snapshot{})
			recorded := 5e12 * 86400
			if !closeTo(before.TicketsAll, recorded, 1000) {
				t.Fatalf("recorded day hashes %.0f, want %.0f", before.TicketsAll, recorded)
			}
			rawBefore := before.SharesAll

			reloadIf := func() {
				if tc.reload {
					reload()
				}
			}
			reloadIf()
			advance(tc.gap)
			observe()

			check := func(stage string, extraHashes, extraShares float64) {
				t.Helper()
				v := st.View("m", netdata.Snapshot{})
				if !closeTo(v.TicketsAll, recorded+extraHashes, 1000) {
					t.Fatalf("%s: recorded hashes %.0f, want %.0f", stage, v.TicketsAll, recorded+extraHashes)
				}
				if v.SharesAll != rawBefore+int64(extraShares) {
					t.Fatalf("%s: raw shares %d, want %d", stage, v.SharesAll, rawBefore+int64(extraShares))
				}
				if v.Today.Shares != int64(extraShares) {
					t.Fatalf("%s: resumed day has %d shares, want %.0f", stage, v.Today.Shares, extraShares)
				}
				if v.LifetimeShares != v.LifetimeHashes/(8192*4294967296.0) {
					t.Fatalf("%s: derived shares disagree with lifetime hashes", stage)
				}
			}
			check("catch-up", 0, 0)
			reload()
			check("reload", 0, 0)

			accBefore := acc
			advance(30 * time.Second)
			observe()
			check("normal polling resumes", 5e12*30, acc-accBefore)
			reload()
			check("second reload", 5e12*30, acc-accBefore)
		})
	}
}

func TestEstimatedGapRemainsOnceAfterReload(t *testing.T) {
	dir := t.TempDir()
	start := time.Date(2026, 12, 18, 10, 0, 0, 0, time.UTC)
	now := start
	st := NewStats(dir)
	st.Now = func() time.Time { return now }
	ms := st.get("m")
	ms.FirstSeen = time.Date(2026, 11, 21, 0, 0, 0, 0, time.UTC).Unix()
	const recorded = 4.32e17
	const estimated = 19 * 4.32e17
	ms.TicketsAll = recorded
	ms.EstimatedHashes = estimated
	ms.EstimatedDays = 19
	ms.SharesAllSeeded = true
	ms.SharesAll = 12000
	ms.Days = []DayRec{{Date: "2026-12-18", Hashes: recorded, OnlineSec: 86400, Shares: 12000}}
	st.Observe("m", "Nano", reading(1e6, 1e9, 100, 100000))
	st.Save()

	now = now.Add(8 * 24 * time.Hour)
	st = NewStats(dir)
	st.Now = func() time.Time { return now }
	st.Observe("m", "Nano", reading(1e6, 1e9+8*4.32e11, 100000, 100000+8*86400))
	for i := 0; i < 3; i++ {
		v := st.View("m", netdata.Snapshot{})
		if v.LifetimeHashes != recorded+estimated || v.EstimatedHashes != estimated || v.EstimatedDays != 19 {
			t.Fatalf("estimated gap not counted exactly once: %+v", v)
		}
		if v.SharesAll != 12000 {
			t.Fatalf("catch-up added to raw shares: %d", v.SharesAll)
		}
		st.Save()
		st = NewStats(dir)
		st.Now = func() time.Time { return now }
	}
}

func TestSharesShortMonitoringGapStillCounted(t *testing.T) {
	st, c := newStats(t, time.Date(2026, 12, 30, 10, 0, 0, 0, time.UTC))
	st.Observe("m", "Nano", reading(1e6, 1e9, 100, 100000))
	c.t = c.t.Add(10 * time.Hour)
	st.Observe("m", "Nano", reading(1e6, 1e9+5e6*10*3600, 5200, 100000+10*3600))
	v := st.View("m", netdata.Snapshot{})
	if v.SharesAll != 5100 {
		t.Fatalf("trusted 10-hour delta: raw shares %d, want 5100", v.SharesAll)
	}
	if !closeTo(v.TicketsAll, 5e12*10*3600, 1000) {
		t.Fatalf("trusted hashes %.0f", v.TicketsAll)
	}
}

func TestShareHealthExcludesRestarts(t *testing.T) {
	for _, kind := range []string{"HashWatch", "miner"} {
		t.Run(kind, func(t *testing.T) {
			st, c := newStats(t, time.Date(2026, 12, 30, 8, 0, 0, 0, time.UTC))
			mh, da := 1e9, 1e9*1e6/lottery.TwoPow32
			up := int64(100000)
			dr := 0.0
			observe := func() {
				s := reading(1e6, mh, 10, up)
				s.Shares.DiffAccepted = f64(da)
				s.Shares.DiffRejected = f64(dr)
				st.Observe("m", "Nano", s)
			}
			run := func(d time.Duration, credit float64) {
				for elapsed := time.Duration(0); elapsed < d; elapsed += 30 * time.Second {
					c.t = c.t.Add(30 * time.Second)
					up += 30
					mh += 1.5e8
					da += 1.5e8 * 1e6 / lottery.TwoPow32 * credit
					dr += 1.5e8 * 1e6 / lottery.TwoPow32 * (1 - credit)
					observe()
				}
			}
			observe()
			run(70*time.Minute, 1)

			if kind == "HashWatch" {
				st.Save()
				next := NewStats(st.dir)
				next.Now, next.Net = st.Now, st.Net
				st = next
				// Before the first poll, persisted history must not cause a warning.
				if h := st.View("m", netdata.Snapshot{}).Health; !h.WarmingUp || h.Status == "warn" {
					t.Fatalf("restart before first poll: %+v", h)
				}
				run(30*time.Second, 0.2)
			} else {
				c.t = c.t.Add(30 * time.Second)
				up = 10
				mh = 5e7
				da = 0
				observe()
			}

			checkClean := func(stage string) {
				t.Helper()
				h := st.View("m", netdata.Snapshot{}).Health
				if h.Status == "warn" {
					t.Fatalf("%s: restart caused a warning: %+v", stage, h)
				}
				if !closeTo(h.H1.Ratio, 1, 1e-9) {
					t.Fatalf("%s: hourly ratio %.6f includes restart data", stage, h.H1.Ratio)
				}
			}
			checkClean("restart")
			run(10*time.Minute, 0.2)
			checkClean("during warm-up")

			// A second reload during warm-up must keep the exclusion persisted.
			st.Save()
			next := NewStats(st.dir)
			next.Now, next.Net = st.Now, st.Net
			st = next
			run(30*time.Second, 0.2)
			checkClean("second restart")
			run(15*time.Minute, 0.2)
			run(time.Minute, 1)

			before := windowHealth(st.get("m").Health, c.t.Unix(), 3600)
			if before.Ratio >= 0.98 {
				t.Fatalf("test did not create a low raw ratio: %+v", before)
			}
			checkClean("after warm-up")
			h := st.View("m", netdata.Snapshot{}).Health
			if h.WarmingUp {
				t.Fatalf("still warming up: %+v", h)
			}
			boot := st.View("m", netdata.Snapshot{}).Health.SinceBoot
			if !closeTo(boot.Ratio, da/(mh*1e6/lottery.TwoPow32), 1e-9) {
				t.Fatal("since-restart ratio must remain the miner's actual ratio")
			}

			// Sustained rejected shares outside warm-up still warn.
			run(70*time.Minute, 0.90)
			h = st.View("m", netdata.Snapshot{}).Health
			if h.Status != "warn" || !closeTo(h.H1.Ratio, 0.90, 1e-9) {
				t.Fatalf("sustained low credit did not warn: %+v", h)
			}
		})
	}
}
