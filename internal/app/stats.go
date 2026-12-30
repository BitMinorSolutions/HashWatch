package app

import (
	"encoding/json"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"sort"
	"sync"
	"time"

	"github.com/hashwatch/hashwatch/internal/lottery"
	"github.com/hashwatch/hashwatch/internal/model"
	"github.com/hashwatch/hashwatch/internal/netdata"
)

// Stats keeps each miner's lottery record on this computer: tickets (hashes
// tried), the best-share leaderboard, found blocks, daily totals, streaks and
// badges, and daily/weekly summaries. Nothing here is sent anywhere.
type Stats struct {
	Now    func() time.Time
	Alerts *Alerts
	Net    func() netdata.Snapshot // current network data (zero = unknown)
	Fun    func() FunSettings
	// OnEvent tells the automations about "best" (new personal best) and "block" events.
	OnEvent func(id, kind string)

	dir string
	mu  sync.Mutex
	m   map[string]*MinerStats
}

// ShareRec is one leaderboard entry: the miner's best share of a session.
type ShareRec struct {
	Diff    float64 `json:"diff"`
	T       int64   `json:"t"`
	NetDiff float64 `json:"net_diff,omitempty"` // network difficulty when it was found (0 = unknown)
}

// DayRec is one local calendar day.
type DayRec struct {
	Date       string  `json:"date"` // 2006-01-02, local time
	Hashes     float64 `json:"hashes"`
	OnlineSec  float64 `json:"online_sec"`
	SeenSec    float64 `json:"seen_sec"` // time HashWatch was watching (online or not)
	Expected   float64 `json:"expected"` // sum of λ (expected blocks) for the day
	BestShare  float64 `json:"best_share"`
	Shares     int64   `json:"shares,omitempty"`
	Blocks     int     `json:"blocks"`
	OfflineSec float64 `json:"offline_sec,omitempty"` // seconds the miner was offline or unreachable today

	SeparateOnline    bool    `json:"separate_online,omitempty"`
	LegacyDowntimeSec float64 `json:"legacy_downtime_sec,omitempty"`
}

type Summary struct {
	Kind      string  `json:"kind"` // daily | weekly
	From      string  `json:"from"`
	To        string  `json:"to"`
	AvgTHs    float64 `json:"avg_ths"`
	UptimePct float64 `json:"uptime_pct"`
	BestShare float64 `json:"best_share"`
	Hashes    float64 `json:"hashes"`
	Expected  float64 `json:"expected"`
	Blocks    int     `json:"blocks"`
	T         int64   `json:"t"`
}

type BlockRec struct {
	T     int64   `json:"t"`
	Count float64 `json:"count"` // Found Blocks counter after the find
}

// Highlight is a persisted Mining moment (new best share, etc.).
type Highlight struct {
	Kind  string  `json:"kind"`
	Title string  `json:"title"`
	Value float64 `json:"value,omitempty"`
	T     int64   `json:"t"`
}

const maxHighlights = 30

