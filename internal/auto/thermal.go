package auto

import (
	"math"
	"time"
)

// Thermal shutoff (owner-approved spec, 2026-11-30). Per miner, on the hottest
// chip temperature:
//
//  1. at or above ThrottleC for Hold of consecutive valid readings: work mode Low
//  2. at or above StandbyC for Hold of consecutive valid readings: standby
//  3. at or above InstantC on any single valid reading: standby at once
//
// There is no automatic resume. Everything here is pure (time is passed in);
// the app sends the commands.

// Thermal defaults and the ranges the owner may set them within.
const (
	ThermalThrottleDefault = 80.0
	ThermalStandbyDefault  = 85.0
	ThermalInstantDefault  = 88.0
	ThermalHold            = 30 * time.Second

	ThrottleMinC, ThrottleMaxC = 70.0, 85.0
	StandbyMinC, StandbyMaxC   = 75.0, 88.0
	InstantMinC, InstantMaxC   = 80.0, 90.0

	// A reading outside (TempMinValid, TempMaxValid] is a missing or broken
	// sensor (-273 °C, 0, or an absurd value) and is ignored.
	TempMinValid = 0.0
	TempMaxValid = 150.0

	// ThermalMaxGap: if no valid reading arrives for this long (offline, a
	// dead sensor), the hot run can't be called continuous and starts over.
	ThermalMaxGap = 90 * time.Second
)

// ThermalCfg holds the effective thresholds.
type ThermalCfg struct {
	ThrottleC, StandbyC, InstantC float64
	Hold                          time.Duration
}

func clampF(v, lo, hi float64) float64 { return math.Max(lo, math.Min(hi, v)) }

// ClampThermal applies defaults (0 = default), rounds to whole degrees, keeps
// each threshold in its safe range and enforces throttle < standby <= instant.
func ClampThermal(throttle, standby, instant float64) ThermalCfg {
	def := func(v, d float64) float64 {
		if v == 0 || math.IsNaN(v) || math.IsInf(v, 0) {
			return d
		}
		return math.Round(v)
	}
	t := clampF(def(throttle, ThermalThrottleDefault), ThrottleMinC, ThrottleMaxC)
	s := clampF(def(standby, ThermalStandbyDefault), StandbyMinC, StandbyMaxC)
	i := clampF(def(instant, ThermalInstantDefault), InstantMinC, InstantMaxC)
	if s <= t {
		s = t + 1 // t <= 85, so s <= 86: still inside 75-88
	}
	if i < s {
		i = s // s <= 88, so i <= 88: still inside 80-90
	}
	return ThermalCfg{ThrottleC: t, StandbyC: s, InstantC: i, Hold: ThermalHold}
}

// DefaultThermal is the approved default.
func DefaultThermal() ThermalCfg { return ClampThermal(0, 0, 0) }

// ValidTemp reports whether a chip reading is usable.
func ValidTemp(v float64) bool {
	return !math.IsNaN(v) && v > TempMinValid && v <= TempMaxValid
}

// HottestChip is the hottest valid reading among TMax / MTmax and the
// per-chip PVT_T values. ok is false when none is valid.
func HottestChip(tmax *float64, chips []float64) (float64, bool) {
	best, ok := 0.0, false
	if tmax != nil && ValidTemp(*tmax) {
		best, ok = *tmax, true
	}
	for _, c := range chips {
		if ValidTemp(c) && (!ok || c > best) {
			best, ok = c, true
		}
	}
	return best, ok
}

// ThermalAction is what the thermal watcher wants done after a reading.
type ThermalAction int

const (
	ThermalNone ThermalAction = iota
	ThermalThrottle
	ThermalStandby
)

// ThermalWatch tracks one miner's hot runs. Throttled / Stopped are set by the
// app once the command has actually been sent (or given up on).
type ThermalWatch struct {
	throttleSince time.Time // first valid reading of the current run at/above ThrottleC
	standbySince  time.Time // ... at/above StandbyC
	lastValid     time.Time
	Throttled     bool // already at Low because of heat (don't throttle again)
	Stopped       bool // standby sent or given up on: nothing more until Resume
	NoThrottle    bool // throttling failed; don't keep retrying it (standby still can)
}

// Reset forgets every timer and flag (Resume).
func (w *ThermalWatch) Reset() { *w = ThermalWatch{} }

// Step feeds one reading. valid=false (no reading, offline, broken sensor)
// never triggers anything and never resets a running timer. A run is
// measured over consecutive valid readings, so it only ends on a valid
// reading below the threshold, or when valid readings stop for ThermalMaxGap.
func (w *ThermalWatch) Step(cfg ThermalCfg, now time.Time, temp float64, valid bool) (ThermalAction, string) {
	if !valid || !ValidTemp(temp) {
		return ThermalNone, ""
	}
	if !w.lastValid.IsZero() && now.Sub(w.lastValid) > ThermalMaxGap {
		w.throttleSince, w.standbySince = time.Time{}, time.Time{}
	}
	w.lastValid = now
	if temp >= cfg.ThrottleC {
		if w.throttleSince.IsZero() {
			w.throttleSince = now
		}
	} else {
		w.throttleSince = time.Time{}
		if temp < cfg.ThrottleC-5 {
			w.NoThrottle = false // cooled well down: a later hot run may try Low again
		}
	}
	if temp >= cfg.StandbyC {
		if w.standbySince.IsZero() {
			w.standbySince = now
		}
	} else {
		w.standbySince = time.Time{}
	}
	if w.Stopped {
		return ThermalNone, ""
	}
	if temp >= cfg.InstantC {
		return ThermalStandby, "instant"
	}
	if !w.standbySince.IsZero() && now.Sub(w.standbySince) >= cfg.Hold {
		return ThermalStandby, "held"
	}
	if !w.Throttled && !w.NoThrottle && !w.throttleSince.IsZero() && now.Sub(w.throttleSince) >= cfg.Hold {
		return ThermalThrottle, "held"
	}
	return ThermalNone, ""
}

// HotFor is how long the current run at/above each threshold has lasted (0 = none).
func (w *ThermalWatch) HotFor(now time.Time) (throttle, standby time.Duration) {
	if !w.throttleSince.IsZero() {
		throttle = now.Sub(w.throttleSince)
	}
	if !w.standbySince.IsZero() {
		standby = now.Sub(w.standbySince)
	}
	return
}
