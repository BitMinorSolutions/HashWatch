package app

import (
	"math"
	"time"

	"github.com/hashwatch/hashwatch/internal/lottery"
	"github.com/hashwatch/hashwatch/internal/model"
)

// Daily counters that come from the miner's own running totals (summary
// "Total MH", "Accepted", "Best Share") instead of hashrate × poll interval.
//
// Every cgminer total resets to 0 when the miner reboots, so a drop in a
// counter (or the uptime going backwards) marks a new miner session, and the
// new counter value is work done since that reboot.

const (
	// maxWorkGap is the longest pause between two good polls whose counter
	// delta is still trusted. A longer pause (HashWatch off for days) is not
	// attributed, because the miner may have restarted more than once.
	maxWorkGap = 48 * 3600.0
	// maxPlausibleHs caps a counter delta at 30 TH/s, well above a Nano 3S
	// (about 6 TH/s), so a corrupt reading can't inflate the day's tickets.
	maxPlausibleHs = 30e12
	// uptimeSlack is how far the uptime may lag the wall clock between polls
	// before the miner is taken to have restarted.
	uptimeSlack = 30.0

	healthKeepSec   = 25 * 3600
	healthSampleSec = 30
	// Share health warns only when rejected and stale shares stayed above 2%
	// of submitted work for a full rolling hour. Never judged since boot.
	healthWarnLoss = 0.02
	healthFullHour  = 3600.0
	healthMinExpect = 1000.0 // difficulty-1 units of expected work
	healthMinSample = 10
	// healthRestartWarmup excludes the unsettled minutes after HashWatch or
	// the miner restarts from the hourly pool-credit check.
	healthRestartWarmup = 15 * 60
)

// HealthSample is one reading of the miner's work counters.
type HealthSample struct {
	T       int64   `json:"t"`
	MH      float64 `json:"mh"`
	DiffAcc float64 `json:"da"`
	DiffRej float64 `json:"dr,omitempty"`
	DiffStl float64 `json:"ds,omitempty"`
	Uptime  int64   `json:"up"`
	NewBoot bool    `json:"nb,omitempty"` // first reading of a new miner session
	// RestartExcluded means the interval ending here overlaps a restart warm-up.
	RestartExcluded bool    `json:"rx,omitempty"`
	Accepted        float64 `json:"-"`
}

func localMidnight(t time.Time) time.Time {
	return time.Date(t.Year(), t.Month(), t.Day(), 0, 0, 0, 0, t.Location())
}

// restartedSince reports whether the miner rebooted between the previous good
// poll and this one.
func restartedSince(ms *MinerStats, snap *model.Snapshot, gap float64) bool {
	if !ms.HaveGood {
		return false
	}
	up := snap.Uptime.Seconds
	if up > 0 && ms.LastUptime > 0 && float64(up)+uptimeSlack < float64(ms.LastUptime) {
		return true
	}
	if up > 0 && gap > 0 && float64(up)+uptimeSlack < gap {
		return true // uptime shorter than the pause: it rebooted during the pause
	}
	if mh, ok := fnum(snap.Shares.TotalMH); ok && ms.HaveTotalMH && mh < ms.LastTotalMH {
		return true
	}
	if acc, ok := fnum(snap.Shares.Accepted); ok && ms.HaveAccepted && acc < ms.LastAccepted {
		return true
	}
	return false
}

// addWork adds hashes to the day records, splitting proportionally by elapsed
// time across every local calendar day in the interval. It returns the part
// that landed on today. It only adds newly observed work; saved history is not migrated.
func (ms *MinerStats) addWork(from, to time.Time, hashes, netDiff float64) float64 {
	if hashes <= 0 || to.Before(from) {
		return 0
	}
	span := to.Sub(from).Seconds()
	mid := localMidnight(to)
	todayFrac := 1.0
	if from.Before(mid) && span > 0 {
		todayFrac = math.Max(0, math.Min(1, to.Sub(mid).Seconds()/span))
	}
	add := func(d *DayRec, h float64) {
		if h <= 0 {
			return
		}
		d.Hashes += h
		ms.TicketsAll += h
		if netDiff > 0 {
			lam := h / lottery.HashesPerBlock(netDiff)
			d.Expected += lam
			ms.ExpectedAll += lam
		}
	}
	today := ms.day(to.Format("2006-01-02"))
	todayH := hashes * todayFrac
	add(today, todayH)
	if todayFrac < 1 {
		start := from.In(to.Location())
		remaining := hashes - todayH
		for start.Before(mid) {
			next := time.Date(start.Year(), start.Month(), start.Day(), 0, 0, 0, 0, to.Location()).AddDate(0, 0, 1)
			next = localMidnight(next)
			if next.After(mid) {
				next = mid
			}
			if !next.After(start) {
				// Defensive fallback for unusual clock transitions.
				next = mid
			}
			part := remaining
			if next.Before(mid) {
				part = math.Min(remaining, hashes*next.Sub(start).Seconds()/span)
			}
			remaining -= part
			date := start.Format("2006-01-02")
			if part > 0 && !ms.isEstimatedGapDay(date) {
				add(ms.pastDay(date), part)
			}
			start = next
		}
	}
	return todayH
}