type MinerStats struct {
	FirstSeen        int64            `json:"first_seen"`
	LastPoll         int64            `json:"last_poll"`
	LastUptime       int64            `json:"last_uptime"`
	SessionBest      float64          `json:"session_best"`
	Leaderboard      []ShareRec       `json:"leaderboard"`
	TicketsAll       float64          `json:"tickets_all"`
	SharesAll        int64            `json:"shares_all,omitempty"`
	SharesAllSeeded  bool             `json:"shares_all_seeded,omitempty"`
	EstimatedDays    int              `json:"estimated_days,omitempty"`
	EstimatedHashes  float64          `json:"estimated_hashes,omitempty"`
	EstimatedShares  int64            `json:"estimated_shares,omitempty"`
	ExpectedAll      float64          `json:"expected_all"`
	Days             []DayRec         `json:"days"`
	Blocks           []BlockRec       `json:"blocks"`
	FoundCounter     float64          `json:"found_counter"`
	HaveFound        bool             `json:"have_found"`
	Badges           map[string]int64 `json:"badges"`
	Summaries        []Summary        `json:"summaries"`
	LastWeekly       string           `json:"last_weekly"`
	LastDailySummary string           `json:"last_daily_summary,omitempty"` // local date 2006-01-02 last 9am briefing was sent
	PBCount          int              `json:"pb_count"`                     // times the personal best was beaten
	LastAccepted     float64          `json:"last_accepted,omitempty"`
	HaveAccepted     bool             `json:"have_accepted,omitempty"`
	Highlights       []Highlight      `json:"highlights,omitempty"`

	// Counter tracking (lottery cleanup): the miner's own running totals.
	HaveGood     bool           `json:"have_good,omitempty"`
	LastGoodPoll int64          `json:"last_good_poll,omitempty"`
	LastTotalMH  float64        `json:"last_total_mh,omitempty"`
	HaveTotalMH  bool           `json:"have_total_mh,omitempty"`
	LastBestRead float64        `json:"last_best_read,omitempty"`
	HaveBestRead bool           `json:"have_best_read,omitempty"`
	LastPollAt   int64          `json:"last_poll_at,omitempty"`
	LastPollOK   bool           `json:"last_poll_ok,omitempty"`
	Health       []HealthSample `json:"health,omitempty"`
	OutageFrom   int64          `json:"outage_from,omitempty"`
	OutageMH     float64        `json:"outage_mh,omitempty"`
	OutageHaveMH bool           `json:"outage_have_mh,omitempty"`
	LastRateHs   float64        `json:"last_rate_hs,omitempty"`

	// Restart warm-up for the hourly pool-credit check.
	HealthWarmUntil     int64 `json:"health_warm_until,omitempty"`
	HealthWarmPending   bool  `json:"health_warm_pending,omitempty"`
	healthLoadedRestart bool
	SkipAcceptedCatchup bool `json:"skip_accepted_catchup,omitempty"`

	LastCounterAt int64              `json:"last_counter_at,omitempty"`
	PendingSeen   map[string]float64 `json:"pending_seen,omitempty"`
}

const (
	leaderMax  = 10
	daysKept   = 120
	maxGap     = 90.0 // seconds; longer gaps between polls aren't counted as hashing time
	streakFrac = 20.0 / 24.0
)

func NewStats(dir string) *Stats {
	return &Stats{dir: dir, m: map[string]*MinerStats{}, Now: time.Now}
}

func (s *Stats) file(id string) string { return filepath.Join(s.dir, "stats-"+id+".json") }

func (s *Stats) get(id string) *MinerStats {
	ms := s.m[id]
	if ms == nil {
		ms = &MinerStats{Badges: map[string]int64{}}
		if b, err := os.ReadFile(s.file(id)); err == nil {
			_ = json.Unmarshal(b, ms)
			// A new HashWatch process loaded previously monitored data.
			ms.healthLoadedRestart = ms.HaveGood || len(ms.Health) > 0
		}
		if ms.Badges == nil {
			ms.Badges = map[string]int64{}
		}
		if ms.FirstSeen > 0 || len(ms.Days) > 0 {
			ms.seedSharesAll(s.Now())
		}
		s.m[id] = ms
	}
	return ms
}

// Save writes every miner's stats.
func (s *Stats) Save() {
	s.mu.Lock()
	defer s.mu.Unlock()
	for id, ms := range s.m {
		b, _ := json.Marshal(ms)
		tmp := s.file(id) + ".tmp"
		if os.WriteFile(tmp, b, 0o600) == nil {
			_ = os.Rename(tmp, s.file(id))
		}
	}
}

// Remove forgets a miner.
func (s *Stats) Remove(id string) {
	s.mu.Lock()
	delete(s.m, id)
	s.mu.Unlock()
	os.Remove(s.file(id))
}

func (ms *MinerStats) day(date string) *DayRec {
	if n := len(ms.Days); n > 0 && ms.Days[n-1].Date == date {
		return &ms.Days[n-1]
	}
	ms.Days = append(ms.Days, DayRec{Date: date, SeparateOnline: true})
	if len(ms.Days) > daysKept {
		ms.Days = ms.Days[len(ms.Days)-daysKept:]
	}
	return &ms.Days[len(ms.Days)-1]
}

// hashrateHs picks the steadiest hashrate the miner reports, in H/s.
func hashrateHs(snap *model.Snapshot) float64 {
	h := snap.Hashrate
	for _, p := range []*float64{h.THs5m, h.THs1m, h.THs15m, h.THs5s, h.THsHero} {
		if p != nil && *p > 0 {
			return *p * 1e12
		}
	}
	return 0
}

