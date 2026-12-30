package web

import (
	"os"
	"os/exec"
	"strings"
	"testing"
)

func TestDisplayFixesFrontend(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node is not installed")
	}
	js := appJS(t)
	extract := func(from, to string) string {
		a := strings.Index(js, from)
		if a < 0 {
			t.Fatalf("missing %q", from)
		}
		b := strings.Index(js[a:], to)
		if b < 0 {
			t.Fatalf("missing %q", to)
		}
		return js[a : a+b]
	}
	var deps []string
	for _, line := range strings.Split(js, "\n") {
		for _, prefix := range []string{"const isNum =", "const fmt =", "const SFX =", "function big("} {
			if strings.HasPrefix(line, prefix) {
				deps = append(deps, line)
			}
		}
	}
	test := "const assert = require('assert');\nconst S = {};\nconst line = {dataset:{}, removeAttribute() {}, setAttribute() {}}; const lcSyncHealthTip = () => {};\nconst $ = () => line;\nconst esc = s => String(s);\n" +
		strings.Join(deps, "\n") + "\n" +
		extract("function si(", "function rel(") +
		extract("/* ---------- display fixes: daily records", "/* ---------------- alerts ---------------- */") + "\n" +
		extract("function lcDown(", "function lcTick(") + "\n" +
		extract("function lcShareHealth()", "const LC_POOL_DIFF_TIP") + "\n" +
		extract("function lcHealthLine(off)", "// Closest-call meter scale (") + "\n" + `
assert.equal(recordText({best_share:null, no_new_record:true}), "No new record today");
assert.equal(recordText({best_share:0}), "No new record today");
assert.equal(recordText({best_share:0}, "yesterday"), "No new record yesterday");
assert.equal(recordText({best_share:1.89e8}), "best share 189M");
assert.equal(labeledRecordText({best_share:null, no_new_record:true}), "No new record");
assert.equal(labeledRecordText({best_share:1.89e8}), "best share 189M");
assert.equal(sumSegments(["<b>Yesterday</b>", "No new record", "400P tickets"]), '<span class="sum-seg"><b>Yesterday</b></span>\u00a0· <span class="sum-seg">No new record</span>\u00a0· <span class="sum-seg">400P tickets</span>');
assert.equal(shareDiff(0), "—");
assert.equal(shareDiff(null), "—");
assert.equal(shareDiff(2e9), "2.00G");
assert.equal(displayAlertBody({kind:"summary", title:"Yesterday on Nano", body:"Avg 5 · best share 0 · 3 tickets."}), "Avg 5 · No new record yesterday · 3 tickets.");
assert.equal(displayAlertBody({kind:"summary", title:"Yesterday on Nano", body:"best share 189M · 3 tickets."}), "best share 189M · 3 tickets.");

const fullAt = Date.UTC(2026, 11, 30, 2, 23) / 1000; // 9:23 PM ET
const set = h => { S.lot = {stats:{share_health:h}}; lcHealthLine(false); return line.dataset.tip; };
let tip = set({available:true, status:"ok", h1:{ratio:1, samples:16, span_sec:480, complete:false, full_at:fullAt}, since_boot:{ratio:1}});
assert.equal(tip, "Credited ÷ the work the miner reports. Showing the last 8 min; a full 1-hour window is ready at 9:23 PM. Warnings wait for a full hour of data. A warning needs rejected and stale shares above 2% of submitted work for a full hour, with both halves above 2%.");
assert.equal(line.title, undefined);

tip = set({available:true, status:"ok", h1:{ratio:0, samples:0, span_sec:0, complete:false, full_at:fullAt}, since_boot:{ratio:1, span_sec:90000}});
assert.ok(tip.includes("since the miner started"), tip);
assert.ok(tip.includes("under a minute of data"), tip);
assert.ok(tip.includes("Warnings wait for a full hour of data."), tip);

tip = set({available:true, status:"ok", h1:{ratio:1, samples:120, span_sec:3600, complete:true}, since_boot:{ratio:1}});
assert.equal(tip, "Last hour: credited ÷ the work the miner reports. A warning needs rejected and stale shares above 2% of submitted work for a full hour, with both halves above 2%.");

const dayWindow = lcHealthWindow({span_sec:5*3600+30*60, complete:false, full_at:fullAt}, 86400);
assert.equal(dayWindow.text, "last 5h 30 min · full 24h at Dec 29, 9:23 PM");
assert.equal(lcHealthWindow({span_sec:86400, complete:true}, 86400).text, "last 24h");
`
	cmd := exec.Command(node, "-e", test)
	cmd.Env = append(os.Environ(), "TZ=America/New_York")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("node error: %v: %s", err, out)
	}
}
