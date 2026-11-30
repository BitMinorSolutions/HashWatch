package app

import (
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/hashwatch/hashwatch/internal/auto"
	"github.com/hashwatch/hashwatch/internal/cgminer"
	"github.com/hashwatch/hashwatch/internal/model"
	"github.com/hashwatch/hashwatch/internal/source"
)

// ThermalSettings is the automatic thermal shutoff. It is ON by default (Off
// is the saved field so older settings files and new installs get it on).
// Zero thresholds mean the defaults (80 / 85 / 88 °C).
type ThermalSettings struct {
	Off       bool    `json:"off,omitempty"`
	ThrottleC float64 `json:"throttle_c,omitempty"`
	StandbyC  float64 `json:"standby_c,omitempty"`
	InstantC  float64 `json:"instant_c,omitempty"`
}

// ThermalCfg returns whether the shutoff is on and its clamped thresholds.
func (c *Config) ThermalCfg() (bool, auto.ThermalCfg) {
	c.mu.Lock()
	defer c.mu.Unlock()
	t := c.Thermal
	return !t.Off, auto.ClampThermal(t.ThrottleC, t.StandbyC, t.InstantC)
}

// Thermal phases.
const (
	PhaseNormal     = "normal"
	PhaseThrottled  = "throttled"   // set to Low for heat; Restore puts the old speed back
	PhaseStopped    = "stopped"     // in standby for heat; Resume wakes it
	PhaseStopFailed = "stop_failed" // standby was tried and failed; check the miner
	PhaseWaking     = "waking"      // Resume sent softon; the old work speed is restored shortly
)

// Thermal is the automatic thermal shutoff. After every poll it looks at the
// hottest chip; at the owner's thresholds it lowers the work speed to Low, or
// puts the miner in standby. It never resumes on its own: the owner presses
// Resume on the dashboard. Every action is logged and raised as a "thermal"
// alert (always kept in the history; the notification has its own switch).
type Thermal struct {
	Cfg    *Config
	Alerts *Alerts
	Fan    *FanSync // re-apply Cooler after a work-mode change
	Locked bool     // read-only preview: never acts
	Now    func() time.Time
	// Send runs one miner command (Poll.Command; replaceable in tests).
	Send func(id string, do func(source.Controller) (cgminer.Result, error)) (cgminer.Result, error)
	// Sync runs commands inline instead of in a goroutine (tests).
	Sync bool
	// Tries is the attempts per command before giving up; RetryWait the pause between them.
	Tries     int
	RetryWait time.Duration
	// WakeWait is how long after softon the previous work speed is restored
	// (a miner in standby refuses workmode; owners report ~45 s to come back).
	WakeWait time.Duration
	// RestoreTries bounds the attempts to put the work speed back after Resume.
	RestoreTries int
	// HoldFor overrides the 30 s hold (integration tests only; 0 = the spec's 30 s).
	HoldFor time.Duration

	path string
	mu   sync.Mutex
	st   map[string]*thermState
}

type thermState struct {
	Phase     string   `json:"phase"`
	PrevLevel *int     `json:"prev_level,omitempty"` // work speed before HashWatch changed it
	At        int64    `json:"at,omitempty"`         // when it throttled / stopped
	TempC     float64  `json:"temp_c,omitempty"`     // hottest chip at that moment
	Why       string   `json:"why,omitempty"`
	NoStandby bool     `json:"no_standby,omitempty"` // standby was refused as an unknown command (firmware without softoff)
	WakeAt    int64    `json:"wake_at,omitempty"`
	Actions   []Action `json:"actions,omitempty"`

	w        auto.ThermalWatch
	restoreN int
	busy     bool
}

func NewThermal(dir string, cfg *Config, p *Poller, a *Alerts, locked bool) *Thermal {
	t := &Thermal{Cfg: cfg, Alerts: a, Locked: locked, Now: time.Now, Tries: 3, RetryWait: 2 * time.Second,
		WakeWait: 45 * time.Second, RestoreTries: 4, st: map[string]*thermState{}}
	if p != nil {
		t.Send = p.Command
	}
	if dir != "" {
		t.path = filepath.Join(dir, "thermal.json")
		if b, err := os.ReadFile(t.path); err == nil {
			_ = json.Unmarshal(b, &t.st)
		}
	}
	for id, s := range t.st {
		if s == nil {
			delete(t.st, id)
			continue
		}
		switch s.Phase {
		case PhaseThrottled:
			s.w.Throttled = true
		case PhaseStopped, PhaseStopFailed:
			s.w.Stopped = true
		case PhaseWaking:
		default:
			s.Phase = PhaseNormal
		}
	}
	return t
}