// oddsHashrate is the hashrate used for the odds, in H/s: the same live
// headline as the dashboard (GHSspd / ths_hero), then MHS 1m, then MHS 5m.
// A present-but-zero GHSspd is a live reading of "not hashing", not a reason
// to fall back to a share-based average.
func oddsHashrate(snap *model.Snapshot) float64 {
	if snap == nil {
		return 0
	}
	h := snap.Hashrate
	if h.THsHero != nil {
		if *h.THsHero > 0 {
			return *h.THsHero * 1e12
		}
		return 0
	}
	if h.GHsSpd != nil {
		if *h.GHsSpd > 0 {
			return *h.GHsSpd * 1e9
		}
		return 0
	}
	for _, p := range []*float64{h.THs1m, h.THs5m} {
		if p != nil && *p > 0 {
			return *p * 1e12
		}
	}
	return 0
}

type pending struct {
	alerts []Alert
	events []string
}

// Observe updates one miner's record after a poll.
func (s *Stats) Observe(id, name string, snap *model.Snapshot) {
	now := s.Now()
	var net netdata.Snapshot
	if s.Net != nil {
		net = s.Net()
	}
	var fun FunSettings
	if s.Fun != nil {
		fun = s.Fun()
	}
	s.mu.Lock()
	ms := s.get(id)
	p := s.observeLocked(ms, id, name, snap, now, net, fun)
	s.mu.Unlock()
	for _, a := range p.alerts {
		if s.Alerts != nil {
			s.Alerts.Fire(a)
		}
	}
	for _, e := range p.events {
		if s.OnEvent != nil {
			s.OnEvent(id, e)
		}
	}
}