// isEstimatedGapDay reports whether the one-time lifetime estimate already
// covers this day. Estimated days had no recorded hashes or shares when seeded.
func (ms *MinerStats) isEstimatedGapDay(date string) bool {
	if ms.EstimatedDays <= 0 || ms.EstimatedHashes <= 0 {
		return false
	}
	known := false
	for _, g := range knownGapDays {
		if g == date {
			known = true
			break
		}
	}
	if !known {
		return false
	}
	for _, d := range ms.Days {
		if d.Date == date && (d.Hashes > 0 || d.Shares > 0) {
			return false
		}
	}
	return true
}

// pastDay returns an existing daily record or inserts a new one in date order.
func (ms *MinerStats) pastDay(date string) *DayRec {
	for i := range ms.Days {
		if ms.Days[i].Date == date {
			return &ms.Days[i]
		}
		if ms.Days[i].Date > date {
			ms.Days = append(ms.Days, DayRec{})
			copy(ms.Days[i+1:], ms.Days[i:])
			ms.Days[i] = DayRec{Date: date, SeparateOnline: true}
			if len(ms.Days) > daysKept {
				ms.Days = ms.Days[1:]
				i--
			}
			if i < 0 {
				// The inserted day is older than the retained daily history.
				// Count it without retaining an extra daily record.
				return &DayRec{Date: date}
			}
			return &ms.Days[i]
		}
	}
	return ms.day(date)
}

// countWork updates tickets from the Total MH counter. Online time is counted separately.
// gap is the seconds since the previous poll (good or not); goodGap the
// seconds since the previous good poll.
func (s *Stats) countWork(ms *MinerStats, snap *model.Snapshot, now time.Time, goodGap float64, restarted bool, netDiff float64) {
	mh, haveMH := fnum(snap.Shares.TotalMH)
	if haveMH {
		var hashes float64
		var from = now
		switch {
		case restarted:
			// New session: everything the counter shows was done since the reboot.
			up := float64(snap.Uptime.Seconds)
			if up <= 0 {
				up = goodGap
			}
			from = now.Add(-time.Duration(up * float64(time.Second)))
			if ms.HaveGood && ms.LastGoodPoll > 0 && from.Unix() < ms.LastGoodPoll {
				from = time.Unix(ms.LastGoodPoll, 0).In(now.Location())
			}
			if !ms.HaveGood {
				// HashWatch started after the reboot: only count work since midnight
				// at most, never the whole session.
				from = now.Add(-time.Duration(up * float64(time.Second)))
			}
			hashes = mh * 1e6
		case ms.HaveTotalMH && ms.HaveGood && goodGap > 0 && goodGap <= maxWorkGap:
			from = time.Unix(ms.LastGoodPoll, 0).In(now.Location())
			hashes = (mh - ms.LastTotalMH) * 1e6
			if hashes > 0 {
				ms.LastRateHs = hashes / goodGap
			}
		case !ms.HaveGood:
			hashes = 0 // first good poll: start tracking here
		}
		if span := now.Sub(from).Seconds(); span > 0 && hashes > maxPlausibleHs*span {
			hashes = maxPlausibleHs * span
		}
		if hashes > 0 {
			ms.addWork(from, now, hashes, netDiff)
		}
		ms.LastTotalMH, ms.HaveTotalMH = mh, true
		return
	}
	// No Total MH from this miner: fall back to hashrate × time, but only for
	// short polls, and never swap in a shorter averaging window when the
	// 5-minute rate reads 0 (that counted stale rates while the miner was idle).
	if goodGap <= 0 || goodGap > maxGap {
		return
	}
	var h float64
	if snap.Hashrate.THs5m != nil {
		h = math.Max(0, *snap.Hashrate.THs5m) * 1e12
	} else {
		h = hashrateHs(snap)
	}
	if h > 0 {
		ms.addWork(now.Add(-time.Duration(goodGap*float64(time.Second))), now, h*goodGap, netDiff)
	}
}

