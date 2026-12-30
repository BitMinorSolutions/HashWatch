package app

import (
	"math"
	"time"

	"github.com/hashwatch/hashwatch/internal/model"
)

const (
	paceWindowSec    = 3600
	paceMinWindowSec = 15 * 60
)

// computeRecentSharePace measures this miner's accepted shares over the last
// hour. WindowSec is the measured time, excluding reset intervals. A zero
// WindowSec means the since-boot fallback, which never reports lagging.
func computeRecentSharePace(snap *model.Snapshot, history []model.Sample, now time.Time) SharePace {
	base := computeSharePaceFromSnap(snap)
	if base.Status == "lagging" {
		base.Status = "on_pace"
	}
	if snap == nil || !snap.OK || base.Status == "offline" {
		return base
	}

	t := now.Unix()
	valid := func(v *float64) bool {
		return v != nil && !math.IsNaN(*v) && !math.IsInf(*v, 0) && *v >= 0
	}
	var samples []model.Sample
	for _, h := range history {
		if h.T >= t-paceWindowSec && h.T <= t {
			samples = append(samples, h)
		}
	}

	used := make([]bool, len(samples))
	var accepted float64
	var window int64
	prev := -1
	pendingReset := false

	// Older saved samples have no uptime. The current boot time still identifies
	// the latest restart across those samples.
	boot := snap.FetchedAt - snap.Uptime.Seconds
	canUseBoot := snap.FetchedAt > 0 && snap.Uptime.Seconds > 0

	for i := range samples {
		c := &samples[i]
		if i > 0 {
			p := &samples[i-1]
			if p.Uptime != nil && c.Uptime != nil {
				if *c.Uptime < *p.Uptime || (c.T > p.T && *c.Uptime > 0 && float64(*c.Uptime)+uptimeSlack < float64(c.T-p.T)) {
					pendingReset = true
				}
			} else if canUseBoot && p.T < boot-2 && c.T >= boot {
				pendingReset = true
			}
		}
		if !valid(c.Acc) {
			continue
		}
		if prev < 0 {
			prev = i
			pendingReset = false
			continue
		}
		p := &samples[prev]
		dt := c.T - p.T
		if dt <= 0 {
			continue
		}
		if !pendingReset && *c.Acc >= *p.Acc {
			accepted += *c.Acc - *p.Acc
			window += dt
			for j := prev; j <= i; j++ {
				used[j] = true
			}
		}
		prev = i
		pendingReset = false
	}
	if window < paceMinWindowSec {
		return base
	}

	var sum float64
	n := 0
	for i, h := range samples {
		if used[i] && valid(h.HHero) {
			sum += *h.HHero
			n++
		}
	}
	if n == 0 {
		return base
	}
	poolDiff := base.PoolDifficulty
	actual := accepted / (float64(window) / 60)
	expected := (sum / float64(n)) * 1e12 / (poolDiff * hashesPerDiff1) * 60
	status := "on_pace"
	if expected > 0 && actual < expected*paceLagRatio {
		status = "lagging"
	}
	return SharePace{
		ActualPerMin:   math.Round(actual*10) / 10,
		ExpectedPerMin: math.Round(expected*10) / 10,
		PoolDifficulty: poolDiff,
		Status:         status,
		WindowSec:      window,
	}
}