func (s *Stats) observeLocked(ms *MinerStats, id, name string, snap *model.Snapshot, now time.Time, net netdata.Snapshot, fun FunSettings) pending {
	var p pending
	base := Alert{Miner: id, MinerName: name}
	if ms.FirstSeen == 0 {
		ms.FirstSeen = now.Unix()
	}
	ms.seedSharesAll(now)
	date := now.Format("2006-01-02")
	if n := len(ms.Days); n > 0 && ms.Days[n-1].Date != date {
		p.alerts = append(p.alerts, s.rollover(ms, base, now, fun)...)
	}
	for i := range ms.Days {
		ms.Days[i].separateOnline()
	}
	d := ms.day(date)
	rawGap := 0.0 // seconds since the previous poll, however long
	if ms.LastPoll > 0 {
		rawGap = float64(now.Unix() - ms.LastPoll)
		if rawGap < 0 {
			rawGap = 0
		}
	}
	dt := rawGap
	if dt > maxGap {
		dt = 0
	}
	ms.LastPoll = now.Unix()
	d.SeenSec += dt
	if dt > 0 {
		if ms.PendingSeen == nil {
			ms.PendingSeen = map[string]float64{}
		}
		ms.PendingSeen[date] += dt
	}
	restarted := false
	if snap != nil && snap.OK {
		goodGap := 0.0
		if ms.LastGoodPoll > 0 {
			goodGap = math.Max(0, float64(now.Unix()-ms.LastGoodPoll))
		}
		restarted = restartedSince(ms, snap, goodGap)
	}
	prior := priorPoll{outageFrom: ms.OutageFrom, outageMH: ms.OutageMH, outageHaveMH: ms.OutageHaveMH, rate: ms.rateHint()}
	ms.trackDowntime(snap, now, restarted)
	if snap == nil || !snap.OK {
		return p
	}
	goodGap := 0.0
	if ms.LastGoodPoll > 0 {
		goodGap = math.Max(0, float64(now.Unix()-ms.LastGoodPoll))
	}
	firstGood := !ms.HaveGood
	ms.countOnline(snap, now, prior, restarted)
	// Tickets: deltas of the miner's own Total MH counter (see lottery_cleanup.go).
	s.countWork(ms, snap, now, goodGap, restarted, net.Difficulty)
	// countWork may insert daily records for an unmonitored day.
	d = ms.day(date)
	if ms.healthLoadedRestart || restarted {
		ms.HealthWarmUntil = now.Unix() + healthRestartWarmup
		ms.HealthWarmPending = true
		ms.healthLoadedRestart = false
	} else if firstGood && snap.Uptime.Seconds > 0 && snap.Uptime.Seconds < healthRestartWarmup {
		ms.HealthWarmUntil = now.Unix() + healthRestartWarmup - snap.Uptime.Seconds
	}
	ms.sampleHealth(snap, now, restarted)
	// A miner restart resets its session best share.
	if restarted {
		ms.SessionBest = 0
	}
	if up := snap.Uptime.Seconds; up > 0 {
		ms.LastUptime = up
	}
	bootToday := snap.Uptime.Seconds > 0 && snap.Uptime.Seconds <= int64(now.Sub(localMidnight(now)).Seconds())+int64(uptimeSlack)
	// Match countWork: a counter delta across a monitoring gap longer than
	// 48 hours is not attributed. Only the baseline is reset; history is kept.
	if goodGap > maxWorkGap {
		ms.SkipAcceptedCatchup = true
	}
	if acc, ok := fnum(snap.Shares.Accepted); ok {
		switch {
		case !ms.HaveAccepted:
		case ms.SkipAcceptedCatchup && !restarted && acc >= ms.LastAccepted:
			// Discard the catch-up delta; the current counter becomes the baseline.
		case restarted || acc < ms.LastAccepted:
			// New session: the counter restarted at 0, so all of it is new.
			// Shares found before the first poll after the reboot are included.
			if bootToday {
				d.Shares += int64(acc)
				ms.SharesAll += int64(acc)
			} else if ms.LastGoodPoll > 0 {
				// Booted before midnight: only the part since midnight is today's.
				up := float64(snap.Uptime.Seconds)
				since := now.Sub(localMidnight(now)).Seconds()
				if up > 0 && since < up {
					d.Shares += int64(math.Round(acc * since / up))
				}
				ms.SharesAll += int64(acc)
			}
		case acc > ms.LastAccepted:
			delta := int64(acc - ms.LastAccepted)
			d.Shares += delta
			ms.SharesAll += delta
		}
		ms.LastAccepted, ms.HaveAccepted = acc, true
		ms.SkipAcceptedCatchup = false
	}
	prevToday := d.BestShare
	if b, ok := fnum(snap.Shares.BestShare); ok {
		// Daily best: any rise of the session best share counts, and after a
		// reboot today the new session's best share is entirely from today.
		switch {
		case restarted:
			if bootToday && b > d.BestShare {
				d.BestShare = b
			}
		case ms.HaveBestRead && b > ms.LastBestRead:
			if b > d.BestShare {
				d.BestShare = b
			}
		case firstGood && bootToday:
			if b > d.BestShare {
				d.BestShare = b
			}
		}
		ms.LastBestRead, ms.HaveBestRead = b, true
	}
	if b, ok := fnum(snap.Shares.BestShare); ok && b > ms.SessionBest {
		prevPB := 0.0
		if len(ms.Leaderboard) > 0 {
			prevPB = ms.Leaderboard[0].Diff
		}
		first := ms.SessionBest == 0 // first reading after start-up / a miner restart: not a fresh find
		ms.SessionBest = b
		ms.addShare(ShareRec{Diff: b, T: now.Unix(), NetDiff: net.Difficulty})
		pct := ""
		if net.Difficulty > 0 {
			pct = fmt.Sprintf(" That's %s of a block.", pctText(lottery.Closeness(b, net.Difficulty)))
		}
		nearMiss := func() {
			al := base
			al.Kind, al.Level, al.Title = "nearmiss", "good", "Near miss!"
			al.Body = fmt.Sprintf("%s found a share of difficulty %s, above your %s threshold.%s", name, siDiff(b), siDiff(fun.NearMissDiff), pct)
			p.alerts = append(p.alerts, al)
		}
		switch {
		case b > prevPB && prevPB > 0:
			ms.PBCount++
			p.events = append(p.events, "best")
			ms.addHighlight(Highlight{Kind: "best_ever", Title: "New best: " + siDiff(b), Value: b, T: now.Unix()})
			al := base
			al.Kind, al.Level, al.Title = "nearmiss", "celebrate", "New personal best share"
			al.Body = fmt.Sprintf("%s beat its best share ever: %s (was %s).%s", name, siDiff(b), siDiff(prevPB), pct)
			p.alerts = append(p.alerts, al)
		case !first && b > prevToday && prevToday > 0:
			ms.addHighlight(Highlight{Kind: "best_today", Title: "New best today: " + siDiff(b), Value: b, T: now.Unix()})
			p.events = append(p.events, "best_today")
			// A new best today can also be above the near-miss threshold: fire both.
			if fun.NearMissDiff > 0 && b >= fun.NearMissDiff {
				nearMiss()
			}
		case !first && fun.NearMissDiff > 0 && b >= fun.NearMissDiff:
			nearMiss()
		}
	}
	ms.HaveGood, ms.LastGoodPoll = true, now.Unix()
	// Found blocks.
	if v, ok := fnum(snap.Shares.FoundBlocks); ok {
		if ms.HaveFound && v > ms.FoundCounter {
			ms.Blocks = append(ms.Blocks, BlockRec{T: now.Unix(), Count: v})
			d.Blocks += int(v - ms.FoundCounter)
			p.events = append(p.events, "block")
		}
		ms.FoundCounter, ms.HaveFound = v, true
	}
	// Milestones are always recorded so the Mining recap survives a reload.
	// Badge alerts stay behind OPTIONAL:badges.
	if Optional.Badges {
		p.alerts = append(p.alerts, s.badges(ms, base, now, net)...)
	} else {
		s.earnBadges(ms, now, net)
	}
	return p
}

