package app

import (
	"fmt"
	"reflect"
	"strings"

	"github.com/hashwatch/hashwatch/internal/auto"
	"github.com/hashwatch/hashwatch/internal/cgminer"
)

type auditEntry struct {
	title  string
	action string
}

type automationChange struct {
	schedule *ScheduleOpts
	failover *FailoverOpts
	light    map[string]bool
}

func toggleTitle(on bool, what string) string {
	if on {
		return "Turned on " + what
	}
	return "Turned off " + what
}

// automationAudit describes a saved automation change by comparing before and after.
func automationAudit(before, after MinerOpts, c automationChange) []auditEntry {
	var out []auditEntry
	if c.schedule != nil {
		a, b := before.Schedule, after.Schedule
		t := "Saved Schedule"
		switch {
		case a.On != b.On:
			t = toggleTitle(b.On, "Schedule")
		case a.Default != b.Default || (len(a.Rules)+len(b.Rules) > 0 && !reflect.DeepEqual(a.Rules, b.Rules)):
			t = "Changed Schedule"
		}
		out = append(out, auditEntry{t, "auto"})
	}
	if c.failover != nil {
		a, b := before.Failover, after.Failover
		t := "Saved Failover settings"
		switch {
		case a.On != b.On:
			t = toggleTitle(b.On, "Failover")
		case a != b:
			t = "Changed Failover settings"
		}
		out = append(out, auditEntry{t, "auto"})
	}
	if c.light != nil {
		effects := []struct {
			key, name string
			before    bool
			after     bool
		}{
			{"celebrate", "Gold flash on a block", before.Light.Celebrate, after.Light.Celebrate},
			{"lamp", "Status lamp", before.Light.Lamp, after.Light.Lamp},
			{"best", "Flash on a new best share", before.Light.BestFlash, after.Light.BestFlash},
		}
		n := len(out)
		for _, e := range effects {
			if _, ok := c.light[e.key]; ok && e.before != e.after {
				out = append(out, auditEntry{toggleTitle(e.after, e.name), "auto"})
			}
		}
		if len(out) == n {
			out = append(out, auditEntry{"Saved Light effects", "auto"})
		}
	}
	return out
}

func capital(s string) string {
	if s == "" {
		return s
	}
	r := []rune(s)
	return strings.ToUpper(string(r[0])) + string(r[1:])
}

func workModeTitle(level int) string {
	return "Set work speed to " + capital(auto.LevelNames[level])
}

func lightTitle(effect, brightness int) string {
	if effect == 0 {
		return "Turned off the light"
	}
	names := map[string]string{"fixed": "Steady", "flash": "Flash", "pulse": "Pulse", "loop": "Loop"}
	return fmt.Sprintf("Changed the light to %s · %d%%", names[cgminer.LEDModes[effect]], brightness)
}