func (t *Thermal) state(id string) *thermState {
	s := t.st[id]
	if s == nil {
		s = &thermState{Phase: PhaseNormal}
		t.st[id] = s
	}
	return s
}

// save writes the phases to disk (call with t.mu held).
func (t *Thermal) save() {
	if t.path == "" {
		return
	}
	b, _ := json.Marshal(t.st)
	_ = os.WriteFile(t.path, b, 0o600)
}

// Hold is true while the thermal shutoff owns the work speed (throttled,
// stopped or waking), so the schedule doesn't undo it.
func (t *Thermal) Hold(id string) bool {
	if t == nil {
		return false
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	s := t.st[id]
	return s != nil && s.Phase != PhaseNormal
}

func (t *Thermal) act(s *thermState, kind, text string, err error) {
	a := Action{T: t.Now().Unix(), Kind: kind, Text: text, OK: err == nil}
	if err != nil {
		a.Err = err.Error()
	}
	s.Actions = append(s.Actions, a)
	if len(s.Actions) > 20 {
		s.Actions = s.Actions[len(s.Actions)-20:]
	}
}

func (t *Thermal) alert(id, name, level, title, body string) {
	if t.Alerts == nil {
		return
	}
	t.Alerts.Record(Alert{Miner: id, MinerName: name, Kind: "thermal", Level: level, Title: title, Body: body})
}

// try sends one command up to Tries times and logs every attempt.
func (t *Thermal) try(id, what string, do func(source.Controller) (cgminer.Result, error)) error {
	tries := max(1, t.Tries)
	var err error
	for i := 1; i <= tries; i++ {
		if i > 1 && t.RetryWait > 0 {
			time.Sleep(t.RetryWait)
		}
		var res cgminer.Result
		if t.Send == nil {
			err = errors.New("no miner connection")
		} else {
			res, err = t.Send(id, do)
		}
		switch {
		case !res.OK && unsupportedMsg(res.Message):
			// The poller already turns !OK into an error; keep the reason.
			err = fmt.Errorf("%w (%s)", ErrCmdUnsupported, res.Message)
		case err == nil && !res.OK:
			err = fmt.Errorf("the miner refused it: %s", res.Message)
		}
		log.Printf("thermal %s: %s attempt %d/%d: sent %q -> ok=%v status=%s msg=%q err=%v", id, what, i, tries, res.Sent, res.OK, res.Status, res.Message, err)
		if err == nil {
			return nil
		}
		if errors.Is(err, ErrCmdUnsupported) {
			log.Printf("thermal %s: %s: the firmware doesn't know this command; not retrying", id, what)
			return err
		}
	}
	return err
}

func levelLabel(l *int) string {
	if l == nil || *l < 0 || *l >= len(auto.LevelNames) {
		return ""
	}
	n := auto.LevelNames[*l]
	return strings.ToUpper(n[:1]) + n[1:]
}

func currentLevel(snap *model.Snapshot) int {
	if snap.Control != nil && snap.Control.WorkLevel != nil {
		return *snap.Control.WorkLevel
	}
	if snap.Power.WorkLevel != nil {
		return *snap.Power.WorkLevel
	}
	return -1
}

func (t *Thermal) run(f func()) {
	if t.Sync {
		f()
	} else {
		go f()
	}
}

// Observe runs the thermal shutoff for one miner after a poll.
func (t *Thermal) Observe(id, name string, snap *model.Snapshot) {
	if t == nil || t.Locked || snap == nil {
		return
	}
	m, ok := t.Cfg.minerByID(id)
	if !ok || m.Kind != "cgminer" {
		return
	}
	on, cfg := t.Cfg.ThermalCfg()
	if t.HoldFor > 0 {
		cfg.Hold = t.HoldFor
	}
	now := t.Now()
	t.mu.Lock()
	s := t.state(id)
	if s.busy {
		t.mu.Unlock()
		return
	}
	temp, valid := 0.0, false
	if snap.OK && cgminer.SupportsStandby(snap) {
		temp, valid = auto.HottestChip(snap.Temps.Max, snap.Chips.Temps)
	}
	what := auto.ThermalNone
	why := ""
	if on {
		what, why = s.w.Step(cfg, now, temp, valid)
	}
	level := currentLevel(snap)
	switch {
	case what == auto.ThermalStandby:
		if s.Phase == PhaseNormal && level >= 0 {
			l := level
			s.PrevLevel = &l
		}
		rule := fmt.Sprintf("stayed at or above %.0f °C for %d s", cfg.StandbyC, int(cfg.Hold.Seconds()))
		if why == "instant" {
			rule = fmt.Sprintf("reached %.0f °C (instant standby is %.0f °C)", temp, cfg.InstantC)
		}
		s.busy = true
		t.mu.Unlock()
		t.run(func() {
			err := t.try(id, "standby", func(c source.Controller) (cgminer.Result, error) {
				return c.SoftOff(t.Now().Unix() + cgminer.SoftLead)
			})
			t.mu.Lock()
			defer t.mu.Unlock()
			s.busy, s.w.Stopped = false, true
			s.At, s.TempC, s.Why = now.Unix(), temp, why
			if err == nil {
				s.Phase = PhaseStopped
				t.act(s, "standby", "Standby: the hottest chip "+rule, nil)
				t.alert(id, name, "bad", fmt.Sprintf("Stopped %s for heat at %.0f °C", name, temp),
					fmt.Sprintf("The hottest chip %s, so %s put the miner in standby. It stays off until you press Resume on the dashboard.", rule, AppName))
			} else if errors.Is(err, ErrCmdUnsupported) {
				s.Phase, s.NoStandby = PhaseStopFailed, true
				if s.PrevLevel != nil && *s.PrevLevel == level {
					s.PrevLevel = nil // HashWatch never changed its speed; Resume just watches again
				}
				t.act(s, "standby", fmt.Sprintf("Standby isn't supported by this miner's firmware (hottest chip %.0f °C)", temp), err)
				t.alert(id, name, "bad", "Couldn't stop "+name,
					fmt.Sprintf("The hottest chip %s, but this miner's firmware doesn't support standby (it answered %q), so it's still running. Check the miner now and unplug it if it's still hot.", rule, strings.TrimPrefix(err.Error(), ErrCmdUnsupported.Error()+" ")))
			} else {
				s.Phase, s.NoStandby = PhaseStopFailed, false
				t.act(s, "standby", fmt.Sprintf("Standby failed after %d tries (hottest chip %.0f °C)", max(1, t.Tries), temp), err)
				t.alert(id, name, "bad", "Couldn't stop "+name,
					fmt.Sprintf("The hottest chip %s, but standby failed %d times (%v). Check the miner now and unplug it if it's still hot. %s won't keep retrying.", rule, max(1, t.Tries), err, AppName))
			}
			t.save()
		})
		return
	case what == auto.ThermalThrottle:
		rule := fmt.Sprintf("stayed at or above %.0f °C for %d s", cfg.ThrottleC, int(cfg.Hold.Seconds()))
		next := fmt.Sprintf("If it stays at or above %.0f °C for %d s, or reaches %.0f °C, %s puts it in standby.", cfg.StandbyC, int(cfg.Hold.Seconds()), cfg.InstantC, AppName)
		if level == 0 {
			if s.Phase != PhaseWaking || s.PrevLevel == nil {
				l := 0
				s.PrevLevel = &l
			}
			s.Phase, s.At, s.TempC, s.Why = PhaseThrottled, now.Unix(), temp, why
			s.w.Throttled = true
			t.act(s, "throttle", fmt.Sprintf("Hot (%.0f °C) and already on Low", temp), nil)
			t.alert(id, name, "warn", fmt.Sprintf("%s is hot: %.0f °C", name, temp),
				fmt.Sprintf("The hottest chip %s. The work speed is already Low. %s", rule, next))
			t.save()
			t.mu.Unlock()
			return
		}
		prev := level
		s.busy = true
		t.mu.Unlock()
		t.run(func() {
			err := t.try(id, "work mode Low", func(c source.Controller) (cgminer.Result, error) {
				res, err := c.SetWorkMode(0)
				if err == nil && res.OK && t.Fan != nil {
					t.Fan.ApplyIfCooler(c, id)
				}
				return res, err
			})
			t.mu.Lock()
			defer t.mu.Unlock()
			s.busy = false
			if err == nil {
				p := prev
				switch {
				case s.Phase == PhaseWaking && s.PrevLevel != nil:
					// keep the speed from before the earlier stop
				case prev < 0:
					s.PrevLevel = nil
				default:
					s.PrevLevel = &p
				}
				s.Phase, s.At, s.TempC, s.Why = PhaseThrottled, now.Unix(), temp, why
				s.w.Throttled = true
				was := ""
				if l := levelLabel(s.PrevLevel); l != "" {
					was = " (was " + l + ")"
				}
				t.act(s, "throttle", fmt.Sprintf("Work speed → Low%s: hottest chip %.0f °C", was, temp), nil)
				t.alert(id, name, "warn", fmt.Sprintf("Lowered %s to Low for heat (%.0f °C)", name, temp),
					fmt.Sprintf("The hottest chip %s, so the work speed is Low now%s. It stays Low until you press Restore on the dashboard. %s", rule, was, next))
			} else {
				s.w.NoThrottle = true
				t.act(s, "throttle", fmt.Sprintf("Work speed → Low failed after %d tries (hottest chip %.0f °C)", max(1, t.Tries), temp), err)
				t.alert(id, name, "bad", "Couldn't lower "+name+"'s work speed",
					fmt.Sprintf("The hottest chip %s, but setting Low failed %d times (%v). %s still puts it in standby at %.0f °C.", rule, max(1, t.Tries), err, AppName, cfg.StandbyC))
			}
			t.save()
		})
		return
	case s.Phase == PhaseWaking && snap.OK && s.WakeAt > 0 && now.Unix() >= s.WakeAt:
		if s.PrevLevel == nil || *s.PrevLevel < 0 || *s.PrevLevel > 2 {
			s.Phase, s.WakeAt = PhaseNormal, 0
			t.save()
			t.mu.Unlock()
			return
		}
		l := *s.PrevLevel
		s.busy = true
		t.mu.Unlock()
		t.run(func() {
			err := t.try(id, "restore work mode", func(c source.Controller) (cgminer.Result, error) {
				res, err := c.SetWorkMode(l)
				if err == nil && res.OK && t.Fan != nil {
					t.Fan.ApplyIfCooler(c, id)
				}
				return res, err
			})
			t.mu.Lock()
			defer t.mu.Unlock()
			s.busy = false
			lbl := levelLabel(&l)
			switch {
			case err == nil:
				t.act(s, "resume", "Work speed back to "+lbl, nil)
				t.alert(id, name, "good", name+" is back to "+lbl, "It woke from standby and the work speed you had before is back.")
				s.Phase, s.WakeAt, s.PrevLevel, s.restoreN = PhaseNormal, 0, nil, 0
			case s.restoreN+1 >= max(1, t.RestoreTries):
				t.act(s, "resume", "Couldn't put the work speed back to "+lbl, err)
				t.alert(id, name, "warn", "Couldn't restore "+name+"'s work speed",
					fmt.Sprintf("It was woken from standby, but setting %s failed (%v). Set the work speed in Controls.", lbl, err))
				s.Phase, s.WakeAt, s.PrevLevel, s.restoreN = PhaseNormal, 0, nil, 0
			default:
				s.restoreN++
				s.WakeAt = t.Now().Add(30 * time.Second).Unix()
			}
			t.save()
		})
		return
	}
	t.mu.Unlock()
}

// ErrNothingToResume is returned when the miner isn't throttled or stopped.
var ErrNothingToResume = errors.New("this miner isn't stopped or throttled for heat")

// ErrCmdUnsupported means the miner answered "Unknown option" (e.g. Nano 3S
// firmware 25061101 for softoff): retrying can't help, so try() stops at once.
var ErrCmdUnsupported = errors.New("the miner's firmware doesn't support this command")

func unsupportedMsg(msg string) bool {
	return strings.Contains(strings.ToLower(msg), "unknown option")
}

// Resume is the owner's manual resume: Restore after a throttle (the previous
// work speed), or wake from standby (softon), with the previous speed put back
// once the miner is up. It runs inline and returns the outcome.
func (t *Thermal) Resume(id, name string) (string, error) {
	t.mu.Lock()
	s := t.state(id)
	if s.busy {
		t.mu.Unlock()
		return "", errors.New("a thermal command is still being sent; try again in a few seconds")
	}
	phase, prev, noStandby := s.Phase, s.PrevLevel, s.NoStandby
	if phase == PhaseNormal {
		t.mu.Unlock()
		return "", ErrNothingToResume
	}
	s.busy = true
	t.mu.Unlock()
	finish := func() { t.mu.Lock(); s.busy = false; t.save(); t.mu.Unlock() }
	defer finish()
	// Throttled, or standby was refused as unknown (the miner never stopped,
	// so softon would only fail the same way): restore the speed if HashWatch
	// lowered it, then watch again.
	if phase == PhaseThrottled || (phase == PhaseStopFailed && noStandby) {
		lbl := levelLabel(prev)
		if prev != nil && *prev > 0 && *prev <= 2 {
			l := *prev
			err := t.try(id, "restore work mode", func(c source.Controller) (cgminer.Result, error) {
				res, err := c.SetWorkMode(l)
				if err == nil && res.OK && t.Fan != nil {
					t.Fan.ApplyIfCooler(c, id)
				}
				return res, err
			})
			t.mu.Lock()
			defer t.mu.Unlock()
			if err != nil {
				t.act(s, "resume", "Restore to "+lbl+" failed", err)
				return "", fmt.Errorf("couldn't set %s: %v", lbl, err)
			}
		} else {
			t.mu.Lock()
			defer t.mu.Unlock()
		}
		msg := "Back to normal monitoring"
		if lbl != "" && lbl != "Low" {
			msg = "Work speed back to " + lbl
		}
		t.act(s, "resume", msg+" (Restore pressed)", nil)
		t.alert(id, name, "good", name+": "+msg, "You pressed Restore. Heat monitoring continues as before.")
		s.Phase, s.PrevLevel, s.At, s.TempC, s.Why, s.WakeAt, s.NoStandby = PhaseNormal, nil, 0, 0, "", 0, false
		s.w.Reset()
		return msg, nil
	}
	// stopped, stop_failed or waking: wake it.
	err := t.try(id, "wake (softon)", func(c source.Controller) (cgminer.Result, error) {
		return c.SoftOn(t.Now().Unix() + cgminer.SoftLead)
	})
	t.mu.Lock()
	defer t.mu.Unlock()
	if err != nil {
		t.act(s, "resume", "Wake failed", err)
		t.alert(id, name, "warn", "Couldn't wake "+name, fmt.Sprintf("Resume failed (%v). Try again, or power-cycle the miner.", err))
		return "", fmt.Errorf("couldn't wake the miner: %v", err)
	}
	s.w.Reset()
	s.At, s.TempC, s.Why, s.restoreN, s.NoStandby = 0, 0, "", 0, false
	msg := "Woke it from standby"
	if lbl := levelLabel(prev); prev != nil && *prev > 0 {
		s.Phase = PhaseWaking
		s.WakeAt = t.Now().Add(time.Duration(cgminer.SoftLead)*time.Second + t.WakeWait).Unix()
		msg += "; the work speed goes back to " + lbl + " in about a minute"
	} else {
		s.Phase, s.PrevLevel, s.WakeAt = PhaseNormal, nil, 0
	}
	t.act(s, "resume", msg+" (Resume pressed)", nil)
	t.alert(id, name, "good", "Resumed "+name, msg+". Heat monitoring continues as before.")
	return msg, nil
}

// View is the dashboard's thermal state for one miner.
func (t *Thermal) View(id string, snap *model.Snapshot) map[string]any {
	if t == nil {
		return map[string]any{"enabled": false, "phase": PhaseNormal}
	}
	on, cfg := t.Cfg.ThermalCfg()
	out := map[string]any{"enabled": on, "throttle_c": cfg.ThrottleC, "standby_c": cfg.StandbyC, "instant_c": cfg.InstantC,
		"hold_s": int(cfg.Hold.Seconds()), "phase": PhaseNormal}
	if snap != nil && snap.OK {
		out["supported"] = cgminer.SupportsStandby(snap)
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	s := t.st[id]
	if s == nil {
		return out
	}
	out["phase"], out["busy"] = s.Phase, s.busy
	if s.Phase != PhaseNormal {
		out["at"], out["temp_c"], out["why"] = s.At, s.TempC, s.Why
		if s.NoStandby {
			out["no_standby"] = true
		}
		if s.PrevLevel != nil {
			out["prev_level"], out["prev_name"] = *s.PrevLevel, levelLabel(s.PrevLevel)
		}
		if s.WakeAt > 0 {
			out["wake_at"] = s.WakeAt
		}
	}
	thr, stb := s.w.HotFor(t.Now())
	out["hot_for_s"], out["standby_for_s"] = int(thr.Seconds()), int(stb.Seconds())
	acts := make([]Action, 0, len(s.Actions))
	for i := len(s.Actions) - 1; i >= 0; i-- {
		acts = append(acts, s.Actions[i])
	}
	out["actions"] = acts
	return out
}

// ---------------- HTTP ----------------

func (s *Server) thermalGet(w http.ResponseWriter, r *http.Request) {
	out := s.Thermal.View(r.URL.Query().Get("miner"), s.Poll.Latest(r.URL.Query().Get("miner")))
	out["ranges"] = map[string][2]float64{"throttle": {auto.ThrottleMinC, auto.ThrottleMaxC}, "standby": {auto.StandbyMinC, auto.StandbyMaxC}, "instant": {auto.InstantMinC, auto.InstantMaxC}}
	out["defaults"] = map[string]float64{"throttle": auto.ThermalThrottleDefault, "standby": auto.ThermalStandbyDefault, "instant": auto.ThermalInstantDefault}
	out["can_edit"] = !s.Locked && s.role(r) == RoleAdmin
	writeJSON(w, 200, out)
}

func (s *Server) thermalSet(w http.ResponseWriter, r *http.Request) {
	var b struct {
		Miner     string   `json:"miner"`
		Enabled   *bool    `json:"enabled"`
		ThrottleC *float64 `json:"throttle_c"`
		StandbyC  *float64 `json:"standby_c"`
		InstantC  *float64 `json:"instant_c"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&b); err != nil {
		writeJSON(w, 400, map[string]string{"error": "bad request"})
		return
	}
	s.Cfg.mu.Lock()
	t := s.Cfg.Thermal
	if b.Enabled != nil {
		t.Off = !*b.Enabled
	}
	cur := auto.ClampThermal(t.ThrottleC, t.StandbyC, t.InstantC)
	pick := func(p *float64, d float64) float64 {
		if p != nil {
			return *p
		}
		return d
	}
	c := auto.ClampThermal(pick(b.ThrottleC, cur.ThrottleC), pick(b.StandbyC, cur.StandbyC), pick(b.InstantC, cur.InstantC))
	t.ThrottleC, t.StandbyC, t.InstantC = c.ThrottleC, c.StandbyC, c.InstantC
	s.Cfg.Thermal = t
	s.Cfg.mu.Unlock()
	s.Cfg.Save()
	log.Printf("thermal settings: on=%v throttle=%.0f standby=%.0f instant=%.0f", !t.Off, c.ThrottleC, c.StandbyC, c.InstantC)
	s.thermalGet(w, r)
}

func (s *Server) thermalResume(w http.ResponseWriter, r *http.Request) {
	var b struct{ Miner, Password string }
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&b); err != nil {
		writeJSON(w, 400, map[string]string{"error": "bad request"})
		return
	}
	if s.role(r) != RoleAdmin {
		writeJSON(w, 403, map[string]string{"error": ErrViewOnly})
		return
	}
	if !s.requireMinerPassword(w, b.Password) {
		return
	}
	m, ok := s.Cfg.minerByID(b.Miner)
	if !ok || !s.canControl(b.Miner) {
		writeJSON(w, 403, map[string]string{"error": ErrNoControl.Error()})
		return
	}
	msg, err := s.Thermal.Resume(b.Miner, displayMinerName(m, s.Poll.Latest(b.Miner)))
	switch {
	case errors.Is(err, ErrNothingToResume):
		writeJSON(w, 409, map[string]string{"error": err.Error()})
	case err != nil:
		writeJSON(w, 502, map[string]any{"error": err.Error(), "thermal": s.Thermal.View(b.Miner, s.Poll.Latest(b.Miner))})
	default:
		writeJSON(w, 200, map[string]any{"ok": true, "message": msg, "thermal": s.Thermal.View(b.Miner, s.Poll.Latest(b.Miner))})
	}
}
