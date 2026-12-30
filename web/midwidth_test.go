package web

import (
	"os/exec"
	"strings"
	"testing"
)

func TestMidwidthFormatters(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node is not installed")
	}
	js := appJS(t)
	start := strings.Index(js, "// Add these helpers inside the existing app.js closure.")
	end := strings.Index(js, "/* ---------------- lottery: odds, tickets, best shares, blocks feed, badges ---------------- */")
	if start < 0 || end <= start {
		t.Fatal("mid-width helpers not found")
	}
	var deps []string
	for _, line := range strings.Split(js, string(rune(10))) {
		for _, prefix := range []string{"const esc =", "const isNum =", "const fmt =", "const usd ="} {
			if strings.HasPrefix(line, prefix) {
				deps = append(deps, line)
			}
		}
	}
	test := strings.Join(deps, string(rune(10))) + string(rune(10)) + js[start:end] + string(rune(10)) + `
const assert = require("assert");
for (const [v,want] of [
 [0,"0"],[999,"999"],[1000,"1K"],[3500,"3.5K"],[99960,"100K"],
 [999950,"1M"],[12400000,"12.4M"],[1e9,"1B"],[1e12,"1T"],
 [335e15,"335Q"],[1e18,"1Qi"],[1e21,"1Sx"],[1e24,"1Sp"],
 [null,"—"],[undefined,"—"],["","—"],[NaN,"—"]
]) assert.equal(mwCompact(v),want,"compact "+v);
for (const [v,want] of [
 [1/365,"1 days"],[0.5,"6 months"],[2,"2 years"],[3500,"3,500 years"],
 [9999,"9,999 years"],[10000,"10K years"],[12000,"12K years"],
 [999000,"999K years"],[1200000,"1.2M years"],[0,"—"],[null,"—"]
]) assert.equal(mwTime(v),want,"time "+v);
assert.equal(mwUSD(152245),"$152,245");
assert.equal(mwUSD(1250000),"$1.3M");
assert.equal(mwUSD(null),"—");
for (const [v,want] of [
 [0,"0m"],[59,"0m"],[3599,"59m"],[3600,"1h 0m"],[86399,"23h 59m"],
 [86400,"1d 0h"],[86400+19*3600+19*60,"1d 19h"],
 [34*86400+6*3600+3599,"34d 6h"],[2*86400,"2d 0h"],[-5,"0m"]
]) assert.equal(mwUptime({seconds:v}),want,"uptime "+v);
assert.equal(mwUptime({human:"fallback"}),"fallback");
assert.equal(mwUptime(null),"—");

const relay={endpoint:"192.168.1.182:34255",upstream:"stratum.ckpool.org:3336",protocol:"sv2"};
const pool=(url,r)=>({url,stratum_active:true,...(r?{relay:r}:{})});
let p=mwPool({pools:[pool("stratum+tcp://user:pass@192.168.1.182:34255/private",relay)]},null);
assert.equal(p.label,"Pi relay → ckpool (SV2)");
assert.equal(p.address,"192.168.1.182");
assert.ok(!p.title.includes("private")&&!p.title.includes("pass"));
p=mwPool({pools:[pool("192.168.1.182:34255",{...relay,upstream:""})]},null);
assert.equal(p.label,"Pi relay (SV2)");
p=mwPool({pools:[pool("192.168.1.182:34255",{...relay,upstream:"pool.example.com:3333"})]},null);
assert.equal(p.label,"Pi relay → pool.example.com (SV2)");
p=mwPool({pools:[pool("stratum+tcp://solo.ckpool.org:3333")]},null);
assert.equal(p.label,"ckpool");assert.equal(p.address,"solo.ckpool.org:3333");
p=mwPool({pools:[pool("stratum2+tcp://solo.ckpool.org:3333")]},null);
assert.equal(p.label,"ckpool (SV2)");
p=mwPool({pools:[pool("stratum+tcp://evilckpool.org:3333")]},null);
assert.equal(p.label,"evilckpool.org");assert.equal(p.address,"Port 3333");
p=mwPool({pools:[pool("192.168.1.99")]},null);
assert.equal(p.label,"192.168.1.99");assert.equal(p.address,"");
assert.equal(mwPool({pools:[]},null).label,"—");
assert.equal(mwPool({pools:[]},{height:{pool_url:"stratum+tcp://public-pool.io:21496"}}).label,"Public Pool");
p=mwPool({pools:[
 pool("192.168.1.182:34255",relay),
 {...pool("solo.ckpool.org:3333"),stratum_active:false}
].map((x,i)=>({...x,stratum_active:i===1}))},null);
assert.equal(p.label,"ckpool");
const row=mwPoolRowHTML({...pool("192.168.1.182:34255",relay),stratum_active:false},"<worker>");
assert.ok(row.includes("Pi relay → ckpool (SV2)"));
assert.ok(row.includes("192.168.1.182:34255"));
assert.ok(row.includes("&lt;worker&gt;"));
assert.ok(mwLegendCount("#d4a24a","Stale",2627).includes("2.6K"));
assert.ok(mwLegendCount("#f06363","Rejected",233).includes("Rejected"));
`
	cmd := exec.Command(node, "-e", test)
	cmd.Env = append(cmd.Environ(), "LANG=en_US.UTF-8", "LC_ALL=en_US.UTF-8")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("mid-width formatter tests: %v\n%s", err, out)
	}
}
