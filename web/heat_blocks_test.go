package web

import (
	"encoding/json"
	"os"
	"os/exec"
	"strings"
	"testing"

	"github.com/hashwatch/hashwatch/internal/model"
)

func TestHeatColorsAndFoundBlocks(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node is not installed")
	}
	b, err := os.ReadFile("static/layout-review.js")
	if err != nil {
		t.Fatal(err)
	}
	js := string(b)
	extract := func(from, to string) string {
		a := strings.Index(js, from)
		if a < 0 {
			t.Fatalf("missing %q", from)
		}
		e := strings.Index(js[a:], to)
		if e < 0 {
			t.Fatalf("missing %q", to)
		}
		return js[a : a+e]
	}
	var cases []model.Shares
	for _, n := range []float64{0, 1, 2} {
		n := n
		cases = append(cases, model.Shares{FoundBlocks: &n})
	}
	payload, err := json.Marshal(cases)
	if err != nil {
		t.Fatal(err)
	}
	pre := `
const assert=require('assert');
const window={};
const document={getElementById(){return null},querySelector(){return null},querySelectorAll(){return []}};
let STATE;
const uptimeSeconds=()=>6000, fmtSinceDate=()=>'', safePoolLabel=()=> 'pool';
const insertRankedShare=list=>list;
const verdicts={};
const verdictLevels={}; const setVerdict=(id,level,text)=>{verdicts[id]=text;verdictLevels[id]=level};
const syncLotteryHeader=()=>{},positionMarker=()=>{},renderLotteryStubs=()=>{},fireNewBest=()=>{};
`
	checks := `
const cases=SERVER_SHARES;
const foundTime=new Date(2026,11,30,12,0,0).getTime()/1000;
for(const [i,expected] of ['No block yet · keep hashing','Block found · Dec 30','Block found · 2 blocks won'].entries()){
 STATE={minerId:'mine',workDiff:8192,bestShare:0,addedShares:[],live:{data:{ok:true,hashrate:{ths_hero:5},shares:cases[i]},
  lottery:{stats:{blocks:i?[{t:foundTime,count:i}]:null},blocks:[{height:982342,time:foundTime}]}}};
 updateLottery(readLiveSnapshot());
 assert.equal(verdicts.lrLotVerdict,expected);
 assert.equal(verdictLevels.lrLotVerdict,'ok');
}
STATE.live.data.shares=cases[1];
STATE.live.lottery.stats.blocks=[{t:foundTime,count:1,height:982343}];
updateLottery(readLiveSnapshot());
assert.equal(verdicts.lrLotVerdict,'Block found · #982,343 · Dec 30');
assert.equal(verdictLevels.lrLotVerdict,'ok');
STATE.live.lottery.stats={blocks:null,badges:[{id:'first_block',earned:foundTime-86400}]};
STATE.live.alerts=[{kind:'block',miner:'other',t:foundTime-2*86400},{kind:'block',miner:'mine',t:foundTime}];
assert.equal(foundBlockLabel(1),'Block found · Dec 30');
STATE.live.alerts=[{kind:'block',miner:'other',t:foundTime}];
assert.equal(foundBlockLabel(1),'Block found · Dec 29');
STATE.live.lottery.stats={blocks:null,badges:[]};
assert.equal(foundBlockLabel(1),'Block found');
STATE={workDiff:8192,bestShare:0,addedShares:[],live:{data:{ok:false,shares:cases[1]}}};
assert.equal(readLiveSnapshot().blocksFound,0);
const stops=[[50,'#93d8ff'],[60,'#5ddad2'],[70,'#44d594'],[78,'#cca920'],[85,'#d88e00'],[87,'#e07c2b'],[90,'#e65a5b']];
for(const [c,color] of stops){
 assert.equal(heatColor(c,90).bar,color);
 assert.equal(heatColor(c,90).text,color);
 assert.equal(heatColor(c-10,80).bar,color);
 assert.ok(heatColor(c,90).contrast>=4.5);
}
assert.equal(heatColor(30,90).bar,'#93d8ff');
assert.equal(heatColor(95,90).bar,'#e65a5b');
assert.equal(heatColor(70,null),null);
assert.ok(Math.abs(heatPosition(40,90)-36.5)<1e-9);
assert.equal(heatPosition(90,90),84);
assert.ok(Math.abs(heatPosition(100,90)-93.5)<1e-9);

function make(){
 const classes=new Set(),children=[],props={};
 const e={children,dataset:{},attrs:{},style:{props,setProperty(k,v){props[k]=v}},
  classList:{add(k){classes.add(k)},toggle(k,on){on?classes.add(k):classes.delete(k)},has:k=>classes.has(k)},
  setAttribute(k,v){this.attrs[k]=v},
  appendChild(c){c.parentElement=this;children.push(c);return c},
  remove(){if(this.parentElement){const a=this.parentElement.children;a.splice(a.indexOf(this),1)}},
  querySelector(q){for(const c of children){if('.'+c.className===q)return c;const d=c.querySelector(q);if(d)return d;}return null;},
 };
 return e;
}
document.createElement=()=>make();
const block=make(),bars=make();
block.querySelector=q=>q==='.cbars'?bars:null;
bars.querySelectorAll=()=>bars.children;
document.getElementById=id=>id==='lrChipsBlock'?block:null;
const temps=[60,85,90,92,92];
for(const c of temps){
 const cb=make(),track=make(),fill=make(),value=make();
 fill.className='fill';track.appendChild(fill);
 const trackQuery=track.querySelector.bind(track);track.querySelector=q=>q==='b'?fill:trackQuery(q);
 cb.track=track;cb.fill=fill;cb.value=value;
 cb.querySelector=q=>q==='.cbt'?track:q==='.cv'?value:null;
 bars.appendChild(cb);
}
let fahrenheit=false;
const toUnit=c=>String(Math.round(fahrenheit?c*9/5+32:c));
const unitStr=()=>fahrenheit?' °F':' °C';
STATE={live:{data:{temps:{target:90}}}};
renderChipHeat({off:false,chips:temps});
const colors=()=>bars.children.map(c=>[c.style.props['--heat'],c.style.props['--heat-text'],c.fill.style.height]);
const cColors=colors();
assert.deepEqual(bars.children.map(c=>c.classList.has('hot')),[false,false,false,true,false]);
assert.deepEqual(bars.children.map(c=>c.value.innerHTML.includes('heat-warning')),[false,true,true,true,true]);
assert.deepEqual(bars.children.map(c=>!!c.fill.querySelector('.heat-cap')),[false,false,true,true,true]);
assert.equal(bars.children[0].track.querySelector('.heat-limit').style.bottom,'84%');
assert.equal(bars.children[3].attrs['aria-label'],'Chip 4: 92 °C, hottest chip, at or above limit');
fahrenheit=true;
renderChipHeat({off:false,chips:temps});
assert.deepEqual(colors(),cColors);
assert.ok(bars.children[3].value.innerHTML.includes('<span>198</span>'));
assert.equal(bars.children[0].track.querySelector('.heat-limit').title,'Limit 194 °F');
STATE.live.data.temps={};
renderChipHeat({off:false,chips:temps});
for(const c of bars.children){
 assert.equal(c.style.props['--heat'],'#9aa0a9');
 assert.equal(c.style.props['--heat-text'],'#9aa0a9');
 assert.ok(!c.track.querySelector('.heat-limit')&&!c.fill.querySelector('.heat-cap'));
 assert.ok(!c.value.innerHTML.includes('heat-warning'));
}
`
	test := pre + extract("  function readLiveSnapshot()", "  function updateHero(s)") + "\n" +
		extract("  /* Chip heat scale.", "  function updateHealth(s)") + "\n" +
		extract("  function foundBlockLabel(count)", "  // Smooth live Tickets today") + "\n" +
		strings.ReplaceAll(checks, "SERVER_SHARES", string(payload))
	cmd := exec.Command(node, "-")
	cmd.Stdin = strings.NewReader(test)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("node error: %v: %s", err, out)
	}
}