// countDowntime adds the offline seconds in (prev, now] to today's record.
func (ms *MinerStats) countDowntime(prev, now time.Time, offline float64) {
	if offline <= 0 {
		return
	}
	span := now.Sub(prev).Seconds()
	if span <= 0 {
		return
	}
	if offline > span {
		offline = span
	}
	mid := localMidnight(now)
	if prev.Before(mid) {
		// Offline time is assumed spread evenly over the pause; keep today's part.
		offline *= math.Max(0, math.Min(1, now.Sub(mid).Seconds()/span))
	}
	if offline <= 0 {
		return
	}
	ms.day(now.Format("2006-01-02")).OfflineSec += offline
}

// trackDowntime records downtime. Unreachable polls start an outage; it is
// settled on the next good poll:
//   - miner rebooted: offline ≈ outage − uptime since the reboot
//   - Total MH kept growing at a normal rate: the miner kept hashing, so the
//     outage was only HashWatch's connection and is not downtime
//   - otherwise: the whole outage is downtime
func (ms *MinerStats) trackDowntime(snap *model.Snapshot, now time.Time, restarted bool) {
	ok := snap != nil && snap.OK
	if !ok {
		if ms.OutageFrom == 0 && ms.LastPollAt > 0 {
			ms.OutageFrom = ms.LastPollAt
			ms.OutageMH, ms.OutageHaveMH = ms.LastTotalMH, ms.HaveTotalMH
		}
	} else if ms.OutageFrom > 0 {
		from := time.Unix(ms.OutageFrom, 0).In(now.Location())
		gap := now.Sub(from).Seconds()
		down := 0.0
		if gap > 0 && gap <= maxWorkGap {
			mh, haveMH := fnum(snap.Shares.TotalMH)
			switch {
			case restarted:
				down = gap - float64(snap.Uptime.Seconds)
			case haveMH && ms.OutageHaveMH && mh >= ms.OutageMH && (mh-ms.OutageMH)*1e6 >= 0.25*ms.rateHint()*gap:
				down = 0
			default:
				down = gap
			}
		}
		ms.countDowntime(from, now, down)
		ms.OutageFrom = 0
	}
	ms.LastPollAt = now.Unix()
	ms.LastPollOK = ok
}

// rateHint is the hashrate (H/s) to compare an outage's work against.
func (ms *MinerStats) rateHint() float64 {
	if ms.LastRateHs > 0 {
		return ms.LastRateHs
	}
	return 1e12 // 1 TH/s floor when nothing is known yet
}

// settleOpenOutage adds an outage that is still going on at time now.
func (ms *MinerStats) openOutageSec(now time.Time) float64 {
	if ms.OutageFrom == 0 {
		return 0
	}
	from := time.Unix(ms.OutageFrom, 0).In(now.Location())
	sec := now.Sub(from).Seconds()
	mid := localMidnight(now)
	if from.Before(mid) {
		sec = now.Sub(mid).Seconds()
	}
	return math.Max(0, sec)
}

