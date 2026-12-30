package app

import (
	"encoding/json"
	"os"
	"reflect"
	"testing"
	"time"

	"github.com/hashwatch/hashwatch/internal/lottery"
	"github.com/hashwatch/hashwatch/internal/netdata"
)

func TestHashGapsSplitAcrossEveryDay(t *testing.T) {
	ny, err := time.LoadLocation("America/New_York")
	if err != nil {
		t.Fatal(err)
	}
	at := func(month time.Month, day, hour int) time.Time {
		return time.Date(2027, month, day, hour, 0, 0, 0, ny)
	}
	for _, tc := range []struct {
		name     string
		from, to time.Time
		hours    map[string]float64
		reload   bool
	}{
		{"0 midnights", at(1, 10, 10), at(1, 10, 16), map[string]float64{"2027-01-10": 6}, false},
		{"1 midnight", at(1, 10, 22), at(1, 11, 4), map[string]float64{"2027-01-10": 2, "2027-01-11": 4}, true},
		{"2 midnights", at(1, 10, 22), at(1, 12, 4), map[string]float64{"2027-01-10": 2, "2027-01-11": 24, "2027-01-12": 4}, true},
		{"2 midnights without reload", at(1, 10, 22), at(1, 12, 4), map[string]float64{"2027-01-10": 2, "2027-01-11": 24, "2027-01-12": 4}, false},
		{"exactly 48 hours", at(1, 10, 12), at(1, 12, 12), map[string]float64{"2027-01-10": 12, "2027-01-11": 24, "2027-01-12": 12}, true},
		{"DST spring forward", at(3, 13, 22), at(3, 15, 4), map[string]float64{"2027-03-13": 2, "2027-03-14": 23, "2027-03-15": 4}, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			st, c := newStats(t, tc.from)
			ms := st.get("m")
			ms.FirstSeen = time.Date(2026, 11, 21, 12, 0, 0, 0, ny).Unix()
			ms.SharesAllSeeded = true
			ms.EstimatedDays = 19
			ms.EstimatedHashes = 19 * 4.32e17
			ms.TicketsAll = 1e17
			ms.Days = []DayRec{
				{Date: "2026-11-21", Hashes: 1e17, OnlineSec: 20000, SeparateOnline: true},
			}
			savedEarlier := ms.Days[0]

			st.Observe("m", "Nano", reading(1e6, 1e9, 100, 100000))
			if tc.reload {
				st.Save()
				next := NewStats(st.dir)
				next.Now, next.Net = st.Now, st.Net
				st = next
			}
			secs := tc.to.Sub(tc.from).Seconds()
			total := 5e12 * secs
			c.t = tc.to
			st.Observe("m", "Nano", reading(1e6, 1e9+total/1e6, 150, 100000+int64(secs)))

			check := func() {
				t.Helper()
				ms := st.get("m")
				if !closeTo(ms.TicketsAll, 1e17+total, 1e4) {
					t.Fatalf("recorded hashes %.0f, want %.0f", ms.TicketsAll, 1e17+total)
				}
				var sum, expected float64
				got := map[string]float64{}
				for i, d := range ms.Days {
					if i > 0 && ms.Days[i-1].Date >= d.Date {
						t.Fatalf("days not strictly chronological: %+v", ms.Days)
					}
					got[d.Date] += d.Hashes
					sum += d.Hashes
					expected += d.Expected
				}
				if !closeTo(sum, ms.TicketsAll, 1e4) {
					t.Fatalf("daily hashes %.0f != lifetime recorded %.0f", sum, ms.TicketsAll)
				}
				wantExpected := total / lottery.HashesPerBlock(testDiff)
				if !closeTo(expected, wantExpected, wantExpected*1e-9) || !closeTo(ms.ExpectedAll, wantExpected, wantExpected*1e-9) {
					t.Fatalf("expected blocks daily %g total %g want %g", expected, ms.ExpectedAll, wantExpected)
				}
				for date, hours := range tc.hours {
					if want := 5e12 * hours * 3600; !closeTo(got[date], want, 1e4) {
						t.Errorf("%s hashes %.0f, want %.0f", date, got[date], want)
					}
				}
				if len(ms.Days) != len(tc.hours)+1 {
					t.Errorf("got %d daily records, want %d: %+v", len(ms.Days), len(tc.hours)+1, ms.Days)
				}
				if !reflect.DeepEqual(ms.Days[0], savedEarlier) {
					t.Errorf("saved history changed: %+v", ms.Days[0])
				}
				v := st.View("m", netdata.Snapshot{})
				if v.Today.Date != tc.to.Format("2006-01-02") || v.Today.Shares != 50 {
					t.Errorf("today's shares went to the wrong day: %+v", v.Today)
				}
				if v.EstimatedDays != 19 || v.EstimatedHashes != 19*4.32e17 {
					t.Errorf("estimate changed: %d days %.0f hashes", v.EstimatedDays, v.EstimatedHashes)
				}
				if v.LifetimeHashes != ms.TicketsAll+ms.EstimatedHashes ||
					v.LifetimeShares != v.LifetimeHashes/(8192*4294967296.0) {
					t.Errorf("lifetime totals disagree: %+v", v)
				}
			}
			check()
			st.Save()
			next := NewStats(st.dir)
			next.Now, next.Net = st.Now, st.Net
			st = next
			check()

			// The same counter reading after reload adds nothing.
			c.t = c.t.Add(5 * time.Second)
			st.Observe("m", "Nano", reading(1e6, 1e9+total/1e6, 150, 100000+int64(secs)+5))
			check()
		})
	}
}

