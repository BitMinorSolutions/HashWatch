package web

import (
	"os"
	"os/exec"
	"strings"
	"testing"
)

func TestLayoutReviewConsistentReadings(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node is not installed")
	}
	b, err := os.ReadFile("static/layout-review.js")
	if err != nil {
		t.Fatal(err)
	}
	js := string(b)
	extract := func(src, from, to string) string {
		a := strings.Index(src, from)
		if a < 0 {
			t.Fatalf("missing %q", from)
		}
		e := strings.Index(src[a:], to)
		if e < 0 {
			t.Fatalf("missing %q", to)
		}
		return src[a : a+e]
	}
	app := appJS(t)
	const pre = `
const assert = require('assert');
const elements = {};
const document = {
  getElementById(id) { return elements[id] || null; },
  querySelector() { return null; },
  querySelectorAll() { return []; }
};
let STATE;
const uptimeSeconds = () => 6000;
const fmtSinceDate = () => '';
const safePoolLabel = () => 'pool';
const insertRankedShare = (list, e) => list.concat([e]).sort((a,b) => b.diff-a.diff).slice(0,3);
const verdicts = {};
const setVerdict = (id, level, text) => { verdicts[id] = {level, text}; };
const unitStr = () => ' °C', unitBare = () => '°C';
const toUnit = (v, d=0) => d ? Number(v).toFixed(d) : String(Math.round(v));
const syncChipBarUnits = () => {};
const fmtCompactDiff = String, escHtml = String;
const renderChipHeat = () => {}, watchHeat = () => {};
const restartText = () => '', lifetimeHashes = String, fmtCompactCount = String;
`
	const checks = `
function load(chips, temps, health) {
  STATE = {live:{
    data:{ok:true, hashrate:{ths_hero:5}, temps:temps || {max:68,avg:66,target:90},
      chips:chips ? {temps:chips} : undefined, fan:{rpm:3000},
      pools:[{status:'Alive',stratum_active:true,work_difficulty:8192}],
      shares:{accepted:271509,stale:2627,rejected:233}},
    lottery:{stats:{share_health:health,leaderboard:[{diff:100,t:1}]},
      odds:{per_day:0.01,per_year:0.5,one_in_per_day:100,best_share:200},
      reward:{subsidy_sat:312500000,fees_sat:2000000}}},
    bestShare:0, addedShares:[]};
  return readLiveSnapshot();
}
const normal = [64,65,65,66,64,65,67,66,65,64,65,66];
let s = load(normal);
assert.equal(s.maxC,67); assert.equal(s.hotIdx,7);
assert.equal(s.avgC, normal.reduce((a,b)=>a+b,0)/normal.length);
updateHealth(s);
assert.equal(verdicts.lrHealthVerdict.level,'ok');

s = load([65,85,64]); updateHealth(s);
assert.equal(verdicts.lrHealthVerdict.level,'warn');
assert.ok(verdicts.lrHealthVerdict.text.includes('chip 2 at 85'));
s = load([65,89.9,64]); updateHealth(s);
assert.equal(verdicts.lrHealthVerdict.level,'warn');
s = load([88,91,91,89,88,88,92,91,91,87]); updateHealth(s);
assert.equal(verdicts.lrHealthVerdict.level,'bad');
assert.ok(verdicts.lrHealthVerdict.text.includes('chip 7 at 92'));
s = load([65,90]); updateHealth(s);
assert.equal(verdicts.lrHealthVerdict.level,'bad');

s = load(null,{max:86,avg:80,target:90}); updateHealth(s);
assert.equal(s.maxC,86); assert.equal(s.avgC,80);
assert.equal(verdicts.lrHealthVerdict.level,'warn');
s = load([65,null,66]);
assert.deepEqual(s.chips,[65,66]);

s = load([65],null,{available:true,status:'ok',h1:{ratio:.995,samples:3},since_boot:{ratio:.99}});
assert.ok(Math.abs(s.credited-99.5)<1e-9);
s = load([65],null,{available:true,status:'ok',h1:{ratio:0,samples:0},since_boot:{ratio:.999}});
assert.equal(s.credited,null);
assert.ok(Math.abs(s.creditedSinceRestart-99.9)<1e-9);
elements.lrMpRows = {innerHTML:''};
updateMiningPool(s);
assert.ok(elements.lrMpRows.innerHTML.includes('Pool credited · last hour'));
assert.ok(elements.lrMpRows.innerHTML.includes('99.90% since restart'));
assert.equal(verdicts.lrMpVerdict.level,'ok');

s = load([65],null,{available:true,status:'ok',h1:{ratio:.9488,samples:90,expected_diff:10000},since_boot:{ratio:.9968}});
updateMiningPool(s);
assert.equal(verdicts.lrMpVerdict.level,'ok');
assert.ok(elements.lrMpRows.innerHTML.includes('94.88%'));
assert.ok(elements.lrMpRows.innerHTML.includes('99.68% since restart'));

s = load([65],null,{available:true,status:'ok',warming_up:true,h1:{ratio:0,samples:0,expected_diff:0},since_boot:{ratio:.9968}});
updateMiningPool(s);
assert.equal(s.credited,null);
assert.equal(verdicts.lrMpVerdict.level,'ok');

s = load([65],null,{available:true,status:'warn',h1:{ratio:0,samples:120,expected_diff:10000},since_boot:{ratio:.9}});
updateMiningPool(s);
assert.equal(s.credited,0);
assert.equal(verdicts.lrMpVerdict.level,'warn');

load([65],null,null);
const lifeTotal = 7527620647779572000 + 8320518955735388000;
STATE.live.lottery.stats = {tickets_all:7527620647779572000,estimated_hashes:8320518955735388000,
  lifetime_hashes:lifeTotal,raw_shares_all:759314,shares_all:759314,estimated_days:19,lifetime_estimated:true};
s = readLiveSnapshot();
assert.equal(s.lifetimeHashesVal,lifeTotal);
assert.equal(s.sharesAllVal,lifeTotal/(8192*4294967296));
updateMiningPool(s);
assert.ok(elements.lrMpRows.innerHTML.includes("shares (at today's share size)"));
assert.ok(elements.lrMpRows.innerHTML.includes("This miner's lifetime"));
assert.ok(elements.lrMpRows.innerHTML.includes("This miner's lifetime shares = "));
assert.ok(elements.lrMpRows.innerHTML.includes("this miner's lifetime hashes ("));
assert.ok(elements.lrMpRows.innerHTML.includes("This converts this miner's lifetime work"));
assert.ok(elements.lrMpRows.innerHTML.includes('19 days estimated'));
assert.ok(elements.lrMpRows.innerHTML.includes('8,192'));
assert.ok(elements.lrMpRows.innerHTML.includes('Dec 4–14 and Dec 19–26'));
assert.ok(!elements.lrMpRows.innerHTML.includes('759314'));
delete STATE.live.lottery.stats.lifetime_hashes;
s = readLiveSnapshot();
assert.equal(s.sharesAllVal,lifeTotal/(8192*4294967296));

s = load([65],null,{available:true,status:'warn',h1:{ratio:.95,samples:3}});
updateMiningPool(s);
assert.equal(verdicts.lrMpVerdict.level,'warn');
s = load([65],null,null);
assert.equal(s.credited,null);
updateMiningPool(s);
assert.ok(!elements.lrMpRows.innerHTML.includes('98.96%'));


// High mode with firmware overreporting and no rejected shares: no warning.
s = load([65],null,{available:true,status:'ok',h1:{ratio:.94,samples:120,expected_diff:10000,credited_diff:9400,rejected_diff:0,stale_diff:0},since_boot:{ratio:.9968}});
STATE.live.pace={actual_per_min:10.5,expected_per_min:11.3,status:'on_pace',window_sec:3600};
s=readLiveSnapshot(); updateMiningPool(s);
assert.equal(verdicts.lrMpVerdict.level,'ok');
assert.ok(!verdicts.lrMpVerdict.text.includes('Pool is crediting less than expected'));
assert.ok(elements.lrMpRows.innerHTML.includes('94.00%'));
assert.ok(elements.lrMpRows.innerHTML.includes('Miner reports about 6% more than its shares prove (firmware estimate)'));
assert.ok(elements.lrMpRows.innerHTML.includes('credited ÷ the work the miner reports'));
assert.ok(elements.lrMpRows.innerHTML.includes('last hour · 10.5 shares/min · expected 11.3'));
assert.ok(elements.lrMpRows.innerHTML.includes('average hashrate over the same samples'));

// The same low credit can accompany real, sustained loss.
s = load([65],null,{available:true,status:'warn',h1:{ratio:.94,samples:120,expected_diff:10000,credited_diff:9400,rejected_diff:300,stale_diff:300}});
STATE.live.pace={actual_per_min:10.5,expected_per_min:11.3,status:'on_pace',window_sec:3600};
s=readLiveSnapshot(); updateMiningPool(s);
assert.equal(verdicts.lrMpVerdict.level,'warn');
assert.equal(verdicts.lrMpVerdict.text,'Pool is crediting less than expected · 6.0% rejected or stale over the last hour');

s = load([65],null,{available:true,status:'ok',h1:{ratio:.98,samples:120,expected_diff:10000}});
STATE.live.pace={actual_per_min:5,expected_per_min:11.3,status:'on_pace',window_sec:0};
s=readLiveSnapshot(); updateMiningPool(s);
assert.equal(verdicts.lrMpVerdict.level,'ok');
assert.ok(!elements.lrMpRows.innerHTML.includes('firmware estimate'));
assert.ok(elements.lrMpRows.innerHTML.includes('since restart · 5.0 shares/min · expected 11.3'));

// Lagging pace remains visible, but is not described as a pool-credit problem.
STATE.live.pace={actual_per_min:5,expected_per_min:11.3,status:'lagging',window_sec:3600};
s=readLiveSnapshot(); updateMiningPool(s);
assert.ok(verdicts.lrMpVerdict.text.startsWith('Share pace is lagging'));

// Old rejected shares since boot do not override the last hour.
s = load([65],null,{available:true,status:'ok',h1:{ratio:1,samples:120,expected_diff:10000}});
STATE.live.data.shares={accepted:10,rejected:100,stale:100};
STATE.live.pace={actual_per_min:10.5,expected_per_min:11.3,status:'on_pace',window_sec:3600};
s=readLiveSnapshot(); updateMiningPool(s);
assert.equal(verdicts.lrMpVerdict.level,'ok');

assert.equal(s.bestShare,200); assert.equal(s.leaderboard[0].diff,200);
assert.equal(s.chanceDay,.01); assert.equal(s.chanceYear,.5);
assert.equal(s.feesBtc,.02);
`
	const chart = `
const window = {};
const S = {range:3600, hist:[]};
const isNum = v => v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v));
const chart = {svg:null, width:800, height:140, get clientWidth(){return this.width}, get clientHeight(){return this.height},
  querySelector(){return this.svg}};
const $ = () => chart;
const lcCloseHealthTip = () => {};
window.addEventListener = () => {};
let draws = 0;
function v3HeroChart(el) {
  draws++;
  el.svg = {viewBox:{baseVal:{width:el.clientWidth,height:el.clientHeight}},
    drawnPath: S.hist.length >= 2, querySelector(){return this.drawnPath ? {} : null;}};
}
`
	const chartChecks = `
window.hwDrawHeroChart();
assert.equal(draws,1);
window.hwDrawHeroChart();
assert.equal(draws,1);
S.hist = [{t:Date.now()/1000,hhero:5},{t:Date.now()/1000+1,hhero:5}];
window.hwDrawHeroChart();
assert.equal(draws,2);
chart.width=1000;
window.hwDrawHeroChart();
assert.equal(draws,3);
chart.svg=null;
window.hwDrawHeroChart();
assert.equal(draws,4);
`
	test := pre + extract(js, "  function readLiveSnapshot()", "  function updateHero(s)") + "\n" +
		extract(js, "  function updateHealth(s)", "  /* ---------------- Lottery") + "\n" + checks + chart +
		extract(app, "window.hwDrawHeroChart = ", `window.addEventListener("resize", lcCloseHealthTip);`) + chartChecks
	cmd := exec.Command(node, "-")
	cmd.Stdin = strings.NewReader(test)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("node error: %v: %s", err, out)
	}
}
