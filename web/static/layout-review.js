/* HashWatch Verdict-First Dashboard Layout (production)
   Implements Designer's approved LAYOUT-REVIEW-SPEC.md:
   - Verdict pill per section (Hashrate, Miner health, Mining & pool, Lottery)
   - Strict 4-size type scale (12/14/20/40) & 8px rhythm
   - Two-column desktop grid (>=1280px), single-column mobile order:
     Hashrate -> Miner health -> Mining & pool -> Lottery -> Controls -> Device (last)
   - Miner health: 2x2 inset tiles + elevated per-chip bars, ZERO line graphs
   - Mining & pool: 4 plain rows + 420px Details drawer (bottom sheet on mobile)
   - Lottery ("The Draw"): live Tickets counter, odds popover, Closest call meter
     with share ticks & new-best celebration, live top-3 ticket stubs
   - Reactive °C / °F display unit (default °C, persisted via Settings > Display) */
(() => {
  if (!document.body.classList.contains("lr-on")) return;

  const ICON = {
    health: '<svg class="i" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M22 12h-4l-3 9L9 3l-3 9H2"/></svg>',
    mp: '<svg class="i" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2 3 7v10l9 5 9-5V7z"/><path d="M3 7l9 5 9-5M12 12v10"/></svg>',
    chev: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>'
  };

  const STATE = {
    minerId: null,
    live: null,
    state: null,
    workDiff: 8192,
    lastAccepted: null,
    lastBestToday: null,
    hydrated: false,
    tixBase: 0,
    tixSyncMs: Date.now(),
    bestShare: 0,
    blockTarget: 127e12,
    addedShares: [],
    activeDrawer: null,
    globalsWired: false,
    reducedMotion: !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches)
  };

  if (window.matchMedia) {
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const onMq = (e) => { STATE.reducedMotion = !!e.matches; };
    if (mq.addEventListener) mq.addEventListener("change", onMq);
  }

  function useF() {
    if (typeof window.hwTempUnit === "function") return window.hwTempUnit() === "f";
    return !!(STATE.state && STATE.state.temp_unit === "f");
  }
  function unitStr() { return useF() ? "\u2009°F" : "\u2009°C"; }
  function unitBare() { return useF() ? "°F" : "°C"; }
  function toUnit(c, dec = 0) {
    if (c == null || !isFinite(c)) return "—";
    if (useF()) return String(Math.round(c * 9 / 5 + 32));
    return dec > 0 ? c.toFixed(dec) : String(Math.round(c));
  }
  function toSpread(deltaC) {
    if (deltaC == null || !isFinite(deltaC)) return "—";
    const v = useF() ? Math.round(deltaC * 9 / 5) : Math.round(deltaC);
    return v + unitStr();
  }

  function escHtml(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;")
      .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  // Strict unit rule: Q = quadrillion (1e15) ONLY; >=1e18 is always spelled out.
  function lifetimeHashes(n) {
    if (!isFinite(n) || n <= 0) return "0";
    if (n >= 1e21) return (n / 1e21).toFixed(1) + " sextillion";
    if (n >= 1e18) return (n / 1e18).toFixed(1) + " quintillion";
    if (n >= 1e15) return (n / 1e15).toFixed(1) + " quadrillion";
    if (n >= 1e12) return (n / 1e12).toFixed(1) + " trillion";
    if (n >= 1e9) return (n / 1e9).toFixed(1) + " billion";
    if (n >= 1e6) return (n / 1e6).toFixed(1) + " million";
    return Math.round(n).toLocaleString("en-US");
  }

  function fmtCompactCount(n) {
    if (!isFinite(n) || n < 0) return "0";
    if (n >= 1e9) return (n / 1e9).toFixed(1).replace(/\.0$/, "") + "B";
    if (n >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, "") + "M";
    if (n >= 1e3) return Math.round(n / 1e3) + "K";
    return Math.round(n).toLocaleString("en-US");
  }

  function fmtCompactDiff(n) {
    if (!isFinite(n) || n <= 0) return "—";
    if (n >= 1e12) return (n / 1e12).toFixed(n >= 100e12 ? 0 : 2).replace(/\.00$/, "") + "T";
    if (n >= 1e9) return (n / 1e9).toFixed(2).replace(/0$/, "").replace(/\.$/, "") + "G";
    if (n >= 1e6) return (n / 1e6).toFixed(n >= 100e6 ? 0 : 1).replace(/\.0$/, "") + "M";
    if (n >= 1e3) return (n / 1e3).toFixed(n >= 100e3 ? 0 : 2).replace(/0$/, "").replace(/\.$/, "") + "K";
    return String(Math.round(n));
  }

  function fmtOneIn(n) {
    if (!isFinite(n) || n <= 0) return "—";
    if (n >= 1e15) return "1 in " + (n / 1e15).toFixed(1) + "Q";
    if (n >= 1e12) return "1 in " + (n / 1e12).toFixed(1) + "T";
    if (n >= 1e9) return "1 in " + (n / 1e9).toFixed(1) + "B";
    if (n >= 1e6) return "1 in " + (n / 1e6).toFixed(1) + "M";
    if (n >= 1e3) return "1 in " + (n / 1e3).toFixed(1) + "K";
    return "1 in " + Math.round(n).toLocaleString("en-US");
  }

  function fmtYears(y) {
    if (!isFinite(y) || y <= 0) return "—";
    if (y >= 1e6) return (y / 1e6).toFixed(1) + "M";
    if (y >= 1000) return (Math.round(y / 100) * 100).toLocaleString("en-US");
    return Math.round(y).toLocaleString("en-US");
  }

  function fmtPctSmall(p) {
    if (!isFinite(p) || p <= 0) return "0%";
    const pct = p * 100;
    if (pct >= 1) return pct.toFixed(2) + "%";
    if (pct >= 0.01) return pct.toFixed(3) + "%";
    if (pct >= 0.0001) return pct.toFixed(5) + "%";
    if (pct >= 0.000001) return pct.toFixed(6) + "%";
    return pct.toExponential(1) + "%";
  }

  function fmtPctOfBlock(share, target) {
    if (!share || !target) return "0%";
    return fmtPctSmall(share / target);
  }

  function fmtSinceDate(isoDate, firstSeenSec) {
    if (isoDate && /^\d{4}-\d{2}-\d{2}$/.test(isoDate)) {
      const [y, m, d] = isoDate.split("-").map(Number);
      return new Date(y, m - 1, d).toLocaleDateString("en-US", { month: "short", day: "numeric" });
    }
    if (firstSeenSec > 0) {
      return new Date(firstSeenSec * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric" });
    }
    return "start";
  }

  function relDate(tsSec) {
    if (!tsSec) return "—";
    const now = new Date();
    const dt = new Date(tsSec * 1000);
    const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
    if (sameDay(dt, now)) return "Today";
    const yest = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    if (sameDay(dt, yest)) return "Yesterday";
    return dt.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  }

  function safePoolLabel(d, activePool) {
    if (typeof window.mwPool === "function" && d) {
      try {
        const p = window.mwPool(d, STATE.live && STATE.live.mining);
        if (p && p.label && p.label !== "—") return p.label;
      } catch (_) {}
    }
    if (activePool) {
      if (activePool.relay && activePool.relay.label) return activePool.relay.label;
      const raw = String(activePool.stratum_url || activePool.url || "");
      const host = raw.replace(/^[a-z0-9+.-]+:\/\//i, "").split("/")[0].split(":")[0];
      if (/ckpool/i.test(host)) return "ckpool";
      if (/public-pool/i.test(host)) return "Public Pool";
      if (host) return host;
    }
    return "Pool";
  }

  function previousRestartText() {
    const full = document.querySelector("#vUpS .mw-full");
    const t = (full ? full.textContent : (document.querySelector("#vUpS") || {}).textContent || "").trim();
    const m = t.match(/since\s+(.+)/i);
    if (m) return m[1].trim();
    const u = STATE.live && STATE.live.data && STATE.live.data.uptime;
    if (u && u.seconds > 0) {
      const dt = new Date(Date.now() - u.seconds * 1000);
      return dt.toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
    }
    return "—";
  }

  // Calculate from the sample time and stabilize one-second polling differences.
  function restartText() {
    const d = STATE.live && STATE.live.data;
    if (!d || d.ok === false) return previousRestartText();
    const up = d.uptime && +d.uptime.seconds;
    if (!(up > 0)) return previousRestartText();
    const at = +d.fetched_at_unix > 0 ? +d.fetched_at_unix : Date.now() / 1000;
    const boot = at - up;
    const key = STATE.minerId;
    if (!STATE.boot || STATE.boot.key !== key || Math.abs(STATE.boot.at - boot) > 90) {
      STATE.boot = { key, at: boot };
    }
    return new Date(STATE.boot.at * 1000).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  }

  function uptimeSeconds() {
    const u = STATE.live && STATE.live.data && STATE.live.data.uptime;
    if (u && u.seconds > 0) return +u.seconds;
    const el = document.querySelector("#vUp");
    if (!el) return 0;
    const t = el.textContent;
    let s = 0;
    const d = t.match(/(\d+)\s*d/); if (d) s += +d[1] * 86400;
    const h = t.match(/(\d+)\s*h/); if (h) s += +h[1] * 3600;
    const m = t.match(/(\d+)\s*m/); if (m) s += +m[1] * 60;
    return s;
  }

  function isReducedMotion() {
    return STATE.reducedMotion || document.body.classList.contains("lr-reduced-motion");
  }

  /* ---------------- Dark app tooltip (.lr-tip) ---------------- */
  let tipEl = null;
  function ensureTip() {
    if (!tipEl) {
      tipEl = document.createElement("div");
      tipEl.className = "lr-tip";
      tipEl.setAttribute("role", "tooltip");
      document.body.appendChild(tipEl);
    }
    return tipEl;
  }
  function showTip(target) {
    const txt = target && target.getAttribute("data-lr-tip");
    if (!txt) return;
    const el = ensureTip();
    el.textContent = txt;
    el.classList.add("on");
    const r = target.getBoundingClientRect();
    const tw = el.offsetWidth || 240;
    const th = el.offsetHeight || 40;
    let left = Math.min(window.innerWidth - tw - 12, Math.max(12, r.left + r.width / 2 - tw / 2));
    let top = r.top - th - 8;
    if (top < 12) top = r.bottom + 8;
    el.style.left = left + "px";
    el.style.top = top + "px";
  }
  function hideTip() {
    if (tipEl) tipEl.classList.remove("on");
  }

  /* ---------------- DOM Enhancements & Shell ---------------- */
  function enhanceHero() {
    const hero = document.querySelector(".app .hero");
    if (!hero || hero.querySelector(".lr-hero-ch")) return;
    const lab = hero.querySelector(".hero-top .lab");
    const seg = hero.querySelector("#rangeSeg");
    const ch = document.createElement("div");
    ch.className = "ch lr-hero-ch";
    const h2 = document.createElement("h2");
    h2.innerHTML = lab ? lab.innerHTML : "Hashrate";
    const r = document.createElement("div");
    r.className = "r";
    if (seg) r.appendChild(seg);
    ch.appendChild(h2);
    ch.appendChild(r);
    hero.prepend(ch);
  }

  function enhanceMining() {
    const guess = document.querySelector(".app #secMining .guess");
    const miles = document.querySelector(".app #mineMiles");
    if (guess && miles && !guess.querySelector(".lr-guess-hd")) {
      const lab = guess.querySelector(":scope > .lab");
      if (lab) {
        const hd = document.createElement("div");
        hd.className = "lr-guess-hd";
        // The drawer already has a "Guesses this round" heading; keep only the bolt.
        for (const n of [...lab.childNodes]) {
          if (n.nodeType === Node.TEXT_NODE) n.remove();
        }
        lab.before(hd);
        hd.appendChild(lab);
        hd.appendChild(miles);
      }
    }
    const today = document.querySelector(".app #mineToday");
    if (today) {
      const walk = document.createTreeWalker(today, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walk.nextNode())) {
        if (/No new record today/i.test(node.nodeValue)) {
          node.nodeValue = node.nodeValue.replace(/No new record today/gi, "No new record");
        }
      }
    }
  }

  function ensureShell() {
    const main = document.querySelector(".app .main");
    if (!main || main.querySelector(".lr-sec")) return;
    const vit = main.querySelector(".vitals");
    const th = main.querySelector("#secTemps");
    const mine = main.querySelector("#secMining");
    const ps = main.querySelector("#secPools");
    const lot = main.querySelector("#secLotto");
    const ctl = main.querySelector("#secControls");
    const hero = main.querySelector(".hero");
    if (!vit || !th || !mine || !ps || !hero) return;

    enhanceHero();
    enhanceMining();

    // 1. Hero verdict directly under header
    const heroCh = hero.querySelector(".lr-hero-ch") || hero.firstElementChild;
    if (heroCh && !hero.querySelector("#lrHeroVerdict")) {
      const v = document.createElement("div");
      v.className = "lr-verdict";
      v.id = "lrHeroVerdict";
      v.innerHTML = '<i class="lr-vdot"></i><span class="lr-vtxt">Running steady</span>';
      heroCh.after(v);
    }

    // 2. Miner Health section (verdict + 2x2 tiles + elevated chip bars + Details >)
    const health = document.createElement("section");
    health.className = "card lr-sec lr-health";
    health.id = "secHealth";
    health.innerHTML =
      '<div class="ch lr-sec-ch"><h2>' + ICON.health + 'Miner health</h2><div class="r" id="lrHealthMeta">Uptime —</div></div>' +
      '<div class="lr-verdict" id="lrHealthVerdict"><i class="lr-vdot"></i><span class="lr-vtxt">Healthy</span></div>' +
      '<div class="lr-rows lr-health-rows" id="lrHealthRows"></div>' +
      '<div class="lr-chips-block" id="lrChipsBlock"></div>' +
      '<div class="lr-cfoot"><span class="lr-ex" id="lrHealthFootHint"></span><button type="button" class="lr-det-btn" data-lr-drawer="health">Details ' + ICON.chev + '</button></div>' +
      '<div class="lr-hidden-src" id="lrHealthSrc"></div>';
    vit.before(health);
    const hSrc = health.querySelector("#lrHealthSrc");
    hSrc.appendChild(vit);
    hSrc.appendChild(th);
    const chipWrap = th.querySelector("#chipWrap");
    if (chipWrap) health.querySelector("#lrChipsBlock").appendChild(chipWrap);

    // 3. Mining & pool section (verdict + 4 plain rows + Details >)
    const mp = document.createElement("section");
    mp.className = "card lr-sec lr-mp";
    mp.id = "secMP";
    const isDemo = !!(STATE.state && STATE.state.locked);
    mp.innerHTML =
      '<div class="ch lr-sec-ch"><h2>' + ICON.mp + 'Mining &amp; pool</h2><div class="r" id="lrMpMeta"></div></div>' +
      '<div class="lr-verdict" id="lrMpVerdict"><i class="lr-vdot"></i><span class="lr-vtxt">Mining normally</span></div>' +
      '<div class="lr-rows lr-mp-rows" id="lrMpRows"></div>' +
      '<div class="lr-cfoot"><span class="lr-ex" id="lrMpFootHint">' + (isDemo ? 'Demo mode' : '') + '</span><button type="button" class="lr-det-btn" data-lr-drawer="mining">Details ' + ICON.chev + '</button></div>' +
      '<div class="lr-hidden-src" id="lrMpSrc"></div>';
    mine.before(mp);
    const mSrc = mp.querySelector("#lrMpSrc");
    mSrc.appendChild(mine);
    mSrc.appendChild(ps);

    // 4. Lottery ("The Draw") inside #secLotto
    if (lot && !lot.querySelector("#lrLottoBody")) {
      const ch = lot.querySelector(":scope > .ch");
      const wrap = document.createElement("div");
      wrap.id = "lrLottoBody";
      wrap.style.display = "contents";
      wrap.innerHTML =
        '<div class="lr-verdict" id="lrLotVerdict"><i class="lr-vdot"></i><span class="lr-vtxt">No block yet · keep hashing</span></div>' +
        '<div class="lr-draw-top">' +
          '<div class="lr-draw-cell"><span class="lr-draw-lbl">Today\u2019s chance</span><button type="button" class="lr-draw-odds" id="lrOddsBtn" aria-haspopup="dialog" aria-expanded="false"><span id="lrOddsVal">—</span></button></div>' +
          '<div class="lr-draw-cell"><span class="lr-draw-lbl">Block prize</span><b class="lr-draw-prize" id="lrPrizeVal">—</b><span class="lr-draw-sub" id="lrPrizeSub">3.125 BTC + fees</span></div>' +
          '<div class="lr-draw-cell right tix-cell"><span class="lr-draw-lbl">Tickets today</span><b class="lr-draw-tix" id="lrTixVal">—</b><span class="lr-draw-sub" id="lrTixSub">—</span></div>' +
        '</div>' +
        '<div class="lr-call" id="lrCall">' +
          '<div class="lr-call-hd"><span class="lr-call-k">Closest call</span><span class="lr-call-slot" id="lrCallSlot" aria-live="polite"><span class="lr-call-meta" id="lrCallMeta">—</span><span class="lr-call-chip" id="lrBestChip" aria-hidden="true"></span></span></div>' +
          '<div class="lr-track-wrap" id="lrTrackWrap">' +
            '<div class="lr-track"><div class="lr-track-fill" id="lrTrackFill"></div><div class="lr-track-sweep" id="lrTrackSweep"></div></div>' +
            '<div class="lr-marker" id="lrMarker"></div>' +
          '</div>' +
          '<div class="lr-call-scale"><span>127K</span><span>10M</span><span>1G</span><span>100G</span><span id="lrScaleMax">127T</span></div>' +
        '</div>' +
        '<div class="lr-stubs" id="lrStubs"></div>' +
        '<div class="lr-cfoot"><span class="lr-ex" id="lrLotFootHint">Tap odds or a ticket stub for details</span><button type="button" class="lr-det-btn" data-lr-drawer="lottery">Details ' + ICON.chev + '</button></div>';
      if (ch) ch.after(wrap); else lot.appendChild(wrap);
    }

    // 5. Two balanced columns (Device LAST after Controls)
    const left = document.createElement("div");
    left.className = "lr-col lr-left";
    const right = document.createElement("div");
    right.className = "lr-col lr-right";
    main.prepend(left);
    left.after(right);
    left.appendChild(hero);
    left.appendChild(mp);
    if (lot) left.appendChild(lot);
    right.appendChild(health);
    if (ctl) right.appendChild(ctl);
    main.querySelectorAll(":scope > .card.dev").forEach(dev => right.appendChild(dev));

    // 6. Drawer + Scrim + Popover inside .app
    const appHost = document.querySelector(".app") || document.body;
    if (!appHost.querySelector("#lrScrim")) {
      const scrim = document.createElement("div");
      scrim.className = "lr-scrim";
      scrim.id = "lrScrim";
      const drawer = document.createElement("aside");
      drawer.className = "lr-drawer";
      drawer.id = "lrDrawer";
      drawer.setAttribute("role", "dialog");
      drawer.setAttribute("aria-modal", "true");
      drawer.innerHTML =
        '<div class="lr-drawer-hd"><div><h3 id="lrDrawerTitle">Details</h3><p id="lrDrawerSub"></p></div><button type="button" class="lr-drawer-x" id="lrDrawerClose" aria-label="Close details"><svg class="i" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M3 3l18 18M21 3L3 21"/></svg></button></div>' +
        '<div class="lr-drawer-body" id="lrDrawerBody"></div>';
      const pop = document.createElement("div");
      pop.className = "lr-pop";
      pop.id = "lrPop";
      pop.setAttribute("role", "dialog");
      appHost.appendChild(scrim);
      appHost.appendChild(drawer);
      appHost.appendChild(pop);

      scrim.addEventListener("click", closeDrawer);
      drawer.querySelector("#lrDrawerClose").addEventListener("click", closeDrawer);
    }

    const ob = document.getElementById("lrOddsBtn");
    if (ob && !ob.dataset.lrHover) {
      ob.dataset.lrHover = "1";
      ob.addEventListener("mouseenter", () => showOddsPop(ob, false));
      ob.addEventListener("mouseleave", () => setTimeout(() => {
        const p = document.getElementById("lrPop");
        if (p && !p.matches(":hover") && p.dataset.pinned !== "1") hidePop();
      }, 120));
    }

    if (!STATE.globalsWired) {
      STATE.globalsWired = true;
      document.addEventListener("keydown", e => {
        if (e.key === "Escape") { closeDrawer(); hidePop(); hideTip(); }
      });
      document.addEventListener("click", e => {
        const btn = e.target.closest("[data-lr-drawer]");
        if (btn) { e.preventDefault(); openDrawer(btn.getAttribute("data-lr-drawer")); return; }
        const oddsBtn = e.target.closest("#lrOddsBtn");
        if (oddsBtn) {
          e.preventDefault(); e.stopPropagation();
          const p = document.getElementById("lrPop");
          if (p && p.classList.contains("on") && p.dataset.pinned === "1" && p.dataset.kind === "odds") { hidePop(); return; }
          showOddsPop(oddsBtn, true);
          return;
        }
        const stub = e.target.closest(".lr-stub");
        if (stub) { e.preventDefault(); e.stopPropagation(); showStubPop(stub); return; }
        if (!e.target.closest("#lrPop")) hidePop();
      });
      document.addEventListener("mouseover", e => {
        const t = e.target.closest("[data-lr-tip]");
        if (t) showTip(t); else hideTip();
      });
      document.addEventListener("focusin", e => {
        const t = e.target.closest("[data-lr-tip]");
        if (t) showTip(t);
      });
      document.addEventListener("focusout", e => {
        if (e.target.closest && e.target.closest("[data-lr-tip]")) hideTip();
      });
      window.addEventListener("resize", () => {
        compactHeroLayout();
        if (STATE.bestShare > 0) positionMarker(STATE.bestShare, STATE.blockTarget);
      });
    }
  }

  function setVerdict(id, level, text) {
    const el = document.getElementById(id);
    if (!el) return;
    el.className = "lr-verdict" + (level === "warn" ? " warn" : level === "bad" ? " bad" : "");
    const t = el.querySelector(".lr-vtxt");
    if (t && t.textContent !== text) t.textContent = text;
  }

  function headerCompact() {
    const fb = document.querySelector("#fleetBar");
    if (fb && !fb.querySelector(".lr-fl-w")) {
      const fs = [...fb.querySelectorAll(":scope > .f")];
      if (fs[0]) {
        [...fs[0].childNodes].forEach(n => {
          if (n.nodeType === 3 && /Fleet/.test(n.nodeValue)) n.nodeValue = n.nodeValue.replace(/Fleet\s*/, "");
        });
        fs[0].classList.add("lr-fl-ths");
      }
      if (fs[1]) fs[1].classList.add("lr-fl-w");
      if (fs[2]) fs[2].classList.add("lr-fl-on");
      const seps = [...fb.querySelectorAll(":scope > .sep")];
      if (seps[1]) seps[1].classList.add("lr-fl-sep2");
    }
    const st = document.querySelector("#hdrLive > span:last-child");
    if (st && !st.querySelector(".lr-ago") && /updated/.test(st.textContent)) {
      const txt = st.textContent;
      const i = txt.indexOf(" · updated");
      if (i >= 0) {
        st.innerHTML = "";
        st.appendChild(document.createTextNode(txt.slice(0, i)));
        const ago = document.createElement("span");
        ago.className = "lr-ago";
        ago.textContent = txt.slice(i);
        st.appendChild(ago);
      }
    }
    const cf = document.querySelector("#secControls .ch .cf");
    if (cf && !cf.dataset.lrTip) {
      cf.dataset.lrTip = "Changes ask to confirm first";
      cf.setAttribute("data-lr-tip", "Changes ask to confirm first");
      cf.setAttribute("tabindex", "0");
      cf.setAttribute("aria-label", "Changes ask to confirm first");
      cf.removeAttribute("title");
    }
  }

  function readLiveSnapshot() {
    const live = STATE.live || {};
    const d = live.data || null;
    const off = !d || d.ok === false;
    const L = live.lottery || null;
    const stats = L && L.stats ? L.stats : null;
    const pace = live.pace || null;

    const hr = d && d.hashrate ? d.hashrate : {};
    const thsHero = !off && hr.ths_hero != null ? +hr.ths_hero : (!off && hr.ths_5m != null ? +hr.ths_5m : 0);
    const thsAvg = !off && hr.ths_avg != null ? +hr.ths_avg : 0;
    const ths5m = !off && hr.ths_5m != null ? +hr.ths_5m : 0;

    const temps = d && d.temps ? d.temps : {};
    // PVT_T0 reports each chip's own sensor and is the only source that can name
    // the hottest chip. Use it everywhere; firmware TMax/TAvg are the fallback.
    const targetC = temps.target != null && +temps.target > 0 ? +temps.target : 90;
    const boardC = !off && temps.ambient != null ? +temps.ambient : null;
    const outletC = !off && temps.outlet != null ? +temps.outlet : null;
    const chips = !off && d.chips && Array.isArray(d.chips.temps)
      ? d.chips.temps.filter(v => v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v))).map(Number) : [];
    const maxC = chips.length ? Math.max(...chips) : (!off && temps.max != null ? +temps.max : null);
    const avgC = chips.length ? chips.reduce((a, b) => a + b, 0) / chips.length : (!off && temps.avg != null ? +temps.avg : null);
    let hotIdx = 1;
    if (chips.length) {
      let best = -Infinity;
      chips.forEach((v, i) => { if (v > best) { best = v; hotIdx = i + 1; } });
    }

    const pow = d && d.power ? d.power : {};
    const watts = !off && pow.watts != null ? +pow.watts : null;
    const volts = !off && pow.voltage_v != null ? Math.round(+pow.voltage_v) : null;
    const mpo = !off && pow.mpo_w != null ? Math.round(+pow.mpo_w) : null;
    const effJ = watts != null && thsHero > 0 ? watts / thsHero : null;
    const ghw = watts != null && watts > 0 && thsHero > 0 ? (thsHero * 1000) / watts : null;

    const fn = d && d.fan ? d.fan : {};
    const fanRpm = !off && fn.rpm != null ? +fn.rpm : null;
    const fanPct = !off && fn.percent != null ? +fn.percent : null;
    const fanMode = live.fan && live.fan.mode === "cooler" ? "Cooler" : "Auto";
    const upHuman = (document.getElementById("vUp") || {}).textContent || (!off && d.uptime && d.uptime.human) || "—";

    const pools = !off && Array.isArray(d.pools) ? d.pools : [];
    const aliveCount = pools.filter(p => String(p.status || "").toLowerCase() === "alive").length;
    const activePool = pools.find(p => p.stratum_active) || pools.find(p => String(p.status || "").toLowerCase() === "alive") || pools[0] || null;
    const diff = (pace && pace.pool_difficulty > 0)
      ? +pace.pool_difficulty
      : ((activePool && (activePool.work_difficulty > 0 ? +activePool.work_difficulty : +activePool.difficulty)) || STATE.workDiff || 8192);
    const sh = d && d.shares ? d.shares : {};
    const accepted = !off && sh.accepted != null ? +sh.accepted : 0;
    const rejected = !off && sh.rejected != null ? +sh.rejected : 0;
    const stale = !off && sh.stale != null ? +sh.stale : 0;
    const blocksFound = !off && sh.found_blocks != null ? +sh.found_blocks : 0;

    // Same difficulty-weighted hourly work ratio as the share-health check.
    const shHealth = stats && stats.share_health ? stats.share_health : null;
    let credited = null, creditedSinceRestart = null;
    if (!off && shHealth && shHealth.available) {
      const h1 = shHealth.h1, boot = shHealth.since_boot;
      const finite = v => v != null && Number.isFinite(+v) && +v >= 0;
      if (h1 && h1.samples > 0 && finite(h1.ratio) &&
          (h1.expected_diff != null ? +h1.expected_diff > 0 : +h1.ratio > 0)) {
        credited = +h1.ratio * 100;
      }
      if (boot && finite(boot.ratio) &&
          (boot.expected_diff != null ? +boot.expected_diff > 0 : +boot.ratio > 0)) {
        creditedSinceRestart = +boot.ratio * 100;
      }
    }
    const creditedWarn = !off && !!(shHealth && !shHealth.warming_up &&
      (shHealth.status === "warn" || (shHealth.status == null && shHealth.warn)));

    const secs = uptimeSeconds();
    const actualPace = pace && isFinite(pace.actual_per_min)
      ? +pace.actual_per_min
      : (secs > 0 ? accepted / (secs / 60) : 0);
    const expectedPace = pace && isFinite(pace.expected_per_min)
      ? +pace.expected_per_min
      : (thsHero > 0 && diff > 0 ? (thsHero * 1e12) / (diff * 4294967296) * 60 : 0);
    const paceWindowSec = pace && Number.isFinite(+pace.window_sec) ? Math.max(0, +pace.window_sec) : 0;
    const paceStatus = pace && pace.status
      ? (pace.status === "lagging" && pace.window_sec != null && paceWindowSec < 900 ? "on_pace" : pace.status)
      : (off || thsHero <= 0 ? "offline" : "on_pace");
    const lossWindow = shHealth && shHealth.available ? shHealth.h1 : null;
    const lostShares = lossWindow ? (+lossWindow.rejected_diff || 0) + (+lossWindow.stale_diff || 0) : 0;
    const submittedShares = lossWindow ? (+lossWindow.credited_diff || 0) + lostShares : 0;
    const lossPct = submittedShares > 0 ? lostShares / submittedShares * 100 : null;

    const lifetimeHashesVal = stats
      ? (+stats.lifetime_hashes || (+stats.tickets_all || 0) + (+stats.estimated_hashes || 0))
      : 0;
    // Derive from exactly the lifetime hashes shown in the headline, including
    // the flagged estimate for monitoring gaps. Never display the raw counter.
    const sharesAllVal = lifetimeHashesVal / (8192 * 4294967296);
    const estDays = stats && stats.estimated_days ? +stats.estimated_days : 0;
    const sinceLabel = stats ? fmtSinceDate(stats.lifetime_since, stats.first_seen) : "start";

    const odds = L && L.odds ? L.odds : {};
    const oneInDay = +odds.one_in_per_day || 0;
    const chanceDay = +odds.per_day || (oneInDay > 0 ? 1 / oneInDay : 0);
    const chanceYear = +odds.per_year || (chanceDay > 0 ? 1 - Math.pow(1 - chanceDay, 365.25) : 0);
    const yearsPerBlock = +odds.years_per_block || 0;
    const blockTarget = +odds.difficulty || +(L && L.difficulty) || 127e12;
    const bestToday = stats && stats.today && stats.today.best_share > 0 ? +stats.today.best_share : 0;
    const recordedBest = stats && Array.isArray(stats.leaderboard) ? stats.leaderboard.map(x => +x.diff || 0) : [];
    const bestFromApi = Math.max(+odds.best_share || 0, !off && sh.best_share != null ? +sh.best_share : 0, bestToday, ...recordedBest);
    const bestShare = Math.max(STATE.bestShare, bestFromApi);
    const tixToday = stats && stats.tickets_today != null ? +stats.tickets_today : 0;
    let earnedOneIn = stats && stats.odds_earned_today && stats.odds_earned_today.one_in > 0 ? +stats.odds_earned_today.one_in : 0;
    // Derive the accumulated chance from the same tickets shown beside it.
    const todayTickets = stats && stats.tickets_today != null ? +stats.tickets_today : 0;
    if (todayTickets > 0 && blockTarget > 0) {
      const chance = -Math.expm1(-todayTickets / (blockTarget * 4294967296));
      if (chance > 0) earnedOneIn = 1 / chance;
    }
    const reward = L && L.reward ? L.reward : {};
    const prizeUsd = +reward.usd || 0;
    const subsidyBtc = +reward.subsidy_sat > 0 ? +reward.subsidy_sat / 1e8 : 3.125;
    const feesBtc = +reward.fees_sat > 0 ? +reward.fees_sat / 1e8 : 0;
    const btcPrice = +(L && L.price_usd) || +reward.price_usd || 0;

    const baseLb = stats && Array.isArray(stats.leaderboard) ? stats.leaderboard : [];
    let ranked = baseLb.slice().sort((a, b) => (+b.diff || 0) - (+a.diff || 0));
    for (const entry of STATE.addedShares) {
      if (ranked.some(it => Math.abs((+it.diff || 0) - (+entry.diff || 0)) < 1)) continue;
      ranked = insertRankedShare(ranked, entry);
    }
    // Closest call and the #1 stub describe the same best share.
    if (bestShare > 0 && (!ranked.length || bestShare > (+ranked[0].diff || 0))) {
      ranked.unshift({ diff: bestShare, t: 0, net_diff: blockTarget });
    }

    const cfgMiner = STATE.state && Array.isArray(STATE.state.miners) ? STATE.state.miners.find(m => m.id === STATE.minerId) : null;
    const minerName = (cfgMiner && cfgMiner.name) || (d && d.identity && d.identity.name) || "Miner";
    const poolLabel = safePoolLabel(d, activePool);

    return {
      off, thsHero, thsAvg, ths5m,
      maxC, avgC, targetC, boardC, outletC, chips, hotIdx,
      watts, volts, mpo, effJ, ghw, fanRpm, fanPct, fanMode, upHuman,
      pools, aliveCount, activePool, poolLabel, diff, accepted, rejected, stale, blocksFound,
      credited, creditedSinceRestart, creditedWarn, actualPace, expectedPace, paceStatus, paceWindowSec, lossPct,
      lifetimeHashesVal, sharesAllVal, estDays, sinceLabel,
      oneInDay, chanceDay, chanceYear, yearsPerBlock, bestToday, bestShare, blockTarget,
      tixToday, earnedOneIn, prizeUsd, subsidyBtc, feesBtc, btcPrice, leaderboard: ranked,
      minerName
    };
  }

  function updateHero(s) {
    const heroCh = document.querySelector(".app .hero .lr-hero-ch");
    const hv = document.getElementById("lrHeroVerdict");
    if (heroCh && hv && heroCh.nextElementSibling !== hv) heroCh.after(hv);
    if (s.off || s.thsHero <= 0) {
      setVerdict("lrHeroVerdict", "bad", "Not hashing · miner offline");
    } else if (s.thsAvg > 0 && s.thsHero < s.thsAvg * 0.85) {
      setVerdict("lrHeroVerdict", "warn", "Running below expected · " + s.thsHero.toFixed(2) + " TH/s");
    } else {
      setVerdict("lrHeroVerdict", "ok", "Running steady at " + s.thsHero.toFixed(2) + " TH/s");
    }
  }

  function syncChipBarUnits() {
    const U = unitStr();
    document.querySelectorAll("#lrChipsBlock .cb .cv").forEach(el => {
      let c = el.dataset.lrC != null ? parseFloat(el.dataset.lrC) : parseFloat(el.textContent);
      if (el.dataset.lrC == null && isFinite(c)) el.dataset.lrC = String(c);
      if (isFinite(c)) el.textContent = toUnit(c, 0);
    });
    const chipHead = document.querySelector("#lrChipsBlock .chead span:first-child");
    if (chipHead) {
      const label = "Chips (" + unitBare() + ")";
      if (chipHead.textContent !== label) chipHead.textContent = label;
    }
    const csum = document.querySelector("#lrChipsBlock .csum");
    if (csum) {
      csum.querySelectorAll("b").forEach(b => {
        const label = (b.parentElement && b.parentElement.textContent || "").trim();
        let c = b.dataset.lrC != null ? parseFloat(b.dataset.lrC) : parseFloat(b.textContent);
        if (b.dataset.lrC == null && isFinite(c)) b.dataset.lrC = String(c);
        if (!isFinite(c)) return;
        if (/^Spread/i.test(label)) b.textContent = toSpread(c);
        else b.textContent = toUnit(c, /^Avg/i.test(label) ? 1 : 0) + U;
      });
    }
  }



  /* Chip heat scale. All calculations use unrounded Celsius. */
  const HEAT_STOPS = [{"t":-40,"c":[0.85,0.0883025376862254,234.23835236353418],"name":"Cool blue"},{"t":-30,"c":[0.815,0.11116912449526908,189.86967141495523],"name":"Teal"},{"t":-20,"c":[0.78,0.15507649467764104,159.51297854147776],"name":"Green"},{"t":-12,"c":[0.745,0.14532917312056745,93.21412662648027],"name":"Yellow"},{"t":-5,"c":[0.705,0.15845267847645367,72.32677416807724],"name":"Orange"},{"t":-3,"c":[0.685,0.1531440573892307,54.456977693910915],"name":"Deep orange"},{"t":0,"c":[0.65,0.17461571418899755,22.929894660735272],"name":"Red"}];

const clamp=(x,a=0,b=1)=>Math.min(b,Math.max(a,x));
const toLin=x=>x<=.04045?x/12.92:Math.pow((x+.055)/1.055,2.4);
const toS=x=>x<=.0031308?12.92*x:1.055*Math.pow(x,1/2.4)-.055;
function rgb(h){return [1,3,5].map(i=>parseInt(h.slice(i,i+2),16)/255)}
function hex(a){return '#'+a.map(x=>Math.round(clamp(x)*255).toString(16).padStart(2,'0')).join('')}
function oklch(h){
 const [r,g,b]=rgb(h).map(toLin);
 const l=Math.cbrt(.4122214708*r+.5363325363*g+.0514459929*b);
 const m=Math.cbrt(.2119034982*r+.6806995451*g+.1073969566*b);
 const s=Math.cbrt(.0883024619*r+.2817188376*g+.6299787005*b);
 const L=.2104542553*l+.793617785*m-.0040720468*s;
 const A=1.9779984951*l-2.428592205*m+.4505937099*s;
 const B=.0259040371*l+.7827717662*m-.808675766*s;
 return [L,Math.hypot(A,B),(Math.atan2(B,A)*180/Math.PI+360)%360];
}
function linearLch([L,C,H]){
 const a=C*Math.cos(H*Math.PI/180),b=C*Math.sin(H*Math.PI/180);
 const l=(L+.3963377774*a+.2158037573*b)**3;
 const m=(L-.1055613458*a-.0638541728*b)**3;
 const s=(L-.0894841775*a-1.291485548*b)**3;
 return [4.0767416621*l-3.3077115913*m+.2309699292*s,-1.2684380046*l+2.6097574011*m-.3413193965*s,-.0041960863*l-.7034186147*m+1.707614701*s];
}
function fromLch(v){
 let [L,C,H]=v;
 const inside=x=>x.every(c=>c>=-.000001&&c<=1.000001);
 let x=linearLch([L,C,H]);
 if(!inside(x)){
  let lo=0,hi=C;
  for(let i=0;i<22;i++){const m=(lo+hi)/2;if(inside(linearLch([L,m,H])))lo=m;else hi=m;}
  x=linearLch([L,lo,H]);
 }
 return hex(x.map(c=>toS(clamp(c))));
}

  function heatColor(c, limit) {
    if (limit == null || !Number.isFinite(limit)) return null;
    const t = c - limit;
    let v = HEAT_STOPS[0].c;
    if (t >= HEAT_STOPS[HEAT_STOPS.length - 1].t) v = HEAT_STOPS[HEAT_STOPS.length - 1].c;
    else for (let i = 1; i < HEAT_STOPS.length; i++) {
      const a = HEAT_STOPS[i - 1], b = HEAT_STOPS[i];
      if (t <= b.t && t > a.t) {
        const f = (t - a.t) / (b.t - a.t);
        const dh = ((b.c[2] - a.c[2] + 540) % 360) - 180;
        v = [a.c[0] + (b.c[0] - a.c[0]) * f, a.c[1] + (b.c[1] - a.c[1]) * f, (a.c[2] + dh * f + 360) % 360];
        break;
      }
    }
    const bar = fromLch(v);
    let text = bar;
    const bg = 0.2126 * toLin(14 / 255) + 0.7152 * toLin(16 / 255) + 0.0722 * toLin(19 / 255);
    const contrast = h => {
      const x = [1, 3, 5].map(i => toLin(parseInt(h.slice(i, i + 2), 16) / 255));
      return (0.2126 * x[0] + 0.7152 * x[1] + 0.0722 * x[2] + 0.05) / (bg + 0.05);
    };
    if (contrast(text) < 4.5) {
      const start = oklch(bar);
      for (let l = start[0] + .005; l <= 1.005; l += .005) {
        text = fromLch([Math.min(1, l), start[1], start[2]]);
        if (contrast(text) >= 4.5) break;
      }
    }
    return { bar, text, contrast: contrast(text) };
  }
  // Same absolute axis for every chip: L-50 °C = 36.5%, L = 84%, L+10 °C = 93.5%.
  function heatPosition(c, limit) {
    return Math.max(0, Math.min(100, 84 + (c - limit) * 0.95));
  }
  let heatLast = null;
  function renderChipHeat(s) {
    heatLast = s;
    const d = STATE.live && STATE.live.data;
    const raw = d && d.temps ? d.temps.target : null;
    const limit = raw != null && raw !== "" && Number.isFinite(Number(raw)) && Number(raw) > 0 ? Number(raw) : null;
    const block = document.getElementById("lrChipsBlock");
    const bars = block && block.querySelector(".cbars");
    if (!bars || s.off) {
      renderHeatLegend(block, bars, limit, true);
      return;
    }
    [...bars.querySelectorAll(".cb")].forEach((cb, i) => {
      const c = s.chips[i];
      if (!Number.isFinite(c)) return;
      const track = cb.querySelector(".cbt");
      const fill = track.querySelector("b");
      const value = cb.querySelector(".cv");
      const hot = i === s.chips.indexOf(Math.max(...s.chips));
      const over = limit != null && c >= limit;
      const warn = limit != null && c >= limit - 5;
      const color = heatColor(c, limit);
      cb.classList.add("heat");
      cb.classList.toggle("hot", hot);
      cb.classList.toggle("heat-over", over);
      cb.classList.toggle("heat-warn", warn);
      const bar = color ? color.bar : "#9aa0a9";
      const text = color ? color.text : "#9aa0a9";
      cb.style.setProperty("--heat", bar);
      cb.style.setProperty("--heat-text", text);
      cb.style.setProperty("--heat-ring", color ? fromLch([Math.min(.94, oklch(bar)[0] + .10), oklch(bar)[1] * .55, oklch(bar)[2]]) : "#e5e7eb");
      let tick = track.querySelector(".heat-limit");
      let cap = track.querySelector(".heat-cap");
      if (limit != null) {
        const pos = heatPosition(c, limit);
        fill.style.height = Math.max(12, pos).toFixed(2) + "%";
        if (!tick) {
          tick = document.createElement("span");
          tick.className = "heat-limit";
          tick.setAttribute("aria-hidden", "true");
          track.appendChild(tick);
        }
        tick.style.bottom = heatPosition(limit, limit) + "%";
        tick.title = "Limit " + toUnit(limit) + unitStr();
      } else if (tick) tick.remove();
      if (over) {
        if (!cap) {
          cap = document.createElement("span");
          cap.className = "heat-cap";
          cap.setAttribute("aria-hidden", "true");
          fill.appendChild(cap);
        }
        const pos = heatPosition(c, limit);
        cap.style.height = Math.max(18, (pos - 84) / pos * 100).toFixed(2) + "%";
      } else if (cap) cap.remove();
      value.dataset.lrC = String(c);
      const label = toUnit(c);
      const html = (warn ? '<svg class="heat-warning" viewBox="0 0 10 10" aria-hidden="true"><path d="M5 .5 9.8 9.5H.2Z"/></svg>' : "") + '<span>' + label + '</span>';
      if (value.innerHTML !== html) value.innerHTML = html;
      cb.setAttribute("aria-label", "Chip " + (i + 1) + ": " + label + unitStr() + (hot ? ", hottest chip" : "") + (over ? ", at or above limit" : warn ? ", near limit" : ""));
      cb.setAttribute("role", "img");
    });
    bars.dataset.heat = "1";

    renderHeatLegend(block, bars, limit, false);
  }

  /* Chip heat legend: dedicated row directly below the per-chip bars. */
  function closeHeatKey(restoreFocus) {
    const pop = document.getElementById("lrHeatKey");
    const btn = document.getElementById("lrHeatInfo");
    if (pop) pop.hidden = true;
    if (btn) {
      btn.setAttribute("aria-expanded", "false");
      if (restoreFocus) btn.focus({ preventScroll: true });
    }
  }
  function positionHeatKey() {
    const pop = document.getElementById("lrHeatKey");
    const btn = document.getElementById("lrHeatInfo");
    if (!pop || pop.hidden || !btn) return;
    const r = btn.getBoundingClientRect();
    const w = pop.offsetWidth, h = pop.offsetHeight;
    const left = Math.max(12, Math.min(window.innerWidth - w - 12, r.right - w));
    let top = r.bottom + 6;
    if (top + h > window.innerHeight - 12) top = r.top - h - 6;
    top = Math.max(12, Math.min(top, window.innerHeight - h - 12));
    pop.style.left = Math.round(left) + "px";
    pop.style.top = Math.round(top) + "px";
  }
  function openHeatKey() {
    const pop = document.getElementById("lrHeatKey");
    const btn = document.getElementById("lrHeatInfo");
    if (!pop || !btn) return;
    if (typeof hideTip === "function") hideTip();
    if (typeof hidePop === "function") hidePop();
    pop.hidden = false;
    btn.setAttribute("aria-expanded", "true");
    positionHeatKey();
  }
  let heatKeyWired = false;
  function wireHeatKey() {
    if (heatKeyWired) return;
    heatKeyWired = true;
    document.addEventListener("click", e => {
      const btn = e.target.closest && e.target.closest("#lrHeatInfo");
      const pop = document.getElementById("lrHeatKey");
      if (btn) {
        if (pop && !pop.hidden) closeHeatKey(false);
        else openHeatKey();
      } else if (e.target.closest && e.target.closest("#lrHeatKeyClose")) {
        closeHeatKey(true);
      } else if (pop && !pop.hidden && !pop.contains(e.target)) {
        closeHeatKey(false);
      }
    });
    document.addEventListener("keydown", e => {
      const pop = document.getElementById("lrHeatKey");
      if (e.key === "Escape" && pop && !pop.hidden) {
        e.stopPropagation();
        closeHeatKey(true);
      }
    });
    window.addEventListener("scroll", positionHeatKey, true);
    window.addEventListener("resize", positionHeatKey);
  }

  function renderHeatLegend(block, bars, limit, off) {
    let legend = document.getElementById("lrHeatLegend");
    let pop = document.getElementById("lrHeatKey");
    if (!bars || off) {
      if (legend) legend.remove();
      if (pop) pop.remove();
      return;
    }
    const wrap = bars.parentElement;
    if (!legend || legend.parentElement !== wrap || !legend.classList.contains("heat-key-row")) {
      if (legend) legend.remove();
      legend = document.createElement("div");
      legend.id = "lrHeatLegend";
      legend.className = "heat-key-row";
      wrap.insertBefore(legend, bars.nextSibling);
    }
    if (!pop) {
      pop = document.createElement("div");
      pop.id = "lrHeatKey";
      pop.className = "heat-key-pop";
      pop.hidden = true;
      pop.setAttribute("role", "dialog");
      pop.setAttribute("aria-labelledby", "lrHeatKeyTitle");
      document.body.appendChild(pop);
    }
    wireHeatKey();

    const T = c => toUnit(c) + unitStr();
    const N = c => toUnit(c);
    const grad = [];
    if (limit != null) {
      for (let i = 0; i <= 40; i++) {
        grad.push(heatColor(limit - 40 + i, limit).bar + " " + (i * 2.5).toFixed(1) + "%");
      }
    }
    const gradient = limit != null ? "linear-gradient(90deg," + grad.join(",") + ")" : "#1b1f25";
    const red = limit != null ? heatColor(limit, limit) : { bar: "#f06363", text: "#f06363" };
    const normal = limit != null ? heatColor(limit - 25, limit) : red;
    const near = limit != null ? heatColor(limit - 5, limit) : red;
    const ring = limit != null ? fromLch([Math.min(.94, oklch(normal.bar)[0] + .10), oklch(normal.bar)[1] * .55, oklch(normal.bar)[2]]) : "#e5e7eb";
    const opened = !pop.hidden;
    const info = '<button type="button" id="lrHeatInfo" class="heat-info" aria-label="Explain chip temperature colors" aria-haspopup="dialog" aria-expanded="' + opened + '" aria-controls="lrHeatKey"><svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.35" aria-hidden="true"><circle cx="8" cy="8" r="6.5"/><path d="M8 7.2v4"/><circle cx="8" cy="4.8" r=".6" fill="currentColor" stroke="none"/></svg></button>';

    let html;
    if (limit == null) {
      html = '<div class="heat-key-main"><div class="heat-key-bar" style="background:#1b1f25"></div><div class="heat-key-unavailable">Temperature limit unavailable</div></div>' + info;
    } else {
      html =
        '<div class="heat-key-main" role="img" aria-label="' + escHtml("Chip heat scale from " + T(limit - 40) + " to " + T(limit) + ". Cool below " + T(limit - 30) + "; Normal " + T(limit - 30) + " to below " + T(limit - 12) + "; Warm " + T(limit - 12) + " to below " + T(limit) + "; Limit " + T(limit) + " and above.") + '">' +
          '<span class="heat-edge heat-edge-low">' + escHtml(T(limit - 40)) + '</span>' +
          '<div class="heat-key-scale">' +
            '<div class="heat-key-bar" style="background:' + gradient + '"><span class="heat-key-tick"></span></div>' +
            '<div class="heat-key-zones">' +
              '<span class="heat-zone heat-z-cool">Cool</span>' +
              '<span class="heat-zone heat-z-normal">Normal</span>' +
              '<span class="heat-zone heat-z-warm">Warm</span>' +
              '<span class="heat-zone heat-z-limit" style="color:' + red.text + '">Limit</span>' +
            '</div>' +
          '</div>' +
          '<span class="heat-edge heat-edge-high">' + escHtml(T(limit)) + '</span>' +
        '</div>' + info;
    }
    const key = html + "|" + (limit == null ? "none" : limit) + "|" + unitBare();
    if (legend._heatKey !== key) {
      const hadFocus = document.activeElement && document.activeElement.id === "lrHeatInfo";
      legend.innerHTML = html;
      legend._heatKey = key;
      if (hadFocus) document.getElementById("lrHeatInfo").focus({ preventScroll: true });

      const zone = (cls, name, range, color) =>
        '<div class="heat-pop-row"><i class="heat-pop-dot" style="background:' + color + '"></i><span class="' + cls + '"' + (name === "Limit" ? ' style="color:' + red.text + '"' : '') + '>' + name + '</span><span class="heat-pop-range">' + escHtml(range) + '</span></div>';
      let body = '<div class="heat-pop-head"><strong id="lrHeatKeyTitle">Chip temperature</strong><button type="button" id="lrHeatKeyClose" aria-label="Close"><svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="m4 4 8 8M12 4l-8 8"/></svg></button></div>' +
        '<p class="heat-pop-intro">Colors follow each chip\'s temperature relative to the miner\'s limit.</p>';
      if (limit == null) {
        body += '<p class="heat-pop-intro">The miner has not reported a temperature limit.</p>';
      } else {
        body +=
          '<div class="heat-pop-gradient" style="background:' + gradient + '"></div>' +
          '<div class="heat-pop-ends"><span>' + escHtml(T(limit - 40)) + '</span><span>' + escHtml(T(limit)) + '</span></div>' +
          '<div class="heat-pop-zones">' +
            zone("", "Cool", "Below " + T(limit - 30), heatColor(limit - 35, limit).bar) +
            zone("", "Normal", N(limit - 30) + "–" + T(limit - 12), normal.bar) +
            zone("", "Warm", N(limit - 12) + "–" + T(limit), heatColor(limit - 8, limit).bar) +
            zone("", "Limit", T(limit) + " and above", red.bar) +
          '</div>' +
          '<div class="heat-pop-cues">' +
            '<div class="heat-pop-row"><span class="heat-symbol"><svg viewBox="0 0 10 10" width="8" height="8" aria-hidden="true"><path d="M5 .5 9.8 9.5H.2Z" fill="' + near.text + '"/></svg></span><span>Near limit (within ' + (useF() ? "9" : "5") + unitStr() + ')</span></div>' +
            '<div class="heat-pop-row"><span class="heat-symbol"><i class="heat-mini over" style="--mini:' + red.bar + '"></i></span><span>Over limit</span></div>' +
            '<div class="heat-pop-row"><span class="heat-symbol"><i class="heat-mini tick" style="--mini:' + normal.bar + '"><b></b></i></span><span>Limit line (' + escHtml(T(limit)) + ')</span></div>' +
            '<div class="heat-pop-row"><span class="heat-symbol hottest"><i class="heat-mini hot-mini" style="--mini:' + normal.bar + ';--ring:' + ring + '"></i></span><span>Hottest chip</span></div>' +
          '</div>';
      }
      pop.innerHTML = body;
    }
    fitHeatLegend();
    if (!pop.hidden) positionHeatKey();
  }

  function fitHeatLegend() {
    const legend = document.getElementById("lrHeatLegend");
    if (!legend) return;
    const scale = legend.querySelector(".heat-key-scale");
    if (!scale) return;
    legend.classList.remove("no-edges");
    const zones = [...legend.querySelectorAll(".heat-zone")];
    const warm = legend.querySelector(".heat-z-warm");
    const limit = legend.querySelector(".heat-z-limit");
    zones.forEach(z => { z.style.marginLeft = ""; });

    // Keep labels centered on their zones whenever there is room.
    // On narrow screens the right-aligned Limit label needs a small shift of Warm.
    const wr = warm.getBoundingClientRect(), lr = limit.getBoundingClientRect();
    const overlap = wr.right + 6 - lr.left;
    const normal = legend.querySelector(".heat-z-normal");
    const nr = normal.getBoundingClientRect();
    if (overlap > 0) {
      if (wr.left - overlap >= nr.right + 6) warm.style.marginLeft = (-overlap) + "px";
      else {
        legend.classList.add("no-edges");
        fitHeatLegendAfterFallback(legend);
        return;
      }
    }
  }
  function fitHeatLegendAfterFallback(legend) {
    const warm = legend.querySelector(".heat-z-warm");
    const limit = legend.querySelector(".heat-z-limit");
    const wr = warm.getBoundingClientRect(), lr = limit.getBoundingClientRect();
    const overlap = wr.right + 6 - lr.left;
    if (overlap > 0) warm.style.marginLeft = (-overlap) + "px";
  }

  let heatObserver = null;
  function watchHeat() {
    const block = document.getElementById("lrChipsBlock");
    if (!block) return;
    if (!heatObserver) {
      heatObserver = new MutationObserver(() => {
        const bars = block.querySelector(".cbars");
        if (heatLast && ((bars && (bars.dataset.heat !== "1" || !document.getElementById("lrHeatLegend"))) || (!bars && document.getElementById("lrHeatLegend")))) renderChipHeat(heatLast);
      });
      window.addEventListener("resize", fitHeatLegend);
    }
    if (heatObserverTarget !== block) {
      heatObserver.disconnect();
      heatObserver.observe(block, { childList: true, subtree: true });
      heatObserverTarget = block;
      if (window.ResizeObserver) {
        const foot = document.querySelector("#secHealth > .lr-cfoot");
        if (foot) new ResizeObserver(fitHeatLegend).observe(foot);
      }
    }
  }
  let heatObserverTarget = null;
  window.__chipHeat = {
    color: heatColor,
    position: heatPosition,
    stops: HEAT_STOPS,
    limit: () => STATE.live && STATE.live.data && STATE.live.data.temps ? STATE.live.data.temps.target : null
  };

  function updateHealth(s) {
    const U = unitStr();
    const hm = document.getElementById("lrHealthMeta");
    if (hm) hm.textContent = "Uptime " + s.upHuman;

    const maxTxt = s.maxC != null ? toUnit(s.maxC) + U : "—";
    const limTxt = toUnit(s.targetC) + U;
    const over = s.maxC != null && s.maxC >= s.targetC;
    const warm = !over && s.maxC != null && s.maxC >= s.targetC - 5;

    if (s.off) {
      setVerdict("lrHealthVerdict", "bad", "Miner offline · no sensor data");
    } else if (over) {
      setVerdict("lrHealthVerdict", "bad", "Overheating · chip " + s.hotIdx + " at " + maxTxt + ", limit " + limTxt);
    } else if (s.fanRpm === 0 && s.thsHero > 0) {
      setVerdict("lrHealthVerdict", "bad", "Fan stopped · chip " + s.hotIdx + " at " + maxTxt);
    } else if (warm) {
      setVerdict("lrHealthVerdict", "warn", "Running warm · chip " + s.hotIdx + " at " + maxTxt + ", limit " + limTxt);
    } else {
      setVerdict("lrHealthVerdict", "ok", "Healthy · hottest chip " + maxTxt + ", limit " + limTxt);
    }

    const boardTxt = s.boardC != null ? toUnit(s.boardC) + U : "n/a";
    const outTxt = s.outletC != null ? toUnit(s.outletC) + U : "n/a";
    const tempTip = "Avg " + (s.avgC != null ? toUnit(s.avgC, 1) + U : "—") + " · Limit " + limTxt + " · Board " + boardTxt + " · Outlet " + outTxt;
    const powSub = (s.volts != null ? s.volts + " V" : "—") + " · MPO " + (s.mpo != null ? s.mpo + " W" : "—");
    const effSub = s.ghw != null ? s.ghw.toFixed(1) + " GH/W" : "—";
    const fanSub = (s.fanPct != null ? Math.round(s.fanPct) + "%" : "—") + " · " + s.fanMode;

    const rowsEl = document.getElementById("lrHealthRows");
    if (rowsEl) {
      const tempCls = over ? " bad" : warm ? " warn" : "";
      const icon = paths => '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + paths + '</svg>';
      const tile = (label, svg, value, unit, sub, tip, cls) =>
        '<div class="lr-health-tile" tabindex="0" data-lr-tip="' + escHtml(tip) + '">' +
          '<div class="lr-ht-head">' + icon(svg) + '<span>' + escHtml(label) + '</span></div>' +
          '<div class="lr-ht-value' + (cls || "") + '">' + escHtml(String(value)) + '<span class="u">' + escHtml(unit) + '</span></div>' +
          '<div class="lr-ht-sub">' + escHtml(sub) + '</div>' +
        '</div>';
      const html =
        tile("Temperature", '<path d="M14 14.76V5a2 2 0 0 0-4 0v9.76a4 4 0 1 0 4 0z"/><path d="M12 9v8"/>',
          s.maxC != null ? toUnit(s.maxC) : "—", unitBare(),
          "avg " + (s.avgC != null ? toUnit(s.avgC) + U : "—") + " · limit " + limTxt, tempTip, tempCls) +
        tile("Power", '<path d="m13 2-9 12h7l-1 8 9-12h-7l1-8z"/>',
          s.watts != null ? Math.round(s.watts).toLocaleString("en-US") : "—", "W", powSub, powSub) +
        tile("Efficiency", '<path d="M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z"/><path d="m16 8-5 5"/><path d="M12 6v1M6 12h1M17 12h1"/>',
          s.effJ != null ? s.effJ.toFixed(1) : "—", "J/TH", effSub, effSub) +
        tile("Fan", '<path d="M10.8 12a10 10 0 0 1-1.1 5.2 3 3 0 0 0 5.5 2.4A10 10 0 0 0 12 12z"/><path d="M12 10.8a10 10 0 0 1-5.2-1.1 3 3 0 0 0-2.4 5.5A10 10 0 0 0 12 12z"/><path d="M13.2 12a10 10 0 0 1 1.1-5.2 3 3 0 0 0-5.5-2.4A10 10 0 0 0 12 12z"/><path d="M12 13.2a10 10 0 0 1 5.2 1.1 3 3 0 0 0 2.4-5.5A10 10 0 0 0 12 12z"/>',
          s.fanRpm != null ? Math.round(s.fanRpm).toLocaleString("en-US") : "—", "RPM", fanSub, fanSub);
      if (rowsEl._lrHtml !== html) {
        rowsEl.innerHTML = html;
        rowsEl._lrHtml = html;
      }
    }

    syncChipBarUnits();
    document.querySelectorAll("#lrChipsBlock .cb").forEach((c, idx) => {
      c.classList.toggle("over", over && (c.classList.contains("hot") || idx + 1 === s.hotIdx));
    });
    renderChipHeat(s); watchHeat();
    const footHint = document.getElementById("lrHealthFootHint");
    if (footHint) footHint.textContent = "Avg " + (s.avgC != null ? toUnit(s.avgC, 1) + U : "—") + " · Board " + boardTxt;
  }

  function updateMiningPool(s) {
    const srcMeta = document.querySelector("#secMining > .ch .r");
    const dstMeta = document.getElementById("lrMpMeta");
    if (srcMeta && dstMeta) {
      const clone = srcMeta.cloneNode(true);
      if (s.off) {
        const lv = clone.querySelector("#mineLive");
        if (lv) lv.remove();
      }
      if (dstMeta.innerHTML !== clone.innerHTML) dstMeta.innerHTML = clone.innerHTML;
    }

    const creditedLow = s.creditedWarn;
    const paceLagging = s.paceStatus === "lagging";

    if (s.off || s.aliveCount === 0) {
      setVerdict("lrMpVerdict", "bad", "Not connected to a pool");
    } else if (creditedLow) {
      setVerdict("lrMpVerdict", "warn", "Pool is crediting less than expected" +
        (s.lossPct > 0 ? " · " + s.lossPct.toFixed(1) + "% rejected or stale over the last hour" : " · rejected or stale shares"));
    } else if (paceLagging) {
      setVerdict("lrMpVerdict", "warn", "Share pace is lagging · less than 85% of expected over the last hour");
    } else {
      setVerdict("lrMpVerdict", "ok", "Mining normally · no sustained rejected or stale shares");
    }

    const paceState = s.paceStatus === "offline" || s.aliveCount === 0
      ? { txt: "Offline", cls: " bad" }
      : paceLagging
        ? { txt: "Lagging", cls: " warn" }
        : { txt: "On pace", cls: "" };
    const credCls = creditedLow ? " warn" : "";
    // Never substitute a raw share-count ratio for difficulty-weighted work.
    const credTxt = s.credited != null ? s.credited.toFixed(2) + "%" : "—";
    const credRule = " The first 15 minutes after HashWatch or the miner restarts are left out. " +
      "A warning needs rejected and stale shares above 2% of submitted work for a full hour, with both halves of that hour above 2%.";
    const credTip = (s.credited != null
      ? "Last hour: credited ÷ the work the miner reports."
      : "Not enough data yet to calculate credited ÷ the work the miner reports over the last hour.") + credRule;
    const credSub = (s.creditedSinceRestart != null ? s.creditedSinceRestart.toFixed(2) + "%" : "—") + " since restart";
    const credNote = s.credited != null && s.credited > 0 && s.credited < 98
      ? "Miner reports about " + Math.round((100 / s.credited - 1) * 100) + "% more than its shares prove (firmware estimate)"
      : "";
    const hashesPerShare = fmtCompactDiff(s.diff * 4294967296);
    const paceRecent = s.paceWindowSec >= 900;
    const paceTip = (paceRecent
      ? "Last hour (" + Math.round(s.paceWindowSec / 60) + " min measured): accepted shares ÷ minutes, excluding counter and miner resets. " +
        "Expected = average hashrate over the same samples ÷ (pool difficulty × 2³²), per minute. Lagging is below 85% of expected. "
      : "Less than 15 minutes of history: showing accepted shares since the miner started ÷ its uptime. " +
        "Expected = current hashrate ÷ (pool difficulty × 2³²), per minute. Lagging is not flagged until 15 minutes of history are available. ") +
      "Pool difficulty " +
      Math.round(s.diff).toLocaleString("en-US") + " (1 share ≈ " + hashesPerShare + " hashes).";

    const est = s.estDays > 0;
    const exactHashes = s.lifetimeHashesVal > 0 ? Math.round(s.lifetimeHashesVal).toLocaleString("en-US") : "0";
    const lifeTip = "This miner's lifetime shares = this miner's lifetime hashes (" + exactHashes + ") ÷ (8,192 × 2³²). " +
      "This converts this miner's lifetime work into shares at today's share size (8,192), because earlier pools used smaller shares." +
      (est ? " Miners kept hashing while HashWatch was offline (Dec 4–14 and Dec 19–26). Those " +
      s.estDays + " days are estimated from the average hashrate, and that estimate is included in both numbers." : "");
    const lifeVal = s.lifetimeHashesVal > 0 ? ((est ? "≈" : "") + lifetimeHashes(s.lifetimeHashesVal) + " hashes") : "—";
    const lifeSub = (s.lifetimeHashesVal > 0 ? "≈" + fmtCompactCount(s.sharesAllVal) : "—") +
      " shares (at today's share size) since " + escHtml(s.sinceLabel) +
      (est ? ' · <span class="lr-dotted" tabindex="0" data-lr-tip="' + escHtml(lifeTip) + '">' + s.estDays + ' days estimated</span>' : "");

    const rowsEl = document.getElementById("lrMpRows");
    if (rowsEl) {
      rowsEl.innerHTML =
        '<div class="lr-row">' +
          '<div class="lr-row-l"><span class="lr-row-k">Shares sent</span><span class="lr-row-s">since restart ' + escHtml(restartText()) + '</span></div>' +
          '<div class="lr-row-v">' + Math.round(s.accepted).toLocaleString("en-US") + '</div>' +
        '</div>' +
        '<div class="lr-row" tabindex="0" data-lr-tip="' + escHtml(credTip) + '"' + (credNote ? ' style="flex-wrap:wrap;row-gap:2px"' : '') + '>' +
          '<div class="lr-row-l"><span class="lr-row-k">Pool credited · last hour</span><span class="lr-row-s">' + escHtml(credSub) + '</span></div>' +
          '<div class="lr-row-v' + credCls + '">' + escHtml(credTxt) + '</div>' +
          (credNote ? '<div class="lr-row-s" style="flex-basis:100%">' + escHtml(credNote) + '</div>' : '') +
        '</div>' +
        '<div class="lr-row" tabindex="0" data-lr-tip="' + escHtml(paceTip) + '">' +
          '<div class="lr-row-l"><span class="lr-row-k">On pace</span><span class="lr-row-s">' + (paceRecent ? 'last hour' : 'since restart') + ' · ' + s.actualPace.toFixed(1) + ' shares/min · expected ' + s.expectedPace.toFixed(1) + '</span></div>' +
          '<div class="lr-row-v' + paceState.cls + '">' + paceState.txt + '</div>' +
        '</div>' +
        '<div class="lr-row" tabindex="0" data-lr-tip="' + escHtml(lifeTip) + '">' +
          '<div class="lr-row-l"><span class="lr-row-k">This miner\'s lifetime</span><span class="lr-row-s">' + lifeSub + '</span></div>' +
          '<div class="lr-row-v">' + escHtml(lifeVal) + '</div>' +
        '</div>';
    }

    // Real accepted-share delta -> fire soft share tick on Lottery meter (max 1 per poll)
    if (STATE.hydrated && STATE.lastAccepted !== null && s.accepted > STATE.lastAccepted) {
      fireShareTick();
    }
    STATE.lastAccepted = s.accepted;
  }

  /* ---------------- Lottery ("The Draw") ---------------- */
  function logPos(val, minV, maxV) {
    const lo = Math.log10(Math.max(1, minV));
    const hi = Math.log10(Math.max(minV * 10, maxV));
    const cur = Math.log10(Math.max(minV, Math.min(maxV, val)));
    return Math.max(0.03, Math.min(0.99, (cur - lo) / (hi - lo)));
  }

  function positionMarker(bestVal, targetVal) {
    const wrap = document.getElementById("lrTrackWrap");
    const fill = document.getElementById("lrTrackFill");
    const marker = document.getElementById("lrMarker");
    if (!wrap || !fill || !marker) return;
    const p = bestVal > 0 ? logPos(bestVal, 127e3, targetVal) : 0.03;
    fill.style.transform = "scaleX(" + p.toFixed(4) + ")";
    const w = wrap.clientWidth || 400;
    marker.style.transform = "translateX(" + Math.round(p * w) + "px)";
  }

  function fireShareTick() {
    const wrap = document.getElementById("lrTrackWrap");
    const marker = document.getElementById("lrMarker");
    if (!wrap || isReducedMotion() || document.hidden) return;
    const dot = document.createElement("span");
    dot.className = "lr-share-dot";
    const pct = 8 + Math.random() * 24;
    dot.style.left = pct.toFixed(1) + "%";
    wrap.appendChild(dot);
    setTimeout(() => dot.remove(), 1250);
    if (marker) {
      marker.classList.remove("pulse");
      void marker.offsetWidth;
      marker.classList.add("pulse");
    }
  }

  function insertRankedShare(list, entry) {
    const top = list.slice(0, 3);
    const val = +entry.diff || 0;
    if (top.some(it => Math.abs((+it.diff || 0) - val) < 1 && Math.abs((+it.t || 0) - (+entry.t || 0)) < 120)) return top;
    if (top.length >= 3 && val <= (+top[2].diff || 0)) return list;
    const idx = top.findIndex(it => val > (+it.diff || 0));
    top.splice(idx < 0 ? top.length : idx, 0, entry);
    return top.slice(0, 3);
  }

  function splitLotteryMeta() {
    const el = document.getElementById("lotMeta");
    if (!el || el.querySelector(".lr-lot-diff")) return;
    const first = el.firstChild;
    if (!first || first.nodeType !== Node.TEXT_NODE) return;
    const m = first.nodeValue.match(/^(difficulty\s+.*?)(\s+·\s+)(.*)$/s);
    if (!m) return;
    const full = document.createElement("span");
    full.className = "lr-lot-diff";
    full.textContent = m[1] + m[2];
    const age = document.createElement("span");
    age.className = "lr-lot-age";
    age.appendChild(document.createTextNode(m[3]));
    while (first.nextSibling) age.appendChild(first.nextSibling);
    el.replaceChild(full, first);
    el.appendChild(age);
    el.title = full.textContent + age.textContent;
  }
  let lotMetaObserver = null, observedLotMeta = null;
  function syncLotteryHeader() {
    const el = document.getElementById("lotMeta");
    if (!el) return;
    splitLotteryMeta();
    if (observedLotMeta !== el) {
      if (lotMetaObserver) lotMetaObserver.disconnect();
      observedLotMeta = el;
      lotMetaObserver = new MutationObserver(splitLotteryMeta);
      lotMetaObserver.observe(el, { childList: true, characterData: true, subtree: true });
    }
  }

  function bestLabel(val, target) {
    return (val > 0 ? "Best " + fmtCompactDiff(val) : "No shares yet") + " · needs " + fmtCompactDiff(target);
  }

  function showBestNotice(valTxt, target) {
    const slot = document.getElementById("lrCallSlot");
    const chip = document.getElementById("lrBestChip");
    const meta = document.getElementById("lrCallMeta");
    if (!slot || !chip || !meta) return;
    clearTimeout(slot._t);
    chip.textContent = "New best today · " + valTxt;
    slot.classList.add("show-toast");
    chip.setAttribute("aria-hidden", "false");
    meta.setAttribute("aria-hidden", "true");
    slot._t = setTimeout(() => {
      meta.textContent = bestLabel(STATE.bestShare, STATE.blockTarget || target);
      slot.classList.remove("show-toast");
      chip.setAttribute("aria-hidden", "true");
      meta.setAttribute("aria-hidden", "false");
    }, 2500);
  }

  function fireNewBest(nextVal, s) {
    if (!isFinite(nextVal) || nextVal <= 0) return;
    STATE.bestShare = Math.max(STATE.bestShare, nextVal);
    const valTxt = fmtCompactDiff(nextVal);
    const entry = {
      diff: nextVal,
      t: Date.now() / 1000,
      id: "live-" + Math.round(nextVal) + "-" + Math.round(Date.now() / 1000),
      miner: s.minerName,
      pool: s.poolLabel
    };
    const current = s.leaderboard.slice(0, 3);
    if (current.length < 3 || nextVal > (+current[2].diff || 0)) {
      STATE.addedShares.push(entry);
      STATE.addedShares.sort((a, b) => b.diff - a.diff);
      STATE.addedShares = STATE.addedShares.slice(0, 3);
      renderLotteryStubs(readLiveSnapshot(), true);
      const pop = document.getElementById("lrPop");
      if (pop && pop.classList.contains("on") && ((pop.querySelector(".lr-pop-t") || {}).textContent || "").startsWith("Ticket #")) hidePop();
    }

    positionMarker(nextVal, s.blockTarget);
    showBestNotice(valTxt, s.blockTarget);

    const marker = document.getElementById("lrMarker");
    if (marker) {
      marker.classList.add("best-hi");
      clearTimeout(marker._t);
      marker._t = setTimeout(() => marker.classList.remove("best-hi"), 2400);
    }

    if (isReducedMotion() || document.hidden) return;

    const sweep = document.getElementById("lrTrackSweep");
    if (sweep) {
      sweep.classList.remove("go");
      void sweep.offsetWidth;
      sweep.classList.add("go");
    }

    const wrap = document.getElementById("lrTrackWrap");
    if (wrap) {
      const p = logPos(nextVal, 127e3, s.blockTarget);
      const wr = wrap.getBoundingClientRect();
      const origin = p * (wr.width || 400);
      const colors = ["#f5a524", "#ffd27d", "#f0b44c", "#ffffff"];
      for (let i = 0; i < 12; i++) {
        const c = document.createElement("span");
        c.className = "lr-confetti";
        c.style.left = Math.round(origin) + "px";
        c.style.top = "50%";
        c.style.background = colors[i % colors.length];
        const ang = (Math.PI * 2 * i) / 12 + (Math.random() - 0.5) * 0.3;
        const dist = 20 + Math.random() * 26;
        const dx = Math.max(4 - origin, Math.min((wr.width || 400) - 10 - origin, Math.cos(ang) * dist * 1.5));
        const dy = (i % 2 === 0 ? -1 : 1) * Math.min(8, Math.max(3, (wr.height || 18) / 2 - 1)) * (0.45 + 0.55 * Math.abs(Math.sin(ang)));
        c.style.setProperty("--dx", dx.toFixed(1) + "px");
        c.style.setProperty("--dy", dy.toFixed(1) + "px");
        c.style.setProperty("--rot", Math.round((Math.random() - 0.5) * 260) + "deg");
        wrap.appendChild(c);
        c.addEventListener("animationend", () => c.remove(), { once: true });
        setTimeout(() => { if (c.parentNode) c.remove(); }, 950);
      }
    }
  }

  function renderLotteryStubs(s, liveChange) {
    const stubs = document.getElementById("lrStubs");
    if (!stubs) return;
    const top3 = s.leaderboard.slice(0, 3);
    if (!top3.length) {
      const empty = '<div class="lr-ex" style="grid-column:1/-1;padding:6px 0">Waiting for recorded best shares…</div>';
      if (stubs._lrHtml !== empty) { stubs.innerHTML = empty; stubs._lrHtml = empty; }
      return;
    }
    const nextHtml = top3.map((item, idx) => {
      const val = +item.diff || 0;
      const pctTxt = fmtPctOfBlock(val, s.blockTarget);
      const barW = Math.round(logPos(val, 127e3, s.blockTarget) * 100);
      const dt = relDate(item.t);
      const tsFull = item.t ? new Date(item.t * 1000).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "—";
      return '<button type="button" data-key="' + escHtml(item.id || ("share-" + Math.round(val) + "-" + Math.round(item.t || 0))) + '" class="lr-stub' + (idx === 0 ? ' r1' : '') + '"' +
        ' data-rank="' + (idx + 1) + '"' +
        ' data-val="' + escHtml(fmtCompactDiff(val)) + '"' +
        ' data-full="' + escHtml(Math.round(val).toLocaleString("en-US")) + '"' +
        ' data-pct="' + escHtml(pctTxt) + '"' +
        ' data-dt="' + escHtml(tsFull) + '"' +
        ' data-miner="' + escHtml(item.miner || s.minerName) + '"' +
        ' data-pool="' + escHtml(item.pool || s.poolLabel) + '">' +
        '<span class="lr-stub-rk">#' + (idx + 1) + '</span>' +
        '<span class="lr-stub-body">' +
          '<span class="lr-stub-top"><b class="lr-stub-val">' + escHtml(fmtCompactDiff(val)) + '</b><span class="lr-stub-dt">' + escHtml(dt) + '</span></span>' +
          '<span class="lr-stub-bar"><i><em style="width:' + barW + '%"></em></i><span>' + escHtml(pctTxt) + '</span></span>' +
        '</span>' +
      '</button>';
    }).join("");
    if (stubs._lrHtml === nextHtml) return;
    const before = new Map();
    [...stubs.children].forEach(el => { if (el.dataset && el.dataset.key) before.set(el.dataset.key, el.getBoundingClientRect()); });
    const initialized = typeof stubs._lrHtml === "string";
    if (stubs.getAnimations) stubs.getAnimations({ subtree: true }).forEach(a => a.cancel());
    stubs.innerHTML = nextHtml;
    stubs._lrHtml = nextHtml;
    if ((initialized || liveChange) && before.size && !isReducedMotion()) {
      [...stubs.children].forEach(el => {
        if (!el.animate || !el.dataset.key) return;
        const old = before.get(el.dataset.key);
        const now = el.getBoundingClientRect();
        if (old) {
          const dx = old.left - now.left, dy = old.top - now.top;
          if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) {
            el.animate([
              { transform: "translate(" + dx + "px," + dy + "px)", opacity: 0.25 },
              { transform: "translate(0,0)", opacity: 1 }
            ], { duration: 380, easing: "cubic-bezier(.22,1,.36,1)" });
          }
        } else {
          el.animate([
            { transform: "translateY(-8px)", opacity: 0 },
            { transform: "translateY(0)", opacity: 1 }
          ], { duration: 380, easing: "cubic-bezier(.22,1,.36,1)" });
        }
      });
    }
  }

  function foundBlockLabel(count) {
    if (count > 1) return "Block found · " + count + " blocks won";
    const live = STATE.live || {};
    const stats = live.lottery && live.lottery.stats;
    const validTime = t => t != null && Number.isFinite(+t) && +t > 0;
    const latest = list => list.reduce((a, b) => (!a || +b.t >= +a.t ? b : a), null);
    let found = null;
    if (stats && Array.isArray(stats.blocks)) {
      const blocks = stats.blocks.filter(b => b && validTime(b.t));
      const matching = blocks.filter(b => +b.count === count);
      found = latest(matching.length ? matching : blocks);
    }
    if (!found && STATE.minerId && Array.isArray(live.alerts)) {
      found = latest(live.alerts.filter(a => a && a.kind === "block" && a.miner === STATE.minerId && validTime(a.t)));
    }
    if (!found && stats && Array.isArray(stats.badges)) {
      const badge = stats.badges.find(b => b && b.id === "first_block" && validTime(b.earned));
      if (badge) found = { t: badge.earned };
    }
    const parts = ["Block found"];
    if (found) {
      // Only use a height recorded with this miner's own find, never the current network tip.
      const height = +found.height;
      if (Number.isInteger(height) && height > 0) parts.push("#" + height.toLocaleString("en-US"));
      parts.push(new Date(+found.t * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric" }));
    }
    return parts.join(" · ");
  }

  function updateLottery(s) {
    if (s.blocksFound > 0) {
      setVerdict("lrLotVerdict", "ok", foundBlockLabel(s.blocksFound));
    } else if (s.off || s.thsHero <= 0) {
      setVerdict("lrLotVerdict", "warn", "Paused · not trying tickets right now");
    } else {
      setVerdict("lrLotVerdict", "ok", "No block yet · keep hashing");
    }

    const ov = document.getElementById("lrOddsVal");
    if (ov) ov.textContent = s.oneInDay > 0 ? fmtOneIn(s.oneInDay) : "—";
    const pv = document.getElementById("lrPrizeVal");
    if (pv) pv.textContent = s.prizeUsd > 0 ? "$" + Math.round(s.prizeUsd).toLocaleString("en-US") : "—";
    const ps = document.getElementById("lrPrizeSub");
    if (ps) ps.textContent = s.subsidyBtc.toFixed(3).replace(/0+$/, "").replace(/\.$/, "") + " BTC + fees";

    STATE.tixBase = s.tixToday;
    STATE.tixSyncMs = Date.now();
    const tv = document.getElementById("lrTixVal");
    if (tv) tv.textContent = s.tixToday > 0 ? (s.tixToday / 1e15).toFixed(2) + "Q" : "0.00Q";
    const ts = document.getElementById("lrTixSub");
    if (ts) {
      const earnedQ = s.tixToday >= 1e15 ? (s.tixToday / 1e15).toFixed(0) + "Q" : lifetimeHashes(s.tixToday);
      ts.textContent = "Earned " + earnedQ + " hashes so far" + (s.earnedOneIn > 0 ? " · ~" + fmtOneIn(s.earnedOneIn) : "");
    }

    // Detect real new best share strictly above previous poll after initial hydration
    const currentBestSignal = Math.max(s.bestToday, s.bestShare);
    if (STATE.hydrated && STATE.lastBestToday !== null && currentBestSignal > STATE.lastBestToday) {
      fireNewBest(currentBestSignal, s);
    }
    STATE.lastBestToday = currentBestSignal;
    STATE.bestShare = Math.max(STATE.bestShare, s.bestShare);
    STATE.blockTarget = s.blockTarget;

    syncLotteryHeader();
    const cm = document.getElementById("lrCallMeta");
    const slot = document.getElementById("lrCallSlot");
    if (cm && !(slot && slot.classList.contains("show-toast"))) {
      cm.textContent = bestLabel(STATE.bestShare, s.blockTarget);
    }
    const sm = document.getElementById("lrScaleMax");
    if (sm) sm.textContent = fmtCompactDiff(s.blockTarget);
    positionMarker(STATE.bestShare, s.blockTarget);

    renderLotteryStubs(s, false);
  }

  // Smooth live Tickets today interpolation (150ms, paused on reduced motion or hidden tab)
  setInterval(() => {
    if (document.hidden || isReducedMotion() || !STATE.live) return;
    const tv = document.getElementById("lrTixVal");
    if (!tv) return;
    const s = readLiveSnapshot();
    if (s.off || s.thsHero <= 0) return;
    const dtSec = Math.max(0, (Date.now() - STATE.tixSyncMs) / 1000);
    const cur = STATE.tixBase + s.thsHero * 1e12 * dtSec;
    const txt = (cur / 1e15).toFixed(2) + "Q";
    if (tv.textContent !== txt) tv.textContent = txt;
  }, 150);

  /* ---------------- Popovers (Odds + Ticket Stubs) ---------------- */
  function positionPop(anchor) {
    const pop = document.getElementById("lrPop");
    if (!pop || !anchor) return;
    pop.classList.add("on");
    const r = anchor.getBoundingClientRect();
    const pw = pop.offsetWidth || 280;
    const ph = pop.offsetHeight || 120;
    let left = Math.min(window.innerWidth - pw - 12, Math.max(12, r.left));
    let top = r.top - ph - 10;
    if (top < 12) top = r.bottom + 10;
    pop.style.left = left + "px";
    pop.style.top = top + "px";
  }

  function hidePop() {
    const pop = document.getElementById("lrPop");
    if (pop) { pop.classList.remove("on"); pop.dataset.pinned = "0"; pop.dataset.kind = ""; }
    const ob = document.getElementById("lrOddsBtn");
    if (ob) ob.setAttribute("aria-expanded", "false");
  }

  function showOddsPop(anchor, pin) {
    const pop = document.getElementById("lrPop");
    if (!pop) return;
    const s = readLiveSnapshot();
    if (!s.oneInDay) return;
    const flips = Math.max(1, Math.round(Math.log2(Math.max(2, s.oneInDay))));
    const calcYears = s.thsHero > 0 && s.blockTarget > 0
      ? (s.blockTarget * 4294967296) / (s.thsHero * 1e12) / 31557600
      : s.yearsPerBlock;
    const yrs = fmtYears(calcYears);
    pop.innerHTML =
      '<div class="lr-pop-t">What ' + escHtml(fmtOneIn(s.oneInDay)) + ' feels like</div>' +
      '<p class="lr-pop-p"><strong>About like flipping ' + flips + ' heads in a row.</strong></p>' +
      '<p class="lr-pop-p">At ' + s.thsHero.toFixed(2) + ' TH/s, about a <strong>1-in-' + yrs + '-year</strong> shot.</p>' +
      '<p class="lr-pop-p" style="color:var(--t3);margin-top:6px">' + escHtml(fmtPctSmall(s.chanceDay)) + '/day · ' + escHtml(fmtPctSmall(s.chanceYear)) + '/year</p>';
    pop.dataset.pinned = pin ? "1" : "0";
    pop.dataset.kind = "odds";
    const ob = document.getElementById("lrOddsBtn");
    if (ob) ob.setAttribute("aria-expanded", "true");
    positionPop(anchor || ob);
  }

  function showStubPop(stub) {
    const pop = document.getElementById("lrPop");
    if (!pop || !stub) return;
    pop.innerHTML =
      '<div class="lr-pop-t">Ticket #' + escHtml(stub.dataset.rank) + ' · ' + escHtml(stub.dataset.val) + '</div>' +
      '<div class="lr-pop-kv"><span>Miner</span><b>' + escHtml(stub.dataset.miner) + '</b></div>' +
      '<div class="lr-pop-kv"><span>Pool</span><b>' + escHtml(stub.dataset.pool) + '</b></div>' +
      '<div class="lr-pop-kv"><span>Full difficulty</span><b>' + escHtml(stub.dataset.full) + '</b></div>' +
      '<div class="lr-pop-kv"><span>Closeness to block</span><b>' + escHtml(stub.dataset.pct) + '</b></div>' +
      '<div class="lr-pop-kv"><span>Found</span><b>' + escHtml(stub.dataset.dt) + '</b></div>';
    pop.dataset.pinned = "1";
    pop.dataset.kind = "stub";
    positionPop(stub);
  }

  /* ---------------- Details Drawer ---------------- */
  function restoreBorrowed() {
    const mSrc = document.getElementById("lrMpSrc");
    const mine = document.getElementById("secMining");
    const ps = document.getElementById("secPools");
    if (mSrc && mine) {
      const mt = document.getElementById("mineTime");
      if (mt && !mine.contains(mt)) mine.appendChild(mt);
      const gu = document.querySelector("#lrDrawer .guess");
      if (gu && !mine.contains(gu)) mine.appendChild(gu);
      const td = document.getElementById("mineToday");
      if (td && td.parentElement && !mine.contains(td)) mine.appendChild(td);
    }
    if (mSrc && ps) {
      const st = document.getElementById("psStrip");
      const pl = document.getElementById("psPools");
      if (st && !ps.contains(st)) ps.appendChild(st);
      if (pl && !ps.contains(pl)) ps.appendChild(pl);
    }
  }

  function closeDrawer() {
    restoreBorrowed();
    STATE.activeDrawer = null;
    const sc = document.getElementById("lrScrim");
    const dr = document.getElementById("lrDrawer");
    if (sc) sc.classList.remove("on");
    if (dr) dr.classList.remove("on");
  }

  function openDrawer(which) {
    restoreBorrowed();
    hidePop();
    STATE.activeDrawer = which;
    const s = readLiveSnapshot();
    const U = unitStr();
    const sc = document.getElementById("lrScrim");
    const dr = document.getElementById("lrDrawer");
    const title = document.getElementById("lrDrawerTitle");
    const sub = document.getElementById("lrDrawerSub");
    const body = document.getElementById("lrDrawerBody");
    if (!dr || !body) return;
    body.innerHTML = "";

    if (which === "mining") {
      title.textContent = "Mining & pool details";
      sub.textContent = s.minerName + " · live technical breakdown";

      const sec1 = document.createElement("div");
      sec1.className = "lr-dsec";
      sec1.innerHTML = '<div class="lr-dsec-h">Recent blocks</div>';
      const mt = document.getElementById("mineTime");
      if (mt) sec1.appendChild(mt);
      body.appendChild(sec1);

      const sec2 = document.createElement("div");
      sec2.className = "lr-dsec lr-d-guess";
      sec2.innerHTML = '<div class="lr-dsec-h">Guesses this round</div><div class="lr-dbox" id="lrDGuessBox"></div>';
      const gbox = sec2.querySelector("#lrDGuessBox");
      const guess = document.querySelector("#secMining .guess");
      if (guess) gbox.appendChild(guess);
      const today = document.getElementById("mineToday");
      if (today) gbox.appendChild(today);
      body.appendChild(sec2);

      const bh = (document.querySelector("#mineStats .lc-ms:first-child b") || {}).textContent || "—";
      const pd = !s.off && s.diff > 0 ? Math.round(s.diff).toLocaleString("en-US") : "—";
      const sec3 = document.createElement("div");
      sec3.className = "lr-dsec";
      sec3.innerHTML =
        '<div class="lr-dsec-h">Network &amp; pool</div>' +
        '<div class="lr-dbox">' +
          '<div class="lr-row"><div class="lr-row-l"><span class="lr-row-k">Block height</span><span class="lr-row-s">current network block</span></div><div class="lr-row-v">' + escHtml(bh) + '</div></div>' +
          '<div class="lr-row"><div class="lr-row-l"><span class="lr-row-k">Pool difficulty</span><span class="lr-row-s">miner stratum target</span></div><div class="lr-row-v">' + escHtml(pd) + '</div></div>' +
        '</div>';
      const strip = document.getElementById("psStrip");
      if (strip) sec3.appendChild(strip);
      body.appendChild(sec3);

      const sec4 = document.createElement("div");
      sec4.className = "lr-dsec";
      sec4.innerHTML = '<div class="lr-dsec-h">Pools &amp; workers</div>';
      const pl = document.getElementById("psPools");
      if (pl) sec4.appendChild(pl);
      body.appendChild(sec4);

      const footItems = [...document.querySelectorAll("#psFoot > div")].map(el => ({
        k: (el.querySelector("span") || {}).textContent || "",
        v: (el.querySelector("b") || {}).textContent || "—"
      }));
      const sec5 = document.createElement("div");
      sec5.className = "lr-dsec";
      sec5.innerHTML = '<div class="lr-dsec-h">Diagnostics</div><div class="lr-dbox">' +
        footItems.map(it => '<div class="lr-row"><div class="lr-row-l"><span class="lr-row-k">' + escHtml(it.k) + '</span></div><div class="lr-row-v">' + escHtml(it.v) + '</div></div>').join("") +
      '</div>';
      body.appendChild(sec5);

    } else if (which === "health") {
      title.textContent = "Miner health details";
      sub.textContent = s.minerName + " · sensors, power & cooling";
      const boardTxt = s.boardC != null ? toUnit(s.boardC) + U : "n/a";
      const outTxt = s.outletC != null ? toUnit(s.outletC) + U : "n/a";
      const minChip = s.chips.length ? Math.min(...s.chips) : null;
      const spread = minChip != null && s.maxC != null ? (s.maxC - minChip) : null;

      body.innerHTML =
        '<div class="lr-dsec"><div class="lr-dsec-h">Temperatures</div><div class="lr-dbox">' +
          '<div class="lr-row"><div class="lr-row-l"><span class="lr-row-k">Hottest chip</span><span class="lr-row-s">highest across ' + (s.chips.length || "—") + ' chips</span></div><div class="lr-row-v">Chip ' + s.hotIdx + ' · ' + (s.maxC != null ? toUnit(s.maxC) + U : "—") + '</div></div>' +
          '<div class="lr-row"><div class="lr-row-l"><span class="lr-row-k">Average</span><span class="lr-row-s">across all chips</span></div><div class="lr-row-v">' + (s.avgC != null ? toUnit(s.avgC, 1) + U : "—") + '</div></div>' +
          '<div class="lr-row"><div class="lr-row-l"><span class="lr-row-k">Board / Outlet</span><span class="lr-row-s">enclosure sensors</span></div><div class="lr-row-v">' + boardTxt + ' / ' + outTxt + '</div></div>' +
          '<div class="lr-row"><div class="lr-row-l"><span class="lr-row-k">Target limit</span><span class="lr-row-s">thermal throttle ceiling</span></div><div class="lr-row-v">' + toUnit(s.targetC) + U + '</div></div>' +
          '<div class="lr-row"><div class="lr-row-l"><span class="lr-row-k">Chip spread</span><span class="lr-row-s">hottest minus coolest chip</span></div><div class="lr-row-v">' + (spread != null ? toSpread(spread) : "—") + '</div></div>' +
          '<div class="lr-row"><div class="lr-row-l"><span class="lr-row-k">Coolest chip</span><span class="lr-row-s">minimum across chips</span></div><div class="lr-row-v">' + (minChip != null ? toUnit(minChip) + U : "—") + '</div></div>' +
        '</div></div>' +
        '<div class="lr-dsec"><div class="lr-dsec-h">Power &amp; cooling</div><div class="lr-dbox">' +
          '<div class="lr-row"><div class="lr-row-l"><span class="lr-row-k">Wall power</span><span class="lr-row-s">MPO ' + (s.mpo != null ? s.mpo + ' W' : '—') + '</span></div><div class="lr-row-v">' + (s.watts != null ? Math.round(s.watts) + ' W' : '—') + '</div></div>' +
          '<div class="lr-row"><div class="lr-row-l"><span class="lr-row-k">Supply voltage</span><span class="lr-row-s">DC input</span></div><div class="lr-row-v">' + (s.volts != null ? s.volts + ' V' : '—') + '</div></div>' +
          '<div class="lr-row"><div class="lr-row-l"><span class="lr-row-k">Efficiency</span><span class="lr-row-s">' + (s.ghw != null ? s.ghw.toFixed(1) + ' GH/W' : '—') + '</span></div><div class="lr-row-v">' + (s.effJ != null ? s.effJ.toFixed(1) + ' J/TH' : '—') + '</div></div>' +
          '<div class="lr-row"><div class="lr-row-l"><span class="lr-row-k">Fan</span><span class="lr-row-s">' + (s.fanPct != null ? Math.round(s.fanPct) + '%' : '—') + ' · ' + escHtml(s.fanMode) + '</span></div><div class="lr-row-v">' + (s.fanRpm != null ? Math.round(s.fanRpm).toLocaleString("en-US") + ' RPM' : '—') + '</div></div>' +
        '</div></div>' +
        '<div class="lr-dsec"><div class="lr-dsec-h">Session</div><div class="lr-dbox">' +
          '<div class="lr-row"><div class="lr-row-l"><span class="lr-row-k">Uptime</span><span class="lr-row-s">since ' + escHtml(restartText()) + '</span></div><div class="lr-row-v">' + escHtml(s.upHuman) + '</div></div>' +
          '<div class="lr-row"><div class="lr-row-l"><span class="lr-row-k">Chip count</span><span class="lr-row-s">active ASICs reporting</span></div><div class="lr-row-v">' + (s.chips.length || "—") + '</div></div>' +
        '</div></div>';

    } else if (which === "lottery") {
      title.textContent = "Lottery details";
      sub.textContent = "Odds, tickets & best shares";
      const flips = s.oneInDay > 0 ? Math.max(1, Math.round(Math.log2(Math.max(2, s.oneInDay)))) : 0;
      const calcYears = s.thsHero > 0 && s.blockTarget > 0
        ? (s.blockTarget * 4294967296) / (s.thsHero * 1e12) / 31557600
        : s.yearsPerBlock;
      body.innerHTML =
        '<div class="lr-dsec"><div class="lr-dsec-h">Odds &amp; tickets</div><div class="lr-dbox">' +
          '<div class="lr-row"><div class="lr-row-l"><span class="lr-row-k">Today\u2019s chance</span><span class="lr-row-s">' + (flips ? 'about like ' + flips + ' heads in a row' : '—') + '</span></div><div class="lr-row-v amber">' + escHtml(s.oneInDay > 0 ? fmtOneIn(s.oneInDay) : '—') + '</div></div>' +
          '<div class="lr-row"><div class="lr-row-l"><span class="lr-row-k">Daily / yearly odds</span><span class="lr-row-s">exact probability</span></div><div class="lr-row-v">' + escHtml(fmtPctSmall(s.chanceDay)) + ' / ' + escHtml(fmtPctSmall(s.chanceYear)) + '</div></div>' +
          '<div class="lr-row"><div class="lr-row-l"><span class="lr-row-k">Time to block</span><span class="lr-row-s">average at ' + s.thsHero.toFixed(2) + ' TH/s</span></div><div class="lr-row-v">' + escHtml(fmtYears(calcYears)) + ' years</div></div>' +
          '<div class="lr-row"><div class="lr-row-l"><span class="lr-row-k">Tickets today</span><span class="lr-row-s">1 hash = 1 ticket</span></div><div class="lr-row-v">' + (s.tixToday >= 1e15 ? (s.tixToday / 1e15).toFixed(2) + 'Q' : lifetimeHashes(s.tixToday)) + '</div></div>' +
          '<div class="lr-row"><div class="lr-row-l"><span class="lr-row-k">Block reward</span><span class="lr-row-s">' + s.subsidyBtc.toFixed(3).replace(/0+$/, "").replace(/\.$/, "") + ' BTC + ' + s.feesBtc.toFixed(3) + ' fees · $' + Math.round(s.btcPrice).toLocaleString("en-US") + '/BTC</span></div><div class="lr-row-v">' + (s.prizeUsd > 0 ? '$' + Math.round(s.prizeUsd).toLocaleString("en-US") : '—') + '</div></div>' +
          '<div class="lr-row"><div class="lr-row-l"><span class="lr-row-k">Network difficulty</span><span class="lr-row-s">' + Math.round(s.blockTarget).toLocaleString("en-US") + '</span></div><div class="lr-row-v">' + escHtml(fmtCompactDiff(s.blockTarget)) + '</div></div>' +
        '</div></div>' +
        '<div class="lr-dsec lr-d-best"><div class="lr-dsec-h">Best shares</div><div class="lr-dbox">' +
          (s.leaderboard.length ? s.leaderboard.slice(0, 10).map((it, idx) =>
            '<div class="lr-row"><div class="lr-row-l"><span class="lr-row-k">#' + (idx + 1) + ' · ' + escHtml(fmtCompactDiff(+it.diff)) + '</span><span class="lr-row-s">' + escHtml(fmtPctOfBlock(+it.diff, s.blockTarget)) + ' of block</span></div><div class="lr-row-v">' + escHtml(relDate(it.t)) + '</div></div>'
          ).join("") : '<div class="lr-row"><div class="lr-row-l"><span class="lr-row-s">No recorded shares yet</span></div></div>') +
        '</div></div>';
    }

    if (sc) sc.classList.add("on");
    dr.classList.add("on");
  }

  /* ---------------- Hero Chart Legend & ResizeObserver ---------------- */
  const desktopHero = window.matchMedia("(min-width: 1280px)");
  let chartObserver = null, observedChart = null, chartFrame = 0;
  function redrawHeroChart() {
    cancelAnimationFrame(chartFrame);
    chartFrame = requestAnimationFrame(() => {
      const hc = document.getElementById("heroChart");
      if (!hc || !hc.clientWidth || !hc.clientHeight) return;
      if (typeof window.hwDrawHeroChart === "function") window.hwDrawHeroChart();
    });
  }
  function compactHeroLayout() {
    const hero = document.querySelector(".app .hero");
    if (!hero) return;
    const tools = hero.querySelector(".hero-tools");
    const headRight = hero.querySelector(".lr-hero-ch .r");
    const hc = hero.querySelector("#heroChart");
    if (tools && headRight && hc) {
      if (desktopHero.matches) {
        if (tools.parentElement !== headRight) headRight.insertBefore(tools, headRight.firstChild);
      } else if (tools.parentElement !== hero) {
        hero.insertBefore(tools, hc);
      }
    }
    if (hc && hc !== observedChart && window.ResizeObserver) {
      if (chartObserver) chartObserver.disconnect();
      observedChart = hc;
      chartObserver = new ResizeObserver(redrawHeroChart);
      chartObserver.observe(hc);
    }
    redrawHeroChart();
  }

  function applyLayout() {
    try {
      ensureShell();
      headerCompact();
      if (!document.querySelector(".app .main")) return;
      const s = readLiveSnapshot();
      updateHero(s);
      updateHealth(s);
      updateMiningPool(s);
      updateLottery(s);
      compactHeroLayout();
      if (STATE.live && STATE.live.data) STATE.hydrated = true;
    } catch (e) {
      console.warn("layout-review:", e);
    }
  }

  window.addEventListener("hw:live", (e) => {
    const det = e.detail || {};
    if (det.state) STATE.state = det.state;
    if (det.minerId && det.minerId !== STATE.minerId) {
      STATE.minerId = det.minerId;
      STATE.lastAccepted = null;
      STATE.lastBestToday = null;
      STATE.bestShare = 0;
      STATE.addedShares = [];
      STATE.hydrated = false;
      closeDrawer();
      hidePop();
    }
    if (det.live) {
      STATE.live = det.live;
      const pools = det.live.data && det.live.data.pools;
      if (Array.isArray(pools)) {
        const ap = pools.find(p => p.stratum_active) || pools.find(p => String(p.status || "").toLowerCase() === "alive");
        if (ap) STATE.workDiff = +(ap.work_difficulty > 0 ? ap.work_difficulty : (ap.difficulty || 8192));
      }
    }
    applyLayout();
  });

  window.addEventListener("hw:lotto", (e) => {
    const det = e.detail || {};
    if (det.lottery && STATE.live) {
      STATE.live.lottery = det.lottery;
      applyLayout();
    }
  });

  window.addEventListener("resize", () => {
    if (STATE.live) applyLayout();
  });

  window.addEventListener("hw:tempunit", () => {
    applyLayout();
    if (STATE.activeDrawer === "health") openDrawer("health");
  });

  window.addEventListener("hashchange", () => {
    closeDrawer();
    hidePop();
    hideTip();
    setTimeout(applyLayout, 60);
  });
})();
