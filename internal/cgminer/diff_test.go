package cgminer

import (
	"testing"

	"github.com/hashwatch/hashwatch/internal/model"
)

// The Nano 3S reports Difficulty Accepted / Rejected / Stale in summary and
// pools, and Diff1 Shares per pool.
func TestDifficultyTotalsParsed(t *testing.T) {
	r := liveReplies(t)
	s := &model.Snapshot{}
	Build(s, r["summary"], r["version"], r["pools"], r["devs"], r["estats"])
	chk := func(name string, p *float64, want float64) {
		if p == nil || *p != want {
			t.Errorf("%s = %v, want %v", name, p, want)
		}
	}
	chk("summary diff accepted", s.Shares.DiffAccepted, 3828093)
	chk("summary diff rejected", s.Shares.DiffRejected, 21349)
	chk("summary diff stale", s.Shares.DiffStale, 0)
	if len(s.Pools) == 0 {
		t.Fatal("no pools")
	}
	chk("pool0 diff accepted", s.Pools[0].DiffAccepted, 3828093)
	chk("pool0 diff rejected", s.Pools[0].DiffRejected, 21349)
	chk("pool0 diff stale", s.Pools[0].DiffStale, 0)
	chk("pool0 diff1 shares", s.Pools[0].Diff1Shares, 3832614)
}