func (ms *MinerStats) addShare(r ShareRec) {
	ms.Leaderboard = append(ms.Leaderboard, r)
	sort.SliceStable(ms.Leaderboard, func(i, j int) bool { return ms.Leaderboard[i].Diff > ms.Leaderboard[j].Diff })
	// one entry per value (the same session best seen twice)
	out := ms.Leaderboard[:0]
	for i, x := range ms.Leaderboard {
		if i > 0 && x.Diff == out[len(out)-1].Diff {
			continue
		}
		out = append(out, x)
	}
	if len(out) > leaderMax {
		out = out[:leaderMax]
	}
	ms.Leaderboard = out
}

// rollover closes the previous day(s) and produces the daily / weekly summary.
func (s *Stats) rollover(ms *MinerStats, base Alert, now time.Time, fun FunSettings) []Alert {
	var out []Alert
	prev := ms.Days[len(ms.Days)-1]
	kind := fun.Summary
	if kind == "" {
		kind = "daily"
	}
	if prev.SeenSec < 300 { // barely watched: nothing worth summarising
		return nil
	}
	mk := func(k string, days []DayRec) Summary {
		sm := Summary{Kind: k, From: days[0].Date, To: days[len(days)-1].Date, T: now.Unix()}
		var on, seen float64
		for _, d := range days {
			sm.Hashes += d.Hashes
			sm.Expected += d.Expected
			sm.Blocks += d.Blocks
			on += d.OnlineSec
			seen += d.SeenSec
			sm.BestShare = math.Max(sm.BestShare, d.BestShare)
		}
		if on > 0 {
			sm.AvgTHs = sm.Hashes / on / 1e12
		}
		if seen > 0 {
			sm.UptimePct = math.Min(100, on/seen*100)
		}
		return sm
	}
	add := func(sm Summary) {
		ms.Summaries = append(ms.Summaries, sm)
		if len(ms.Summaries) > 30 {
			ms.Summaries = ms.Summaries[len(ms.Summaries)-30:]
		}
		al := base
		al.Kind, al.Level = "summary", "info"
		when := "Yesterday"
		if sm.Kind == "weekly" {
			when = "This week"
		}
		al.Title = when + " on " + base.MinerName
		al.Body = fmt.Sprintf("Avg %.2f TH/s · online %.0f%% · %s · %s tickets.", sm.AvgTHs, sm.UptimePct, summaryRecordText(sm), siCount(sm.Hashes))
		if sm.Blocks > 0 {
			al.Body += fmt.Sprintf(" %d block%s found!", sm.Blocks, plural(float64(sm.Blocks), "", "s"))
		}
		out = append(out, al)
	}
	switch kind {
	case "daily":
		add(mk("daily", []DayRec{prev}))
	case "weekly":
		if int(now.Weekday()) == fun.SummaryWeekday && ms.LastWeekly != now.Format("2006-01-02") {
			n := min(7, len(ms.Days))
			add(mk("weekly", ms.Days[len(ms.Days)-n:]))
			ms.LastWeekly = now.Format("2006-01-02")
		}
	}
	return out
}

// Badge is one achievement.
type Badge struct {
	ID       string  `json:"id"`
	Title    string  `json:"title"`
	Desc     string  `json:"desc"`
	Icon     string  `json:"icon"`
	Earned   int64   `json:"earned,omitempty"`
	Progress float64 `json:"progress"` // 0..1
	Hint     string  `json:"hint,omitempty"`
}

type badgeDef struct {
	id, title, desc, icon string
	prog                  func(ms *MinerStats, streak int, net netdata.Snapshot) (float64, string)
}