func TestHashGapDoesNotAddAlreadyEstimatedDays(t *testing.T) {
	loc := time.UTC
	st, c := newStats(t, time.Date(2026, 12, 26, 22, 0, 0, 0, loc))
	ms := st.get("m")
	ms.FirstSeen = time.Date(2026, 12, 25, 0, 0, 0, 0, loc).Unix()
	ms.Days = []DayRec{{Date: "2026-12-25", Hashes: 1e17, SeparateOnline: true}}
	ms.TicketsAll = 1e17
	// Saved estimate covers Dec 26. Dec 27 is the current day below.
	c.t = time.Date(2026, 12, 27, 4, 0, 0, 0, loc)
	ms.seedSharesAll(c.t)
	if ms.EstimatedDays != 1 {
		t.Fatalf("estimated days %d, want 1", ms.EstimatedDays)
	}
	estimate := ms.EstimatedHashes
	st.Save()
	before, err := os.ReadFile(st.file("m"))
	if err != nil {
		t.Fatal(err)
	}

	ms = st.get("m")
	from := time.Date(2026, 12, 25, 22, 0, 0, 0, loc)
	const rate = 5e12
	ms.addWork(from, c.t, rate*c.t.Sub(from).Seconds(), testDiff)

	// Only Dec 25 (2h) and Dec 27 (4h) are newly recorded.
	want := 1e17 + rate*6*3600
	if ms.TicketsAll != want || ms.EstimatedHashes != estimate {
		t.Fatalf("recorded %.0f estimate %.0f, want %.0f and %.0f", ms.TicketsAll, ms.EstimatedHashes, want, estimate)
	}
	for _, d := range ms.Days {
		if d.Date == "2026-12-26" && d.Hashes != 0 {
			t.Fatalf("estimated day also received recorded hashes: %+v", d)
		}
	}
	var saved MinerStats
	if err := json.Unmarshal(before, &saved); err != nil {
		t.Fatal(err)
	}
	st.Save()
	v := NewStats(st.dir).View("m", netdata.Snapshot{})
	if v.EstimatedHashes != saved.EstimatedHashes || v.LifetimeHashes != want+saved.EstimatedHashes {
		t.Fatalf("unexpected totals after reload: %+v", v)
	}
}
