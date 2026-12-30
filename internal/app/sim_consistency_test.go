package app

import (
	"math"
	"testing"
	"time"

	"github.com/hashwatch/hashwatch/internal/cgminer"
	"github.com/hashwatch/hashwatch/internal/sim"
)

func TestNano3SDemoConsistentTelemetry(t *testing.T) {
	m := sim.New()
	m.UseNano3SDemo()
	ln, err := m.Listen("127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	fetch := func() {
		snap := cgminer.Fetch(ln.Addr().String(), 3*time.Second)
		if !snap.OK {
			t.Fatalf("fetch failed: %v", snap.QueryErrors)
		}
		hottest := math.Inf(-1)
		for _, c := range snap.Chips.Temps {
			hottest = math.Max(hottest, c)
		}
		if snap.Temps.Max == nil || *snap.Temps.Max != hottest {
			t.Fatalf("summary max %v does not match chips %v", snap.Temps.Max, snap.Chips.Temps)
		}
		want := 67.0
		if m.ExtraHeat != 0 {
			want += float64(m.ExtraHeat)
		}
		if hottest != want {
			t.Fatalf("hottest chip = %v, want %v", hottest, want)
		}
		p := computeSharePaceFromSnap(snap)
		if p.PoolDifficulty != 8192 {
			t.Fatalf("pool difficulty = %v, want 8192", p.PoolDifficulty)
		}
		if math.Abs(p.ExpectedPerMin-8.5) > 0.3 || math.Abs(p.ActualPerMin-8.5) > 0.1 || p.Status != "on_pace" {
			t.Fatalf("unexpected pace: %+v", p)
		}
		total, _ := fnum(snap.Shares.TotalMH)
		credited, _ := fnum(snap.Shares.DiffAccepted)
		if r := credited / (total * 1e6 / hashesPerDiff1); math.Abs(r-0.999) > 1e-6 {
			t.Fatalf("credited ratio = %v, want 0.999", r)
		}
	}
	fetch()
	m.ExtraHeat = 25
	fetch()

	for _, c := range []struct{ ths, want float64 }{{5, 8.5}, {3.95, 6.7}} {
		if p := ComputeSharePace(1000, 7000, c.ths, 8192); p.ExpectedPerMin != c.want {
			t.Fatalf("%v TH/s: expected %v/min, got %v", c.ths, c.want, p.ExpectedPerMin)
		}
	}
}
