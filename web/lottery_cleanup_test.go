package web

import (
	"os/exec"
	"strings"
	"testing"
)

// Closest-call meter ticks are placed from the real log scale: decade ticks
// only, with a "log" tag (lottery/mining cleanup, one implementation).
func TestLotteryScaleTicks(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node is not installed")
	}
	js := appJS(t)
	start := strings.Index(js, "// Closest-call meter scale (")
	end := strings.Index(js, "/* ---------------- lottery: odds, tickets, best shares, blocks feed, badges ---------------- */")
	if start < 0 || end <= start {
		t.Fatal("scale helper not found")
	}
	if strings.Contains(js, "function lotScaleHTML(") {
		t.Fatal("old lotScaleHTML still present; the meter must have one tick implementation")
	}
	var deps []string
	for _, line := range strings.Split(js, "\n") {
		for _, prefix := range []string{"const isNum =", "const fmt =", "function big(", "const SFX ="} {
			if strings.HasPrefix(line, prefix) {
				deps = append(deps, line)
			}
		}
	}
	fs := strings.Index(js, "/* ---------- lottery/mining cleanup: formatting and data access")
	fe := strings.Index(js, "const LC_POOL_DIFF_TIP")
	if fs < 0 || fe <= fs {
		t.Fatal("cleanup formatters not found")
	}
	test := strings.Join(deps, "\n") + "\n" + js[fs:fe] + "\n" + js[start:end] + `
const assert = require("assert");
const D = 127e12; // left edge ≈ 127K
const m = lotScaleTicks(D, {width: 620, fontSize: 12, phone: false});
assert.equal(m.startTxt, "127K");
assert.equal(m.endTxt, "block · 127T");
assert.deepEqual(m.ticks.map(t => t.txt), ["10M", "100M", "1G", "10G", "100G", "1T"]);
for (const t of m.ticks) {
  const want = (Math.log10(t.v / D) + 9) / 9 * 100;
  assert.ok(Math.abs(want - t.pos) < 0.01, t.txt + " at " + t.pos);
  assert.ok(Math.abs(Math.log10(t.v) - Math.round(Math.log10(t.v))) < 1e-9, "decade " + t.v);
}
// 1M sits near 10%, not at the left edge, and is dropped as too close to the start.
assert.ok(!m.ticks.some(t => t.txt === "1M"));
const ph = lotScaleTicks(D, {width: 305, fontSize: 12, phone: true});
assert.deepEqual(ph.ticks.map(t => t.txt), ["100M", "1G", "10G"]);
assert.equal(lotScaleTicks(0).ticks.length, 0);
assert.equal(lcHashes(999.99e15), "999.99Q");
assert.equal(lcUnit(81900, 2), "81.9K");
assert.equal(lcUnit(999990, 2), "999.99K");
`
	cmd := exec.Command(node, "-e", test)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("node: %v\n%s", err, out)
	}
}

// Best share lives only in Lottery: not in the KPI tile, the Mining daily line
// or the Pool & shares footer.
func TestBestShareOnlyInLottery(t *testing.T) {
	js := appJS(t)
	for _, s := range []string{`id="vBest"`, `id="lotBlkDesk"`, `id="feedBlk"`, "Shares &amp; worker"} {
		if strings.Contains(js, s) {
			t.Errorf("removed element still present: %s", s)
		}
	}
	if strings.Contains(js, "· best <b>${td.best_share") {
		t.Fatal("Mining daily line still shows best share")
	}
	if strings.Contains(js, `<div><span>Best share</span><b>${best > 0 ? big(best, 2) : "—"}</b></div>`) {
		t.Fatal("Pool & shares footer still shows best share")
	}
	for _, s := range []string{`class="vitals lc-vitals"`, `id="lcHealth"`, "lc-earned", "Best share vs. a winning ticket"} {
		if !strings.Contains(js, s) {
			t.Errorf("cleanup UI missing %s", s)
		}
	}
}