// sampleHealth keeps up to 25 h of work-counter readings for rolling windows.
func (ms *MinerStats) sampleHealth(snap *model.Snapshot, now time.Time, restarted bool) {
	mh, ok1 := fnum(snap.Shares.TotalMH)
	da, ok2 := fnum(snap.Shares.DiffAccepted)
	if !ok1 || !ok2 {
		return
	}
	if n := len(ms.Health); n > 0 && !restarted && !ms.HealthWarmPending && now.Unix()-ms.Health[n-1].T < healthSampleSec {
		return
	}
	dr, _ := fnum(snap.Shares.DiffRejected)
	ds, _ := fnum(snap.Shares.DiffStale)
	excluded := ms.HealthWarmPending
	if ms.HealthWarmUntil > 0 && len(ms.Health) > 0 {
		prev := ms.Health[len(ms.Health)-1]
		// Exclude any interval that starts before the warm-up ended.
		if prev.T < ms.HealthWarmUntil && now.Unix() > prev.T {
			excluded = true
		}
	}
	ms.HealthWarmPending = false
	ms.Health = append(ms.Health, HealthSample{T: now.Unix(), MH: mh, DiffAcc: da, DiffRej: dr, DiffStl: ds,
		Uptime: snap.Uptime.Seconds, NewBoot: restarted, RestartExcluded: excluded})
	cut := now.Unix() - healthKeepSec
	i := 0
	for i < len(ms.Health)-1 && ms.Health[i+1].T < cut {
		i++
	}
	if i > 0 {
		ms.Health = append([]HealthSample(nil), ms.Health[i:]...)
	}
}

// HealthWindow compares credited work with the work the miner reports doing.
type HealthWindow struct {
	Credited float64 `json:"credited_diff"` // Difficulty Accepted in the window
	Rejected float64 `json:"rejected_diff"`
	Stale    float64 `json:"stale_diff"`
	Expected float64 `json:"expected_diff"` // Total MH delta / 2^32, in difficulty-1 units
	Ratio    float64 `json:"ratio"`         // credited / expected (0 when expected is 0)
	SpanSec  float64 `json:"span_sec"`
	Samples  int     `json:"samples"`
	FullAt   int64   `json:"full_at,omitempty"` // when this rolling window will hold its full length
	Complete *bool   `json:"complete,omitempty"`
}

// ShareHealth is the pool-credit check for one miner.
type ShareHealth struct {
	Available    bool         `json:"available"`
	WarmingUp    bool         `json:"warming_up,omitempty"`
	DiffAccepted float64      `json:"diff_accepted"`
	DiffRejected float64      `json:"diff_rejected"`
	DiffStale    float64      `json:"diff_stale"`
	SinceBoot    HealthWindow `json:"since_boot"`
	H1           HealthWindow `json:"h1"`
	H24          HealthWindow `json:"h24"`
	Status       string       `json:"status"` // ok | warn | unknown
}

// OddsEarned is the chance earned by the hashes done so far today.
type OddsEarned struct {
	HashesToday   float64 `json:"hashes_today"`
	ExpectedToday float64 `json:"expected_today"` // λ, expected blocks
	ChanceToday   float64 `json:"chance_today"`   // 1 − e^(−λ)
	OneIn         float64 `json:"one_in"`         // "1 in N"
}

// DowntimeToday is today's offline time and the hashes it likely cost.
type DowntimeToday struct {
	OfflineSec   float64 `json:"offline_sec"`
	MissedHashes float64 `json:"missed_hashes"`
	AvgHs        float64 `json:"avg_hs"` // the miner's average hashrate today, H/s
}

func ratio(w *HealthWindow) {
	if w.Expected > 0 {
		w.Ratio = w.Credited / w.Expected
	}
}

func windowHealth(samples []HealthSample, now int64, window int64) HealthWindow {
	return calculateHealthWindow(samples, now, window, false)
}

func hourlyHealthWindow(samples []HealthSample, now int64, window int64) HealthWindow {
	return calculateHealthWindow(samples, now, window, true)
}

func calculateHealthWindow(samples []HealthSample, now int64, window int64, excludeRestarts bool) HealthWindow {
	var w HealthWindow
	cut := now - window
	start := -1
	for i, s := range samples {
		if s.T >= cut {
			start = i
			break
		}
	}
	if start < 0 {
		return w
	}
	if start > 0 && !samples[start].NewBoot {
		start-- // include the last reading before the window
	}
	first := samples[start].T
	if first < cut {
		first = cut
	}
	var excludedSec float64
	anyExcluded := false
	for i := start + 1; i < len(samples); i++ {
		p, c := samples[i-1], samples[i]
		if excludeRestarts && c.RestartExcluded {
			anyExcluded = true
			excludedSec += float64(c.T - p.T)
			continue
		}
		w.Samples++
		if c.NewBoot || c.MH < p.MH || c.DiffAcc < p.DiffAcc {
			// New session: the counters are work since the reboot.
			w.Credited += c.DiffAcc
			w.Rejected += c.DiffRej
			w.Stale += c.DiffStl
			w.Expected += c.MH * 1e6 / lottery.TwoPow32
			continue
		}
		w.Credited += c.DiffAcc - p.DiffAcc
		w.Rejected += math.Max(0, c.DiffRej-p.DiffRej)
		w.Stale += math.Max(0, c.DiffStl-p.DiffStl)
		w.Expected += (c.MH - p.MH) * 1e6 / lottery.TwoPow32
	}
	if len(samples) > start {
		w.SpanSec = float64(samples[len(samples)-1].T - samples[start].T)
		if anyExcluded {
			w.SpanSec = math.Max(0, w.SpanSec-excludedSec)
		}
	}
	ratio(&w)
	return w
}