func best(ms *MinerStats) float64 {
	if len(ms.Leaderboard) == 0 {
		return 0
	}
	return ms.Leaderboard[0].Diff
}

func shareBadge(id, title string, diff float64) badgeDef {
	return badgeDef{id, title, "Find a share of difficulty " + siDiff(diff) + " or more.", "target", func(ms *MinerStats, _ int, _ netdata.Snapshot) (float64, string) {
		b := best(ms)
		if b <= 0 {
			return 0, ""
		}
		return math.Min(1, math.Log10(b)/math.Log10(diff)), "best " + siDiff(b)
	}}
}

func ticketBadge(id, title string, n float64) badgeDef {
	return badgeDef{id, title, "Try " + siCount(n) + " hashes (lottery tickets) in total.", "ticket", func(ms *MinerStats, _ int, _ netdata.Snapshot) (float64, string) {
		return math.Min(1, ms.TicketsAll/n), siCount(ms.TicketsAll) + " so far"
	}}
}

func streakBadge(id, title string, days int) badgeDef {
	return badgeDef{id, title, fmt.Sprintf("Stay online %d days in a row (20 h+ each day).", days), "flame", func(_ *MinerStats, streak int, _ netdata.Snapshot) (float64, string) {
		return math.Min(1, float64(streak)/float64(days)), fmt.Sprintf("%d/%d days", min(streak, days), days)
	}}
}

var badgeDefs = []badgeDef{
	{"first_block", "Block finder", "Find a Bitcoin block. The jackpot.", "trophy", func(ms *MinerStats, _ int, _ netdata.Snapshot) (float64, string) {
		if len(ms.Blocks) > 0 {
			return 1, ""
		}
		return 0, "keep the tickets coming"
	}},
	{"first_day", "Day one", "Watch your miner for a full day.", "sunrise", func(ms *MinerStats, _ int, _ netdata.Snapshot) (float64, string) {
		var on float64
		for _, d := range ms.Days {
			on += d.OnlineSec
		}
		return math.Min(1, on/86400), fmt.Sprintf("%.1f h online", on/3600)
	}},
	streakBadge("streak_7", "One week streak", 7),
	streakBadge("streak_30", "Month streak", 30),
	{"new_pb", "Personal best", "Beat your own best share.", "trending-up", func(ms *MinerStats, _ int, _ netdata.Snapshot) (float64, string) {
		if ms.PBCount > 0 {
			return 1, ""
		}
		return 0, "needs a second, better share"
	}},
	shareBadge("share_1m", "1M share", 1e6),
	shareBadge("share_10m", "10M share", 1e7),
	shareBadge("share_100m", "100M share", 1e8),
	shareBadge("share_1g", "1B share", 1e9),
	shareBadge("share_1t", "Tera share", 1e12),
	ticketBadge("tickets_1e18", "Exa ticket club", 1e18),
	ticketBadge("tickets_1e20", "Hundred exa", 1e20),
	{"close_1e5", "Within 0.001%", "Find a share at least 0.001% of the network difficulty.", "crosshair", func(ms *MinerStats, _ int, net netdata.Snapshot) (float64, string) {
		if net.Difficulty <= 0 || best(ms) <= 0 {
			return 0, "needs network difficulty"
		}
		c := lottery.Closeness(best(ms), net.Difficulty)
		return math.Min(1, c/1e-5), pctText(c) + " so far"
	}},
}

// Streak is consecutive days with ≥20 h online, plus today when today is on track
// (online at least 80% of the time HashWatch has been watching).
func (ms *MinerStats) Streak(now time.Time) int {
	idx := map[string]DayRec{}
	for _, d := range ms.Days {
		idx[d.Date] = d
	}
	n := 0
	if d, ok := idx[now.Format("2006-01-02")]; ok && d.OnlineSec > 0 && d.OnlineSec >= 0.8*d.SeenSec {
		n = 1
	}
	for k := 1; k <= daysKept; k++ {
		d, ok := idx[now.AddDate(0, 0, -k).Format("2006-01-02")]
		if !ok || d.OnlineSec < streakFrac*86400 {
			break
		}
		n++
	}
	return n
}

