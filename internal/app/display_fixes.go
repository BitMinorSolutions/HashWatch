package app

import (
	"encoding/json"
	"math"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/hashwatch/hashwatch/internal/model"
)

// counterActiveWindow is how long a Total MH increase still proves the miner
// is hashing when its hashrate reading is missing or momentarily zero.
const counterActiveWindow = 120.0

func positive(p *float64) bool {
	return p != nil && *p > 0 && !math.IsNaN(*p) && !math.IsInf(*p, 0)
}

// pollingHashrate reports whether the miner currently reports a nonzero
// hashrate. The live headline wins: longer averages can stay nonzero for a
// while after the miner stops.
func pollingHashrate(h model.Hashrate) bool {
	if live := h.LiveTHs(); live != nil {
		return positive(live)
	}
	for _, p := range []*float64{h.THs5s, h.THs5m, h.THs15m} {
		if positive(p) {
			return true
		}
	}
	return false
}

type priorPoll struct {
	outageFrom   int64
	outageMH     float64
	outageHaveMH bool
	rate         float64
}

// countOnline adds the observed time since the previous good poll when the
// miner responded and is hashing. It is independent of when the Total MH
// counter happens to advance. Must run before countWork updates the counters.
func (ms *MinerStats) countOnline(snap *model.Snapshot, now time.Time, prior priorPoll, restarted bool) {
	pending := ms.PendingSeen
	ms.PendingSeen = nil

	increased := false
	if mh, ok := fnum(snap.Shares.TotalMH); ok {
		if restarted {
			increased = mh > 0
			ms.LastCounterAt = 0
		} else if ms.HaveGood && ms.HaveTotalMH {
			increased = mh > ms.LastTotalMH
		}
	}
	if increased {
		ms.LastCounterAt = now.Unix()
	}
	if !ms.HaveGood {
		return
	}
	var observed float64
	for _, sec := range pending {
		observed += sec
	}
	if observed <= 0 {
		return
	}

	counterRecent := ms.LastCounterAt > 0 && now.Unix() >= ms.LastCounterAt &&
		float64(now.Unix()-ms.LastCounterAt) <= counterActiveWindow
	active := pollingHashrate(snap.Hashrate) || counterRecent

	online := 0.0
	switch {
	case restarted:
		up := float64(snap.Uptime.Seconds)
		if up > 0 {
			if active {
				online = math.Min(observed, up)
			}
		} else if active && prior.outageFrom == 0 {
			online = observed
		}
	case prior.outageFrom > 0:
		gap := float64(now.Unix() - prior.outageFrom)
		mh, haveMH := fnum(snap.Shares.TotalMH)
		keptHashing := gap > 0 && gap <= maxWorkGap && haveMH && prior.outageHaveMH &&
			mh > prior.outageMH && (mh-prior.outageMH)*1e6 >= 0.25*prior.rate*gap
		if keptHashing {
			// Only HashWatch's connection failed; the miner kept hashing.
			online = observed
		}
	default:
		if active {
			online = observed
		}
	}
	if online <= 0 {
		return
	}

	// Fill the latest observed time first, so after a restart the online part
	// lands on the day the miner came back.
	dates := make([]string, 0, len(pending))
	for date := range pending {
		dates = append(dates, date)
	}
	sortStringsDesc(dates)
	for _, date := range dates {
		if online <= 0 {
			break
		}
		add := math.Min(pending[date], online)
		for i := range ms.Days {
			if ms.Days[i].Date == date {
				ms.Days[i].OnlineSec += add
				break
			}
		}
		online -= add
	}
}

func sortStringsDesc(s []string) {
	sort.Sort(sort.Reverse(sort.StringSlice(s)))
}

func (d *DayRec) separateOnline() {
	if !d.SeparateOnline {
		d.SeparateOnline = true
		// Older versions could add an outage to both online time and downtime.
		d.LegacyDowntimeSec = d.OfflineSec
	}
}

func recordValue(v float64) *float64 {
	if v > 0 && !math.IsNaN(v) && !math.IsInf(v, 0) {
		return &v
	}
	return nil
}

func summaryRecordText(sm Summary) string {
	if recordValue(sm.BestShare) != nil {
		return "best share " + siDiff(sm.BestShare)
	}
	if sm.Kind == "weekly" {
		return "No new record this week"
	}
	return "No new record yesterday"
}

var zeroSummaryRecord = regexp.MustCompile("best share 0(?:\\.0+)?( ?[·.]|$)")

// displayAlert rewrites summary alerts saved by older versions. Stored alerts
// are not changed.
func displayAlert(a Alert) Alert {
	if a.Kind != "summary" {
		return a
	}
	text := "No new record yesterday"
	switch {
	case strings.HasPrefix(a.Title, "This week on "):
		text = "No new record this week"
	case strings.HasPrefix(a.Title, "Daily summary"):
		text = "No new record in the last 24 hours"
	}
	a.Body = zeroSummaryRecord.ReplaceAllStringFunc(a.Body, func(m string) string {
		return text + zeroSummaryRecord.FindStringSubmatch(m)[1]
	})
	return a
}

func displayHighlight(h Highlight, now time.Time) Highlight {
	if (h.Kind == "best_today" || h.Kind == "best_ever") && !(h.Value > 0) {
		if h.Kind == "best_today" && time.Unix(h.T, 0).In(now.Location()).Format("2006-01-02") == now.Format("2006-01-02") {
			h.Title = "No new record today"
		} else {
			h.Title = "No new record"
		}
		h.Value = 0
	}
	return h
}

type dayAPI DayRec

func dayForAPI(d DayRec) any {
	type out struct {
		dayAPI
		BestShare         *float64        `json:"best_share"`
		NoNewRecord       bool            `json:"no_new_record"`
		SeparateOnline    json.RawMessage `json:"separate_online,omitempty"`
		LegacyDowntimeSec json.RawMessage `json:"legacy_downtime_sec,omitempty"`
	}
	v := recordValue(d.BestShare)
	return out{dayAPI: dayAPI(d), BestShare: v, NoNewRecord: d.Date != "" && v == nil}
}

type summaryAPI Summary

func summaryForAPI(s Summary) any {
	type out struct {
		summaryAPI
		BestShare   *float64 `json:"best_share"`
		NoNewRecord bool     `json:"no_new_record"`
	}
	v := recordValue(s.BestShare)
	return out{summaryAPI: summaryAPI(s), BestShare: v, NoNewRecord: v == nil}
}

// MarshalJSON sends null, plus no_new_record, when a day or summary has no new
// record. The stats file on disk keeps its existing numeric format.
func (v StatsView) MarshalJSON() ([]byte, error) {
	type plain StatsView
	var summaries []any
	if v.Summaries != nil {
		summaries = make([]any, len(v.Summaries))
		for i, s := range v.Summaries {
			summaries[i] = summaryForAPI(s)
		}
	}
	return json.Marshal(struct {
		plain
		Today     any `json:"today"`
		Summaries any `json:"summaries"`
	}{plain: plain(v), Today: dayForAPI(v.Today), Summaries: summaries})
}

func setHealthCoverage(w *HealthWindow, first, now, window int64) {
	complete := first <= now-window
	w.Complete = &complete
	if !complete {
		w.FullAt = first + window
	}
}