// healthView builds the share health for one miner. Warn needs a full 1h
// window (history reaching back a full hour) whose rejected+stale rate is
// above 2% of submitted work, and above 2% in each half of that hour, so a
// short burst or a recent recovery does not warn.
func healthView(ms *MinerStats, now time.Time) ShareHealth {
	var h ShareHealth
	h.Status = "unknown"
	n := len(ms.Health)
	if n == 0 {
		return h
	}
	last := ms.Health[n-1]
	h.Available = true
	h.DiffAccepted, h.DiffRejected, h.DiffStale = last.DiffAcc, last.DiffRej, last.DiffStl
	h.SinceBoot = HealthWindow{Credited: last.DiffAcc, Rejected: last.DiffRej, Stale: last.DiffStl,
		Expected: last.MH * 1e6 / lottery.TwoPow32, SpanSec: float64(last.Uptime), Samples: 1}
	ratio(&h.SinceBoot)
	h.H1 = hourlyHealthWindow(ms.Health, now.Unix(), 3600)
	h.H24 = windowHealth(ms.Health, now.Unix(), 24*3600)
	// Same gate as healthWarn1h: history must reach back the full window.
	h.WarmingUp = ms.healthLoadedRestart || (ms.HealthWarmUntil > 0 && now.Unix() < ms.HealthWarmUntil)
	setHealthCoverage(&h.H1, hourlyHealthStart(ms.Health), now.Unix(), 3600)
	if h.WarmingUp {
		complete := false
		h.H1.Complete = &complete
		h.H1.FullAt = 0
	}
	setHealthCoverage(&h.H24, ms.Health[0].T, now.Unix(), 24*3600)
	if h.H1.Expected > 0 || h.SinceBoot.Expected > 0 {
		h.Status = "ok"
	}
	if !h.WarmingUp && healthWarn1h(ms.Health, now.Unix(), h.H1) {
		h.Status = "warn"
	}
	return h
}

// hourlyHealthStart is the beginning of usable hourly history. If monitoring
// began during a miner boot, usable history starts after that warm-up.
func hourlyHealthStart(samples []HealthSample) int64 {
	first := samples[0].T
	for i := 1; i < len(samples); i++ {
		if !samples[i].RestartExcluded {
			return first
		}
		first = samples[i].T
	}
	return first
}

func healthLossHigh(w HealthWindow) bool {
	lost := w.Rejected + w.Stale
	submitted := w.Credited + lost // Difficulty Rejected excludes stale shares.
	return submitted > 0 && lost/submitted > healthWarnLoss
}

func healthWarn1h(samples []HealthSample, now int64, h1 HealthWindow) bool {
	if len(samples) == 0 || hourlyHealthStart(samples) > now-int64(healthFullHour) {
		return false // less than a full hour of history
	}
	if h1.Samples < healthMinSample || h1.Expected < healthMinExpect || !healthLossHigh(h1) {
		return false
	}
	// Sustained: both halves of the hour are above the threshold too.
	mid := now - 1800
	k := len(samples)
	for i, s := range samples {
		if s.T > mid {
			k = i + 1 // include the first reading after the midpoint
			break
		}
	}
	if k > len(samples) {
		k = len(samples)
	}
	earlier := hourlyHealthWindow(samples[:k], mid, 1800)
	later := hourlyHealthWindow(samples, now, 1800)
	for _, w := range []HealthWindow{earlier, later} {
		if w.Expected <= 0 || !healthLossHigh(w) {
			return false
		}
	}
	return true
}