func (s *Stats) earnBadges(ms *MinerStats, now time.Time, net netdata.Snapshot) []string {
	if ms.Badges == nil {
		ms.Badges = map[string]int64{}
	}
	var earned []string
	streak := ms.Streak(now)
	for _, b := range badgeDefs {
		if ms.Badges[b.id] != 0 {
			continue
		}
		if p, _ := b.prog(ms, streak, net); p >= 1 {
			ms.Badges[b.id] = now.Unix()
			earned = append(earned, b.id)
		}
	}
	return earned
}

func (s *Stats) badges(ms *MinerStats, base Alert, now time.Time, net netdata.Snapshot) []Alert {
	var out []Alert
	for _, id := range s.earnBadges(ms, now, net) {
		title, desc := id, ""
		for _, b := range badgeDefs {
			if b.id == id {
				title, desc = b.title, b.desc
				break
			}
		}
		al := base
		al.Kind, al.Level, al.Title, al.Body = "badge", "good", "Badge earned: "+title, desc
		out = append(out, al)
	}
	return out
}

func (ms *MinerStats) addHighlight(h Highlight) {
	ms.Highlights = append(ms.Highlights, h)
	if len(ms.Highlights) > maxHighlights {
		ms.Highlights = append([]Highlight(nil), ms.Highlights[len(ms.Highlights)-maxHighlights:]...)
	}
}

// View is what the lottery card needs for one miner.
type StatsView struct {
	Leaderboard       []ShareRec  `json:"leaderboard"`
	TicketsAll        float64     `json:"tickets_all"`
	SharesAll         int64       `json:"raw_shares_all"`
	LifetimeShares    float64     `json:"lifetime_shares"`
	LifetimeShareDiff float64     `json:"lifetime_share_difficulty"`
	EstimatedDays     int         `json:"estimated_days,omitempty"`
	EstimatedHashes   float64     `json:"estimated_hashes,omitempty"`
	EstimatedShares   int64       `json:"estimated_shares,omitempty"`
	LifetimeHashes    float64     `json:"lifetime_hashes"`
	LifetimeEstimated bool        `json:"lifetime_estimated,omitempty"`
	LifetimeSince     string      `json:"lifetime_since,omitempty"`
	TicketsDay        float64     `json:"tickets_today"`
	ExpectedAll       float64     `json:"expected_all"`
	ExpectedDay       float64     `json:"expected_today"`
	Today             DayRec      `json:"today"`
	TodayAvgTHs       float64     `json:"today_avg_ths"`
	TodayUpPct        float64     `json:"today_uptime_pct"`
	Blocks            []BlockRec  `json:"blocks"`
	Badges            []Badge     `json:"badges"`
	Streak            int         `json:"streak_days"`
	Summaries         []Summary   `json:"summaries"`
	FirstSeen         int64       `json:"first_seen"`
	Highlights        []Highlight `json:"highlights,omitempty"`
	Milestones        []Badge     `json:"milestones,omitempty"`

	OddsEarned OddsEarned    `json:"odds_earned_today"`
	Health     ShareHealth   `json:"share_health"`
	Downtime   DowntimeToday `json:"downtime_today"`
}

