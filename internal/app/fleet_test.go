package app

import (
	"encoding/json"
	"net"
	"net/http"
	"strconv"
	"testing"

	"github.com/hashwatch/hashwatch/internal/sim"
)

func TestFleetSummary(t *testing.T) {
	m1 := sim.New()
	ln1, err := m1.Listen("127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln1.Close()
	h1, p1s, _ := net.SplitHostPort(ln1.Addr().String())
	p1, _ := strconv.Atoi(p1s)

	miners := []Miner{
		{ID: "m1", Name: "Nano 3S", Host: h1, Port: p1, Kind: "cgminer"},
		{ID: "m2", Name: "Offline", Host: "127.0.0.1", Port: 1, Kind: "cgminer"},
	}
	ts, _ := newTestServer(t, miners, false, "")

	check := func(path string) {
		t.Helper()
		resp, err := http.Get(ts.URL + path)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != 200 {
			t.Fatalf("%s status %d", path, resp.StatusCode)
		}
		var body struct {
			Fleet fleetSummary `json:"fleet"`
		}
		if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
			t.Fatal(err)
		}
		f := body.Fleet
		if f.Total != 2 || f.Online != 1 {
			t.Fatalf("%s: want total=2 online=1, got %+v", path, f)
		}
		if f.TotalTHs == nil || *f.TotalTHs <= 0 {
			t.Fatalf("%s: want positive total_ths, got %+v", path, f.TotalTHs)
		}
		if len(f.Miners) != 2 || !f.Miners[0].Online || f.Miners[0].THs == nil || f.Miners[1].Online {
			t.Fatalf("%s: unexpected miners %+v", path, f.Miners)
		}
	}

	check("/api/state")
	check("/api/live?miner=m1")
}
