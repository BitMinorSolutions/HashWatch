package app

import (
	"math"
	"strings"
	"time"

	"github.com/hashwatch/hashwatch/internal/model"
)

const (
	defaultEstHashrateHs = 5e12   // 5 TH/s fallback for gap-day estimation
	defaultEstPoolDiff   = 8192.0 // pool share difficulty (1 share ≈ 35.18T hashes)
	hashesPerDiff1       = 4294967296.0
	paceMinUptimeSec     = 300 // 5-minute warmup before flagging lagging pace
	paceLagRatio         = 0.85
)

// knownGapDays are the 19 calendar days (Dec 4–14 and Dec 19–26, 2026) when
// HashWatch was offline due to Pi outages / pool-change restarts while the
// miners kept hashing.
var knownGapDays = []string{
	"2026-12-04", "2026-12-05", "2026-12-06", "2026-12-07", "2026-12-08",
	"2026-12-09", "2026-12-10", "2026-12-11", "2026-12-12", "2026-12-13",
	"2026-12-14",
	"2026-12-19", "2026-12-20", "2026-12-21", "2026-12-22", "2026-12-23",
	"2026-12-24", "2026-12-25", "2026-12-26",
}

// earliestDate returns the earliest local YYYY-MM-DD date this miner was seen.
func (ms *MinerStats) earliestDate(loc *time.Location) string {
	if loc == nil {
		loc = time.Local
	}
	earliest := ""
	if ms.FirstSeen > 0 {
		earliest = time.Unix(ms.FirstSeen, 0).In(loc).Format("2006-01-02")
	}
	for _, d := range ms.Days {
		if d.Date != "" && (earliest == "" || d.Date < earliest) {
			earliest = d.Date
		}
	}
	return earliest
}

// seedSharesAll performs a one-time additive migration to populate SharesAll
// from stored daily shares plus estimated work for any unrecorded days in
// knownGapDays (Dec 4–14 and Dec 19–26, 2026). Existing TicketsAll and Days
// are never overwritten or deleted.
func (ms *MinerStats) seedSharesAll(now time.Time) {
	if ms == nil || ms.SharesAllSeeded {
		return
	}
	if ms.FirstSeen == 0 && len(ms.Days) == 0 {
		return
	}
	if now.IsZero() {
		now = time.Now()
	}

	var recordedShares int64
	var sumHashes, sumOnline float64
	recordedDay := make(map[string]bool, len(ms.Days))
	for _, d := range ms.Days {
		if d.Shares > 0 {
			recordedShares += d.Shares
		}
		if d.Hashes > 0 || d.Shares > 0 {
			recordedDay[d.Date] = true
		}
		if d.OnlineSec >= 3600 && d.Hashes > 0 {
			sumHashes += d.Hashes
			sumOnline += d.OnlineSec
		}
	}

	avgHs := defaultEstHashrateHs
	if sumOnline > 0 {
		if r := sumHashes / sumOnline; r >= 0.5e12 && r <= 30e12 {
			avgHs = r
		}
	}

	earliest := ms.earliestDate(now.Location())
	today := now.Format("2006-01-02")
	gapCount := 0
	if earliest != "" && earliest <= knownGapDays[len(knownGapDays)-1] {
		for _, g := range knownGapDays {
			if g < earliest || g >= today {
				continue
			}
			if !recordedDay[g] {
				gapCount++
			}
		}
	}

	estHashes := float64(gapCount) * avgHs * 86400.0
	estShares := int64(math.Round(estHashes / (defaultEstPoolDiff * hashesPerDiff1)))

	ms.EstimatedDays = gapCount
	ms.EstimatedHashes = estHashes
	ms.EstimatedShares = estShares
	ms.SharesAll = recordedShares + estShares
	ms.SharesAllSeeded = true
}

// SharePace compares actual accepted shares/min against the expected rate
// from hashrate and pool work difficulty. The live API uses the last hour.
type SharePace struct {
	ActualPerMin   float64 `json:"actual_per_min"`
	ExpectedPerMin float64 `json:"expected_per_min"`
	PoolDifficulty float64 `json:"pool_difficulty"`
	Status         string  `json:"status"`     // "on_pace" | "lagging" | "offline"
	WindowSec      int64   `json:"window_sec"` // measured last-hour time; 0 when using since-boot data
}

// ComputeSharePace computes actual and expected share submission rates (per minute).
func ComputeSharePace(accepted float64, uptimeSec int64, liveTHs, poolDiff float64) SharePace {
	if poolDiff <= 0 {
		poolDiff = defaultEstPoolDiff
	}
	var actual, expected float64
	if uptimeSec > 0 && accepted >= 0 {
		actual = accepted / (float64(uptimeSec) / 60.0)
	}
	if liveTHs > 0 {
		expected = (liveTHs * 1e12) / (poolDiff * hashesPerDiff1) * 60.0
	}
	status := "on_pace"
	switch {
	case liveTHs <= 0:
		status = "offline"
	case expected > 0 && uptimeSec >= paceMinUptimeSec && actual < expected*paceLagRatio:
		status = "lagging"
	}
	return SharePace{
		ActualPerMin:   math.Round(actual*10) / 10,
		ExpectedPerMin: math.Round(expected*10) / 10,
		PoolDifficulty: poolDiff,
		Status:         status,
	}
}

func computeSharePaceFromSnap(snap *model.Snapshot) SharePace {
	if snap == nil || !snap.OK {
		return SharePace{PoolDifficulty: defaultEstPoolDiff, Status: "offline"}
	}
	acc, _ := fnum(snap.Shares.Accepted)
	var liveTHs float64
	if p := snap.Hashrate.LiveTHs(); p != nil && *p > 0 {
		liveTHs = *p
	} else if p := snap.Hashrate.THs5m; p != nil && *p > 0 {
		liveTHs = *p
	}
	poolDiff := defaultEstPoolDiff
	var active *model.Pool
	for i := range snap.Pools {
		if snap.Pools[i].StratumActive {
			active = &snap.Pools[i]
			break
		}
	}
	if active == nil {
		for i := range snap.Pools {
			if strings.EqualFold(snap.Pools[i].Status, "alive") {
				active = &snap.Pools[i]
				break
			}
		}
	}
	if active != nil {
		if active.WorkDifficulty != nil && *active.WorkDifficulty > 0 {
			poolDiff = *active.WorkDifficulty
		} else if active.Difficulty != nil && *active.Difficulty > 0 {
			poolDiff = *active.Difficulty
		}
	}
	return ComputeSharePace(acc, snap.Uptime.Seconds, liveTHs, poolDiff)
}

// NormalizeTempUnit validates a temperature unit preference ("c" or "f").
func NormalizeTempUnit(s string) (string, bool) {
	switch strings.ToLower(strings.TrimSpace(s)) {
	case "", "c":
		return "c", true
	case "f":
		return "f", true
	default:
		return "", false
	}
}
