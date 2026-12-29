package app

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestUserAlertTitlesDescribeChanges(t *testing.T) {
	r := newUserRig(t)
	cases := []struct {
		path   string
		body   map[string]any
		title  string
		action string
	}{
		{"/api/features", map[string]any{"failover": map[string]any{"on": true}}, "Turned on Failover", "auto"},
		{"/api/features", map[string]any{"failover": map[string]any{"on": true, "dead_min": 7}}, "Changed Failover settings", "auto"},
		{"/api/features", map[string]any{"failover": map[string]any{"on": false}}, "Turned off Failover", "auto"},
		{"/api/features", map[string]any{"schedule": map[string]any{"on": true, "default": "low"}}, "Turned on Schedule", "auto"},
		{"/api/features", map[string]any{"schedule": map[string]any{"on": true, "default": "high"}}, "Changed Schedule", "auto"},
		{"/api/features", map[string]any{"schedule": map[string]any{"on": true, "default": "high"}}, "Saved Schedule", "auto"},
		{"/api/features", map[string]any{"schedule": map[string]any{"on": false}}, "Turned off Schedule", "auto"},
		{"/api/features", map[string]any{"light": map[string]any{"Celebrate": true}}, "Turned on Gold flash on a block", "auto"},
		{"/api/features", map[string]any{"light": map[string]any{"Celebrate": false}}, "Turned off Gold flash on a block", "auto"},
		{"/api/features", map[string]any{"light": map[string]any{"Lamp": true}}, "Turned on Status lamp", "auto"},
		{"/api/features", map[string]any{"light": map[string]any{"Lamp": false}}, "Turned off Status lamp", "auto"},
		{"/api/features", map[string]any{"light": map[string]any{"BestFlash": true}}, "Turned on Flash on a new best share", "auto"},
		{"/api/control/workmode", map[string]any{"mode": "high"}, "Set work speed to High", "auto"},
		{"/api/control/led", map[string]any{"mode": "pulse", "color": "#ff8800", "brightness": 82}, "Changed the light to Pulse · 82%", "light"},
		{"/api/control/led", map[string]any{"mode": "fixed", "color": "#ff8800", "brightness": 40}, "Changed the light to Steady · 40%", "light"},
		{"/api/control/led", map[string]any{"mode": "off", "color": "#ff8800", "brightness": 40}, "Turned off the light", "light"},
		{"/api/control/fan", map[string]any{"mode": "cooler", "percent": 60}, "Set the fan to Cooler · 60%", "fan"},
		{"/api/control/fan", map[string]any{"mode": "auto"}, "Set the fan to Auto", "fan"},
		{"/api/control/pool", map[string]any{"pool": 1, "url": "stratum+tcp://public-pool.io:21496", "worker": "", "worker_pass": "x"}, "Changed pool 2", "pool"},
		{"/api/control/reboot", map[string]any{}, "Rebooted the miner", "power"},
	}
	userAlerts := func() []Alert {
		items, _ := r.s.Alerts.Since(0, 0)
		var out []Alert
		for _, a := range items {
			if a.Kind == "user" {
				out = append(out, a)
			}
		}
		return out
	}
	send := func(c *tclient, path string, body map[string]any, pw string) int {
		body["miner"] = "gm"
		body["password"] = pw
		b, _ := json.Marshal(body)
		res, out := c.do("POST", path, string(b))
		if res.StatusCode != 200 && pw == grumpyPW {
			t.Fatalf("%s: %d %v", path, res.StatusCode, out)
		}
		return res.StatusCode
	}
	for _, c := range cases {
		n := len(userAlerts())
		send(r.grumpy, c.path, c.body, grumpyPW)
		all := userAlerts()
		if len(all) != n+1 {
			t.Fatalf("%s: got %d new user alerts, want 1", c.title, len(all)-n)
		}
		a := all[n]
		if a.Title != c.title || a.Action != c.action || a.By != "Grumpy" {
			t.Errorf("alert title=%q action=%q by=%q; want %q, %q, Grumpy", a.Title, a.Action, a.By, c.title, c.action)
		}
		for _, secret := range []string{"Grumpy", testPayoutAddr, "public-pool", grumpyPW} {
			if strings.Contains(a.Title, secret) {
				t.Errorf("alert title %q contains %q", a.Title, secret)
			}
		}
		for _, secret := range []string{testPayoutAddr, "public-pool", grumpyPW} {
			if strings.Contains(a.Body, secret) {
				t.Errorf("alert body leaked private data: %q", a.Body)
			}
		}
	}

	n := len(userAlerts())
	if got := send(r.grumpy, "/api/features", map[string]any{"failover": map[string]any{"on": true}}, "wrong-password"); got != 403 {
		t.Errorf("wrong password: %d", got)
	}
	if got := send(r.admin, "/api/features", map[string]any{"light": map[string]any{"Lamp": true, "Celebrate": true}}, ownerPW); got != 200 {
		t.Errorf("owner change: %d", got)
	}
	if got := len(userAlerts()); got != n {
		t.Errorf("failed or owner change logged: %d -> %d", n, got)
	}
	send(r.grumpy, "/api/features", map[string]any{"failover": map[string]any{"on": true}, "light": map[string]any{"Lamp": false, "Celebrate": false}}, grumpyPW)
	all := userAlerts()
	var got []string
	for _, a := range all[n:] {
		got = append(got, a.Title)
	}
	want := "Turned on Failover|Turned off Gold flash on a block|Turned off Status lamp"
	if strings.Join(got, "|") != want {
		t.Errorf("combined alerts = %v, want %s", got, want)
	}
}
