package cgminer

import (
	"strings"
	"testing"
	"time"

	"github.com/hashwatch/hashwatch/internal/sim"
)

func TestSoftParamAndAllowList(t *testing.T) {
	p, err := SoftParam(false, 1753867860)
	if err != nil || p != "0,softoff,1:1753867860" {
		t.Fatalf("%q %v", p, err)
	}
	p, err = SoftParam(true, 1753868060)
	if err != nil || p != "0,softon,1:1753868060" {
		t.Fatalf("%q %v", p, err)
	}
	for _, at := range []int64{0, 4, 999_999_999, 10_000_000_000} {
		if _, err := SoftParam(false, at); err == nil {
			t.Errorf("accepted %d", at)
		}
	}
	for _, ok := range []string{"0,softoff,1:1753867860", "0,softon,1:1753868060"} {
		if !AllowedCommand("ascset", ok) {
			t.Errorf("%q should be allowed", ok)
		}
	}
	for _, bad := range []string{"0,softoff,1:0", "0,softoff,0:1753867860", "0,softoff,1:17538678600", "0,softoff,1: 1753867860",
		"0,softoff,1:1753867860,reboot", "1,softoff,1:1753867860", "0,softoff,2:1753867860", "0,softoff", "0,softon,1:0753867860"} {
		if AllowedCommand("ascset", bad) {
			t.Errorf("%q should be refused", bad)
		}
	}
}

func TestStandbyAgainstSimulator(t *testing.T) {
	m := sim.New()
	m.Nano3S = true
	m.SetTemp(70)
	ln, err := m.Listen("127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	addr := ln.Addr().String()
	// A time that isn't in the future is refused, as reported for the Avalon Q.
	if res, err := SoftOff(addr, time.Now().Unix()-1); err != nil || res.OK || !strings.Contains(res.Message, "too short") {
		t.Fatalf("past softoff: %+v %v", res, err)
	}
	at := time.Now().Unix() + 1
	res, err := SoftOff(addr, at)
	if err != nil || !res.OK || res.Status != "I" || !strings.Contains(res.Message, "success softoff") {
		t.Fatalf("softoff: %+v %v", res, err)
	}
	time.Sleep(1100 * time.Millisecond)
	for time.Now().Unix() <= at {
		time.Sleep(50 * time.Millisecond)
	}
	s := Fetch(addr, 2*time.Second)
	if !m.InStandby() || s.Errors.SoftOff == nil || *s.Errors.SoftOff != 1 {
		t.Fatalf("not in standby: %v %+v", m.InStandby(), s.Errors.SoftOff)
	}
	if s.Hashrate.GHsSpd != nil && *s.Hashrate.GHsSpd > 0 {
		t.Fatalf("still hashing in standby: %v", *s.Hashrate.GHsSpd)
	}
	// workmode is refused while in standby
	if res, _ := SetWorkMode(addr, 2); res.OK {
		t.Fatal("workmode accepted in standby")
	}
	res, err = SoftOn(addr, time.Now().Unix()+1)
	if err != nil || !res.OK || !strings.Contains(res.Message, "success softon") {
		t.Fatalf("softon: %+v %v", res, err)
	}
	time.Sleep(2100 * time.Millisecond)
	if m.InStandby() {
		t.Fatal("still in standby after softon")
	}
	if res, err := SetWorkMode(addr, 2); err != nil || !res.OK {
		t.Fatalf("workmode after wake: %+v %v", res, err)
	}
}

func TestSoftOffUnknownOptionSim(t *testing.T) {
	m := sim.New()
	m.Nano3S, m.NoSoft = true, true
	ln, err := m.Listen("127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	addr := ln.Addr().String()
	res, err := SoftOff(addr, time.Now().Unix()+SoftLead)
	if err != nil || res.OK || res.Status != "E" || res.Message != "ASC 0 set failed: Unknown option: softoff" {
		t.Fatalf("%+v %v", res, err)
	}
}
