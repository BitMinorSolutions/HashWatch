package web

import (
	"os/exec"
	"strings"
	"testing"
)

// Fix 2: closest-call meter ticks are placed from the real log scale.
func TestLotteryScaleTicks(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node is not installed")
	}
	js := appJS(t)
	start := strings.Index(js, "// Closest-call meter scale.")
	end := strings.Index(js, "/* ---------------- lottery: odds, tickets, best shares, blocks feed, badges ---------------- */")
	if start < 0 || end <= start {
		t.Fatal("scale helper not found")
	}
	var deps []string
	for _, line := range strings.Split(js, "\n") {
		for _, prefix := range []string{"const isNum =", "const fmt =", "function big(", "const SFX ="} {
			if strings.HasPrefix(line, prefix) {
				deps = append(deps, line)
			}
		}
	}
	test := strings.Join(deps, "\n") + "\n" + js[start:end] + `
const assert = require("assert");
const D = 127e12; // left edge ≈ 127K
const s = lotScaleHTML(D);
const labels = [...s.labels.matchAll(/<span style="left:([0-9.]+)[%"][^>]*>([^<]+)<\/span>/g)].map(m => [+m[1], m[2]]);
assert.equal(labels[0][0], 0);
assert.ok(/^127K$/.test(labels[0][1]), "left edge label " + labels[0][1]);
for (const [x, lab] of labels.slice(1)) {
  const mult = {K:1e3, M:1e6, G:1e9, T:1e12}[lab.slice(-1)] || 1;
  const v = parseFloat(lab) * mult;
  const want = (Math.log10(v / D) + 9) / 9 * 100;
  assert.ok(Math.abs(want - x) < 0.6, lab + " at " + x + "%, scale says " + want.toFixed(2));
}
assert.ok(labels.length >= 4, "several ticks");
// 1M is no longer pinned to the left edge.
assert.ok(!labels.some(([x, lab]) => lab === "1M" && x === 0));
const marks = [...s.marks.matchAll(/left:([0-9.]+)%/g)].map(m => +m[1]);
assert.equal(marks.length, labels.length - 1);
assert.deepEqual(lotScaleHTML(0), {marks: "", labels: ""});
`
	cmd := exec.Command(node, "-e", test)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("node: %v\n%s", err, out)
	}
}

// Fix 1: Mining's "Today … best" no longer falls back to the all-time best.
func TestTodayBestNoAllTimeFallback(t *testing.T) {
	js := appJS(t)
	if strings.Contains(js, `td.best_share ? big(td.best_share, 2) : (best ? big(best, 2) : "—")`) {
		t.Fatal("today best still falls back to the all-time best")
	}
	if !strings.Contains(js, `td.best_share ? big(td.best_share, 2) : "—"`) {
		t.Fatal("today best rendering not found")
	}
}
