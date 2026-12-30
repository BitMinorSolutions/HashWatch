package app

import (
	"bytes"
	"encoding/json"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/hashwatch/hashwatch/internal/model"
	"github.com/hashwatch/hashwatch/internal/netdata"
)

func TestSharesAllSeedingWithGapDays(t *testing.T) {
	dir := t.TempDir()
	legacy := map[string]any{
		"first_seen":  time.Date(2026, 11, 21, 12, 0, 0, 0, time.UTC).Unix(),
		"tickets_all": 7.28e18,
		"days": []map[string]any{
			{"date": "2026-11-23", "hashes": 4.32e17, "online_sec": 86400, "shares": 12000},
			{"date": "2026-12-03", "hashes": 4.32e17, "online_sec": 86400, "shares": 12500},
			{"date": "2026-12-15", "hashes": 4.32e17, "online_sec": 86400, "shares": 12200},
			{"date": "2026-12-27", "hashes": 4.32e17, "online_sec": 86400, "shares": 12300},
		},
	}
	b, _ := json.Marshal(legacy)
	if err := os.WriteFile(filepath.Join(dir, "stats-m1.json"), b, 0o600); err != nil {
		t.Fatal(err)
	}

	st := NewStats(dir)
	st.Now = func() time.Time { return time.Date(2026, 12, 30, 8, 0, 0, 0, time.UTC) }

	v := st.View("m1", netdata.Snapshot{})
	if v.EstimatedDays != 19 {
		t.Fatalf("EstimatedDays = %d, want 19", v.EstimatedDays)
	}
	if !v.LifetimeEstimated {
		t.Fatalf("LifetimeEstimated = false, want true")
	}
	if v.LifetimeSince != "2026-11-21" {
		t.Fatalf("LifetimeSince = %q, want 2026-11-21", v.LifetimeSince)
	}
	wantEstHashes := 19.0 * 5e12 * 86400.0
	if math.Abs(v.EstimatedHashes-wantEstHashes) > 1e14 {
		t.Fatalf("EstimatedHashes = %g, want ~%g", v.EstimatedHashes, wantEstHashes)
	}
	if math.Abs(v.LifetimeHashes-(7.28e18+wantEstHashes)) > 1e14 {
		t.Fatalf("LifetimeHashes = %g, want ~%g", v.LifetimeHashes, 7.28e18+wantEstHashes)
	}
	if v.TicketsAll != 7.28e18 {
		t.Fatalf("TicketsAll mutated to %g, must stay 7.28e18", v.TicketsAll)
	}
	if v.SharesAll < 280000 || v.SharesAll > 285000 {
		t.Fatalf("SharesAll = %d, expected ~282,286", v.SharesAll)
	}

	st.Save()
	st2 := NewStats(dir)
	st2.Now = st.Now
	v2 := st2.View("m1", netdata.Snapshot{})
	if v2.SharesAll != v.SharesAll || v2.EstimatedDays != v.EstimatedDays || v2.LifetimeHashes != v.LifetimeHashes {
		t.Fatalf("reload changed stats: got %+v vs %+v", v2, v)
	}
}

func TestSharesAllNewMinerAndLiveIncrement(t *testing.T) {
	dir := t.TempDir()
	now := time.Date(2026, 12, 30, 10, 0, 0, 0, time.UTC)
	st := NewStats(dir)
	st.Now = func() time.Time { return now }

	mkSnap := func(acc float64, up int64) *model.Snapshot {
		ths := 5.0
		return &model.Snapshot{
			OK:       true,
			Hashrate: model.Hashrate{THsHero: &ths, THs5m: &ths},
			Uptime:   model.Uptime{Seconds: up},
			Shares:   model.Shares{Accepted: &acc},
		}
	}

	st.Observe("new1", "New", mkSnap(100, 600))
	now = now.Add(30 * time.Second)
	st.Observe("new1", "New", mkSnap(105, 630))
	now = now.Add(30 * time.Second)
	st.Observe("new1", "New", mkSnap(12, 20))

	v := st.View("new1", netdata.Snapshot{})
	if v.EstimatedDays != 0 || v.LifetimeEstimated {
		t.Fatalf("brand-new miner after Dec 26 should have 0 estimated days, got %d", v.EstimatedDays)
	}
	if v.SharesAll != 17 {
		t.Fatalf("SharesAll = %d, want 17", v.SharesAll)
	}
}

func TestComputeSharePace(t *testing.T) {
	p := ComputeSharePace(860, 6000, 5.0, 8192)
	if p.ActualPerMin != 8.6 {
		t.Fatalf("ActualPerMin = %v, want 8.6", p.ActualPerMin)
	}
	if p.ExpectedPerMin != 8.5 {
		t.Fatalf("ExpectedPerMin = %v, want 8.5", p.ExpectedPerMin)
	}
	if p.Status != "on_pace" {
		t.Fatalf("Status = %q, want on_pace", p.Status)
	}

	lag := ComputeSharePace(50, 600, 5.0, 8192)
	if lag.Status != "lagging" {
		t.Fatalf("lagging Status = %q, want lagging", lag.Status)
	}

	warm := ComputeSharePace(5, 120, 5.0, 8192)
	if warm.Status != "on_pace" {
		t.Fatalf("warmup Status = %q, want on_pace", warm.Status)
	}

	off := ComputeSharePace(0, 0, 0, 8192)
	if off.Status != "offline" {
		t.Fatalf("offline Status = %q, want offline", off.Status)
	}
}

func TestTempUnitPref(t *testing.T) {
	dir := t.TempDir()
	cfg, err := LoadConfig(dir)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.TempUnitPref() != "c" {
		t.Fatalf("default TempUnitPref = %q, want c", cfg.TempUnitPref())
	}

	srv := &Server{Cfg: cfg, Poll: NewPoller(dir, DefaultPoll), Now: time.Now}
	h := srv.Handler()

	req := httptest.NewRequest("GET", "/api/state", nil)
	req.RemoteAddr = "127.0.0.1:12345"
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	var st map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &st); err != nil {
		t.Fatal(err)
	}
	if st["temp_unit"] != "c" {
		t.Fatalf("state temp_unit = %v, want c", st["temp_unit"])
	}
	csrf, _ := st["csrf"].(string)
	cookies := w.Result().Cookies()

	post := func(body string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("POST", "/api/prefs", bytes.NewBufferString(body))
		r.RemoteAddr = "127.0.0.1:12345"
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Origin", "http://127.0.0.1")
		if csrf != "" {
			r.Header.Set("X-CSRF-Token", csrf)
		}
		for _, c := range cookies {
			r.AddCookie(c)
		}
		rw := httptest.NewRecorder()
		h.ServeHTTP(rw, r)
		return rw
	}

	rw := post(`{"temp_unit":"f"}`)
	if rw.Code != http.StatusOK {
		t.Fatalf("POST temp_unit=f status=%d body=%s", rw.Code, rw.Body.String())
	}
	if cfg.TempUnitPref() != "f" {
		t.Fatalf("after POST f, TempUnitPref = %q, want f", cfg.TempUnitPref())
	}

	cfg2, err := LoadConfig(dir)
	if err != nil {
		t.Fatal(err)
	}
	if cfg2.TempUnitPref() != "f" {
		t.Fatalf("reloaded TempUnitPref = %q, want f", cfg2.TempUnitPref())
	}

	bad := post(`{"temp_unit":"k"}`)
	if bad.Code != http.StatusBadRequest {
		t.Fatalf("invalid temp_unit status=%d, want 400", bad.Code)
	}
}