func (s *Stats) View(id string, net netdata.Snapshot) StatsView {
	now := s.Now()
	s.mu.Lock()
	defer s.mu.Unlock()
	ms := s.get(id)
	ms.seedSharesAll(now)
	v := StatsView{Leaderboard: append([]ShareRec(nil), ms.Leaderboard...), TicketsAll: ms.TicketsAll, SharesAll: ms.SharesAll,
		EstimatedDays: ms.EstimatedDays, EstimatedHashes: ms.EstimatedHashes, EstimatedShares: ms.EstimatedShares,
		LifetimeHashes: ms.TicketsAll + ms.EstimatedHashes, LifetimeEstimated: ms.EstimatedDays > 0, LifetimeSince: ms.earliestDate(now.Location()),
		ExpectedAll: ms.ExpectedAll,
		Blocks:      append([]BlockRec(nil), ms.Blocks...), Summaries: append([]Summary(nil), ms.Summaries...), FirstSeen: ms.FirstSeen,
		Highlights: append([]Highlight(nil), ms.Highlights...)}
	if n := len(ms.Days); n > 0 && ms.Days[n-1].Date == now.Format("2006-01-02") {
		v.Today = ms.Days[n-1]
	}
	for i := range v.Highlights {
		v.Highlights[i] = displayHighlight(v.Highlights[i], now)
	}
	v.LifetimeShares = v.LifetimeHashes / (defaultEstPoolDiff * hashesPerDiff1)
	v.LifetimeShareDiff = defaultEstPoolDiff
	v.TicketsDay, v.ExpectedDay = v.Today.Hashes, v.Today.Expected
	if v.Today.OnlineSec > 0 {
		v.TodayAvgTHs = v.Today.Hashes / v.Today.OnlineSec / 1e12
	}
	if v.Today.SeenSec > 0 {
		v.TodayUpPct = math.Min(100, v.Today.OnlineSec/v.Today.SeenSec*100)
	}
	v.Streak = ms.Streak(now)
	v.OddsEarned = OddsEarned{HashesToday: v.TicketsDay, ExpectedToday: v.ExpectedDay}
	if v.ExpectedDay > 0 {
		v.OddsEarned.ChanceToday = -math.Expm1(-v.ExpectedDay)
		v.OddsEarned.OneIn = lottery.OneIn(v.OddsEarned.ChanceToday)
	}
	v.Health = healthView(ms, now)
	v.Downtime = DowntimeToday{OfflineSec: v.Today.OfflineSec + ms.openOutageSec(now)}
	// Older versions could add an unreachable stretch to OnlineSec that was
	// later settled as downtime; leave that legacy stretch out of the average.
	overlap := v.Today.OfflineSec
	if v.Today.SeparateOnline {
		overlap = v.Today.LegacyDowntimeSec
	}
	if hashing := v.Today.OnlineSec - overlap; hashing > 0 {
		v.Downtime.AvgHs = v.Today.Hashes / hashing
	} else if v.Today.OnlineSec > 0 {
		v.Downtime.AvgHs = v.Today.Hashes / v.Today.OnlineSec
	}
	v.Downtime.MissedHashes = v.Downtime.OfflineSec * v.Downtime.AvgHs
	v.Milestones = recapMilestones(ms, v.Streak, net)
	if !Optional.Badges { // OPTIONAL:badges — full badge board stays behind the switch
		return v
	}
	for _, b := range badgeDefs {
		p, hint := b.prog(ms, v.Streak, net)
		bd := Badge{ID: b.id, Title: b.title, Desc: b.desc, Icon: b.icon, Earned: ms.Badges[b.id], Progress: math.Max(0, math.Min(1, p)), Hint: hint}
		if bd.Earned != 0 {
			bd.Progress = 1
		}
		v.Badges = append(v.Badges, bd)
	}
	return v
}

// recapIDs is the small Mining milestone set (share tiers and uptime streaks).
var recapIDs = []string{"share_1m", "share_10m", "share_100m", "share_1g", "streak_7", "streak_30"}

func recapMilestones(ms *MinerStats, streak int, net netdata.Snapshot) []Badge {
	want := map[string]bool{}
	for _, id := range recapIDs {
		want[id] = true
	}
	var out []Badge
	for _, b := range badgeDefs {
		if !want[b.id] {
			continue
		}
		p, hint := b.prog(ms, streak, net)
		bd := Badge{ID: b.id, Title: b.title, Desc: b.desc, Icon: b.icon, Earned: ms.Badges[b.id], Progress: math.Max(0, math.Min(1, p)), Hint: hint}
		if bd.Earned != 0 {
			bd.Progress = 1
		}
		out = append(out, bd)
	}
	return out
}

// ---------------- number words ----------------

func siDiff(v float64) string {
	u := []string{"", "K", "M", "G", "T", "P", "E"}
	i := 0
	for math.Abs(v) >= 1000 && i < len(u)-1 {
		v /= 1000
		i++
	}
	if i == 0 {
		return fmt.Sprintf("%.0f", v)
	}
	return fmt.Sprintf("%.2f%s", v, u[i])
}

func siCount(v float64) string {
	u := []string{"", " thousand", " million", " billion", " trillion", " quadrillion", " quintillion", " sextillion", " septillion"}
	i := 0
	for math.Abs(v) >= 1000 && i < len(u)-1 {
		v /= 1000
		i++
	}
	if i == 0 {
		return fmt.Sprintf("%.0f", v)
	}
	return fmt.Sprintf("%.1f%s", v, u[i])
}

func pctText(f float64) string {
	p := f * 100
	switch {
	case p == 0:
		return "0%"
	case p >= 1:
		return fmt.Sprintf("%.2f%%", p)
	default:
		// enough significant digits to be non-zero
		d := int(math.Ceil(-math.Log10(p))) + 1
		return fmt.Sprintf("%.*f%%", d, p)
	}
}
