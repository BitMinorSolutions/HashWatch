/* HashWatch v0.9.20 frontend (single page) — vanilla JS + uPlot. Design: docs/DESIGN.md */
(() => {
"use strict";
const APP = document.body.dataset.app || "HashWatch";
const TAG = document.body.dataset.tagline || "";
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const root = $("#root");
const S = { state: null, miner: null, data: null, hist: [], range: 3600, err: null, charts: [], can: false, route: "overview",
  ctl: { mode: "fixed", color: "#f5a524", bright: 100, dirty: false, init: false }, series: { hhero: true, h5m: true },
  alerts: [], alertSeen: null, kinds: [], desktop: false, desktopOK: false, remote: {}, rem: null };
const LS = { get: (k, d = "") => { try { return localStorage.getItem(k) ?? d; } catch (e) { return d; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch (e) {} } };

/* ---------------- utils ---------------- */
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
// Public worker label: suffix after the last '.', or "Worker N". Never the BTC payout address.
function workerLabel(user, index) {
  const u = String(user == null ? "" : user).trim();
  const i = u.lastIndexOf(".");
  if (i >= 0 && i < u.length - 1) {
    const suf = u.slice(i + 1).trim();
    if (suf) return suf;
  }
  const n = index >= 1 ? index : 1;
  return "Worker " + n;
}
function poolIndex(ps, p) {
  const i = (ps || []).indexOf(p);
  return i >= 0 ? i + 1 : 1;
}
const isNum = (v) => v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v));
const fmt = (v, d = 0) => isNum(v) ? Number(v).toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d }) : "—";
function groupDigits(s) {
  s = String(s == null ? "0" : s).replace(/^[+-]/, "");
  if (!s) s = "0";
  let i = 0; while (i < s.length - 1 && s.charAt(i) === "0") i++;
  s = s.slice(i);
  let out = "";
  while (s.length > 3) { out = "," + s.slice(-3) + out; s = s.slice(0, -3); }
  return s + out;
}
// hashes = TH/s × 1e12 × ms / 1000, as a BigInt (long rounds pass 2^53).
function hashesFor(ths, ms) {
  if (!isNum(ths) || ths <= 0 || !(ms > 0)) return 0n;
  return BigInt(Math.max(0, Math.round(+ths * 1000))) * 1000000n * BigInt(Math.round(ms));
}
// Estimate only: hashrate × time since the block (used when the miner's own counter can't cover the round).
function estimateSince(ths, tipUnix, nowMs) {
  if (!tipUnix) return "0";
  return hashesFor(ths, Math.max(0, nowMs - tipUnix * 1000)).toString();
}
// The real count: the server's reading of the miner's counter, carried forward
// smoothly at the live hashrate until the next poll re-anchors it.
function roundNow(R, ths, nowMs, capS) {
  let base; try { base = BigInt(R.hashes || "0"); } catch (e) { base = 0n; }
  const ms = Math.min(Math.max(0, nowMs - (+R.at_ms || nowMs)), capS * 1000);
  return (base + hashesFor(ths, ms)).toString();
}
const cap = (s) => String(s || "").replace(/^\w/, c => c.toUpperCase());
const ic = (n, c = "") => `<svg class="i ${c}" aria-hidden="true"><use href="#${n}"/></svg>`;
function si(v, d = 2) { if (!isNum(v)) return "—"; v = +v; const u = ["", "K", "M", "G", "T", "P", "E"]; let i = 0;
  while (Math.abs(v) >= 1000 && i < u.length - 1) { v /= 1000; i++; } return v.toFixed(i ? d : 0) + u[i]; }
function rel(unix) { if (!unix) return "—"; const s = Math.max(0, Math.round(Date.now() / 1000 - unix));
  if (s < 5) return "just now"; if (s < 60) return s + "s ago"; if (s < 3600) return Math.floor(s / 60) + "m ago";
  if (s < 86400) return Math.floor(s / 3600) + "h ago"; return Math.floor(s / 86400) + "d ago"; }
const absTime = (u) => u ? new Date(u * 1000).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "—";
const TONE = { celebrate: ["party-popper", "accent"], good: ["circle-check", "good"], warn: ["triangle-alert", "warn"], bad: ["circle-alert", "bad"], info: ["bell", "info"] };
function toast(msg, level = "good", sub = "") { const t = $("#toast"), [i, c] = TONE[level] || TONE.good;
  t.className = "t-" + c; t.innerHTML = ic(i) + `<span><b>${esc(msg)}</b>${sub ? `<small>${esc(sub)}</small>` : ""}</span>`;
  requestAnimationFrame(() => t.classList.add("on")); clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove("on"), sub ? 5200 : 2600); }
async function api(path, opts = {}) {
  const method = (opts.method || "GET").toUpperCase();
  const o = { credentials: "same-origin", cache: "no-store", ...opts, headers: { ...(opts.body ? { "Content-Type": "application/json" } : {}), ...(opts.headers || {}) } };
  if (method !== "GET" && method !== "HEAD" && S.csrf) o.headers["X-CSRF-Token"] = S.csrf;
  if (o.body && typeof o.body !== "string") o.body = JSON.stringify(o.body);
  const r = await fetch(path, o); let j = {}; try { j = await r.json(); } catch (e) {}
  if (j && j.csrf) S.csrf = j.csrf;
  if (r.status === 401 && path !== "/api/login" && path !== "/api/password") { boot(); throw new Error("Signed out"); }
  if (!r.ok) throw new Error(j.error || ("HTTP " + r.status));
  return j;
}
async function askMinerPassword() {
  if (!S.state || !S.state.auth_required) return "";
  if (isUser()) return promptDialog("Your password", "Enter your " + esc(APP) + " password to confirm this change.", "Password", "password", "Send");
  return promptDialog("Admin password", "Enter your HashWatch admin password. The view-only password will not work.", "Admin password", "password", "Send");
}
function tween(el, to, d, suffix = "") {
  if (!el) return;
  if (!isNum(to)) { el.textContent = "—"; el.dataset.v = ""; return; }
  const from = isNum(el.dataset.v) ? +el.dataset.v : (el.dataset.first ? null : to * 0.6); to = +to; el.dataset.v = to; el.dataset.first = 1;
  if (from === null || from === to || matchMedia("(prefers-reduced-motion: reduce)").matches) { el.textContent = fmt(to, d) + suffix; return; }
  const t0 = performance.now(), dur = 900; cancelAnimationFrame(el._raf);
  const step = (now) => { const p = Math.min(1, (now - t0) / dur), e = 1 - Math.pow(1 - p, 4);
    el.textContent = fmt(from + (to - from) * e, d) + suffix; if (p < 1) el._raf = requestAnimationFrame(step); };
  el._raf = requestAnimationFrame(step);
}
function unsk(el) { if (el && el.classList.contains("sk")) el.classList.remove("sk"); return el; }
const tgtOf = () => (S.data && S.data.temps && isNum(S.data.temps.target)) ? +S.data.temps.target : 90;
const CHIP_SAFETY_C = 95, AVG_OVER_TARGET_C = 2;
function tempTone(t, kind) {
  if (!isNum(t)) return "var(--t2)";
  if (kind === "max") return t >= CHIP_SAFETY_C ? "var(--bad)" : t >= CHIP_SAFETY_C - 5 ? "var(--warn)" : "var(--t1)";
  const g = tgtOf();
  return t > g + AVG_OVER_TARGET_C ? "var(--bad)" : t > g ? "var(--warn)" : "var(--t1)";
}
function heat(t, lo, hi) {
  if (!isNum(t)) return "#5f656e";
  const x = Math.max(0, Math.min(1, (t - lo) / Math.max(1, hi - lo)));
  const st = [[60, 159, 207], [60, 207, 142], [240, 180, 76], [240, 99, 99]];
  const seg = Math.min(2, Math.floor(x * 3)), f = x * 3 - seg;
  return `rgb(${st[seg].map((v, i) => Math.round(v + (st[seg + 1][i] - v) * f)).join(",")})`;
}
const logo = '<img src="/assets/icons/icon-192.png" alt="" width="28" height="28">';

/* ---------------- segmented control ---------------- */
function seg(el) {
  if (!el) return;
  let th = el.querySelector(".thumb"); if (!th) { th = document.createElement("span"); th.className = "thumb"; el.prepend(th); }
  const on = el.querySelector("button.on");
  if (!on) { th.style.opacity = 0; return; }
  th.style.opacity = 1; th.style.width = on.offsetWidth + "px"; th.style.transform = `translateX(${on.offsetLeft}px)`;
  if (!el._ro) { el._ro = new ResizeObserver(() => seg(el)); el._ro.observe(el); }
}
function segSet(el, attr, val) { $$("button", el).forEach(b => b.classList.toggle("on", b.dataset[attr] === String(val))); seg(el); }

/* ---------------- boot ---------------- */
async function loadSprite() {
  if ($("#lucide")) return;
  try { const t = await (await fetch("/assets/vendor/lucide.svg")).text(); const d = document.createElement("div"); d.id = "lucide"; d.innerHTML = t; d.style.display = "none"; document.body.prepend(d); } catch (e) {}
}
async function boot() {
  clearInterval(S.timer); await loadSprite();
  try { S.state = await api("/api/state"); if (S.state && S.state.csrf) S.csrf = S.state.csrf; if (S.state && S.state.fleet) S.fleet = S.state.fleet; }
  catch (e) { root.innerHTML = `<div class="center"><div class="auth"><h1>Can't reach ${esc(APP)}</h1><p class="lead">${esc(e.message)}</p></div></div>`; return; }
  const pi = S.state.pi, view = new URLSearchParams(location.search).get("view");
  if (pi && pi.mode && view !== "pi") return viewPiReconnect(); // this Mac shows the Pi: landing here means the Pi didn't answer
  if (S.state.shared && !S.state.authed) return viewShareOnly(); // through the share tunnel: link only, never a sign-in form
  if (S.state.auth_required && !S.state.authed) return viewLogin();
  if (pi && view === "pi") return viewPi();
  if (S.state.setup_needed) return viewSetup();
  const ms = S.state.miners || [];
  S.miner = ms.find(m => m.id === localStorage.getItem("hw_miner")) || ms[0];
  shell();
  moveOffer();
}

async function copyText(t) {
  try { await navigator.clipboard.writeText(t); return; } catch (e) {}
  const ta = document.createElement("textarea"); ta.value = t; ta.style.cssText = "position:fixed;opacity:0;top:0"; document.body.append(ta); ta.select();
  const ok = document.execCommand("copy"); ta.remove(); if (!ok) throw new Error("clipboard unavailable");
}

/* ---------------- "Move to Applications?" (macOS app run from Downloads / a disk image) ---------------- */
function moveOffer() {
  const inst = S.state.install;
  if (!inst || !inst.offer || S.moveShown || LS.get("hw_move_no") === "1") return;
  S.moveShown = true;
  const name = inst.name || APP, where = { "disk image": "the disk image", downloads: "your Downloads folder", translocated: "your Downloads folder" }[inst.where] || "outside Applications";
  const sc = document.createElement("div"); sc.className = "scrim";
  const d = document.createElement("div"); d.className = "dialog mac-alert"; d.setAttribute("role", "alertdialog"); d.setAttribute("aria-modal", "true"); d.setAttribute("aria-labelledby", "mvT");
  d.innerHTML = `<img class="ma-icon" src="/assets/icons/icon-192.png" alt="" width="64" height="64">
    <h2 id="mvT">Move ${esc(name)} to Applications?</h2>
    <p>${esc(name)} is running from ${esc(where)}. Move it to your Applications folder so it keeps working after you ${inst.where === "disk image" ? "eject the disk image" : "tidy up Downloads"}, and so it can start automatically.</p>
    <div class="err" id="mvE" role="alert"></div>
    <div class="acts"><button class="btn ghost" data-a="no">Not now</button><button class="btn accent" data-a="move">Move to Applications</button></div>`;
  document.body.append(sc, d); requestAnimationFrame(() => { sc.classList.add("on"); d.classList.add("on"); });
  const close = () => { sc.classList.remove("on"); d.classList.remove("on"); setTimeout(() => { sc.remove(); d.remove(); }, 220); document.removeEventListener("keydown", key); };
  const no = async () => { LS.set("hw_move_no", "1"); close(); try { await api("/api/install", { method: "POST", body: { action: "dismiss" } }); } catch (e) {} };
  const key = (e) => { if (e.key === "Escape") no(); };
  document.addEventListener("keydown", key);
  $('[data-a="no"]', d).onclick = no;
  const mv = $('[data-a="move"]', d); mv.focus();
  mv.onclick = async () => {
    mv.disabled = true; mv.textContent = "Moving…"; $("#mvE", d).textContent = "";
    let r;
    try { r = await api("/api/install", { method: "POST", body: { action: "move" } }); }
    catch (e) { mv.disabled = false; mv.textContent = "Try again"; $("#mvE", d).textContent = e.message; return; }
    clearInterval(S.timer); close();
    root.innerHTML = `<div class="center"><div class="auth view"><img class="auth-logo" src="/assets/icons/icon-192.png" alt="">${TAG ? `<div class="auth-tag">${esc(APP)} · ${esc(TAG)}</div>` : ""}
      <h1>Moved to Applications</h1><p class="lead" id="mvL">Restarting ${esc(name)} from Applications…</p></div></div>`;
    const t0 = Date.now(), oldId = r.id;
    const poll = async () => {
      try { const p = await (await fetch("/api/ping", { cache: "no-store" })).json(); if (p.id && p.id !== oldId) { location.reload(); return; } } catch (e) {}
      if (Date.now() - t0 > 25000) { $("#mvL").innerHTML = `${esc(name)} is now in Applications. Open it from there (or Launchpad).${inst.where === "disk image" ? " You can eject the disk image." : " You can delete the copy in Downloads."}`; return; }
      setTimeout(poll, 700);
    };
    setTimeout(poll, 1200);
  };
}

/* ---------------- login / setup ---------------- */
// Through the share tunnel with no (or an expired) share-link session: there is nothing to sign in to.
function viewShareOnly() { document.body.classList.remove("dash-v31");
  root.innerHTML = `<div class="center"><div class="auth view">
    <img class="auth-logo" src="/assets/icons/icon-192.png" alt="">${TAG ? `<div class="auth-tag">${esc(APP)} · ${esc(TAG)}</div>` : ""}
    <h1>This ${esc(APP)} is shared by link only</h1>
    <p class="lead">Open the share link you were sent to watch this dashboard. If it stopped working, the owner turned sharing off or made a new link: ask them for the current one.</p></div></div>`;
}
function viewLogin() { document.body.classList.remove("dash-v31"); syncV3BP(); document.body.classList.add("login-v");
  const L = S.loginKeep || {};
  root.innerHTML = `<div class="lg-wrap"><div class="lg"><div class="lg-brand"><img src="/assets/icons/icon-192.png" alt=""><b>${esc(APP)}</b><small>${esc(TAG || "Powered by Bitminor")}</small></div>
    <form class="lg-card" id="f" autocomplete="on">
    <div class="lg-f"><label class="f" for="un">Username <span class="opt">· leave blank for the owner password</span></label><div class="lg-in">${ic("user")}<input class="input" id="un" name="username" type="text" autocomplete="username" autocapitalize="off" autocorrect="off" spellcheck="false" maxlength="32" placeholder="Username" value="${esc(L.user || "")}"></div></div>
    <div class="lg-f"><label class="f" for="pw">Password</label><div class="lg-in has-eye">${ic("lock")}<input class="input" id="pw" type="password" autocomplete="current-password"><button type="button" class="eye" id="pwEye" aria-label="Show password">${ic("eye")}</button></div></div>
    <div id="lgMsg"></div>
    <button class="btn accent lg block" id="b">Sign in</button>
    </form><div class="lg-foot">Sign in from your home network or Tailscale.</div></div></div>`;
  S.loginKeep = null;
  $("#un").focus();
  $("#pwEye").onclick = () => { const i = $("#pw"), show = i.type === "password"; i.type = show ? "text" : "password"; $("#pwEye").setAttribute("aria-label", show ? "Hide password" : "Show password"); };
  const msg = (kind, icon, text) => { $("#lgMsg").innerHTML = `<div class="lg-msg ${kind}" role="alert">${ic(icon)}<span>${esc(text)}</span></div>`; };
  if (L.msg) { msg(L.msg.kind, L.msg.icon, L.msg.text); if (L.msg.bad) { $("#un").classList.add("bad"); if (L.msg.pwBad) $("#pw").classList.add("bad"); } }
  const unlock = (secs) => {
    const b = $("#b"); b.disabled = true;
    clearInterval(S.lockT);
    const end = Date.now() + secs * 1000;
    S.lockT = setInterval(() => { if (Date.now() >= end) { clearInterval(S.lockT); b.disabled = false; $("#lgMsg").innerHTML = ""; } }, 1000);
  };
  if (L.lock) unlock(L.lock);
  ["#un", "#pw"].forEach(s => $(s).addEventListener("input", () => { $("#un").classList.remove("bad"); $("#pw").classList.remove("bad"); }));
  $("#f").onsubmit = async (ev) => { ev.preventDefault(); const b = $("#b"); if (b.disabled) return;
    b.disabled = true; b.classList.add("loading"); $("#f").classList.add("is-loading"); $("#lgMsg").innerHTML = "";
    $("#un").readOnly = true; $("#pw").readOnly = true;
    const user = $("#un").value.trim();
    const body = { username: user, password: $("#pw").value };
    let r, j = {};
    try { r = await fetch("/api/login", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json", "X-CSRF-Token": S.csrf || "" }, body: JSON.stringify(body) }); try { j = await r.json(); } catch (e) {} }
    catch (e) { r = { ok: false, status: 0 }; j = { error: "Can't reach " + APP + "." }; }
    if (r.ok) { document.body.classList.remove("login-v"); boot(); return; }
    b.disabled = false; b.classList.remove("loading"); $("#f").classList.remove("is-loading"); $("#un").readOnly = false; $("#pw").readOnly = false;
    const text = j.error || "HTTP " + r.status;
    if (r.status === 429) { const secs = +(j.retry_after || r.headers.get("Retry-After") || 60); msg("warn", "timer", text); unlock(secs); return; }
    if (/turned off/i.test(text)) { msg("warn", "lock", text); $("#un").classList.add("bad"); return; }
    // The owner path (blank username) answers "Incorrect password."; the design shows one message for both.
    msg("bad", "circle-alert", /^Incorrect password\.?$/.test(text) ? "Incorrect username or password." : text);
    if (r.status === 401) { $("#un").classList.add("bad"); $("#pw").classList.add("bad"); }
    $("#pw").select();
  };
}
function minerForm(id) {
  return `<label class="f" for="${id}-ip" style="margin-top:0">Miner IP address</label>
    <input class="input mono" style="font-size:16px" id="${id}-ip" inputmode="decimal" placeholder="192.168.1.50" autocomplete="off" autocapitalize="off" spellcheck="false">
    <label class="f" for="${id}-name">Name <span class="t3">· optional</span></label>
    <input class="input" id="${id}-name" placeholder="Office Nano 3" autocomplete="off">
    <div class="err" id="${id}-e"></div>
    <button type="submit" class="btn accent lg block" id="${id}-go">Connect miner</button>
    <div class="divider">or</div>
    <button type="button" class="btn ghost lg block" id="${id}-scan">${ic("radar")}Scan my network</button>
    <div class="found" id="${id}-found"></div>`;
}
function wireMinerForm(id, done) {
  const go = async (host, name) => { const b = $("#" + id + "-go"); b.disabled = true; b.textContent = "Connecting…"; $("#" + id + "-e").textContent = "";
    try { const r = await api("/api/miners", { method: "POST", body: { host, name } }); toast("Connected to " + (name || r.desc)); await done(r); }
    catch (e) { $("#" + id + "-e").textContent = e.message; } finally { b.disabled = false; b.textContent = "Connect miner"; } };
  $("#" + id + "-form").onsubmit = (ev) => { ev.preventDefault(); const ip = $("#" + id + "-ip").value.trim();
    if (!ip) { $("#" + id + "-e").textContent = "Enter the miner's IP address. You can find it in your router or the Avalon app."; return; }
    go(ip, $("#" + id + "-name").value.trim()); };
  $("#" + id + "-scan").onclick = async () => { const b = $("#" + id + "-scan"), out = $("#" + id + "-found"); b.disabled = true; b.innerHTML = '<span class="spin"></span>Scanning your network…'; out.innerHTML = "";
    try { const r = await api("/api/discover", { method: "POST", body: {} });
      out.innerHTML = (r.found || []).length ? r.found.map(f => `<button type="button" data-h="${esc(f.host)}"><span><b>${esc(f.desc)}</b><br><span class="mono t3">${esc(f.host)}</span></span><span class="pill accent">Add</span></button>`).join("")
        : '<p class="fine" style="margin-top:4px">No miners answered on port 4028. Make sure the miner is on the same network, then enter its IP above.</p>';
      $$("button", out).forEach(x => x.onclick = () => { $("#" + id + "-ip").value = x.dataset.h; go(x.dataset.h, ""); });
    } catch (e) { out.innerHTML = `<div class="err">${esc(e.message)}</div>`; } finally { b.disabled = false; b.innerHTML = ic("radar") + "Scan my network"; } };
}
function viewSetup() { document.body.classList.remove("dash-v31");
  if (S.state.pi && !S.setupHere) return viewSetupChoice();
  if (S.state.password_first) return viewSetupPassword();
  root.innerHTML = `<div class="center"><div class="auth wide view">
    <img class="auth-logo" src="/assets/icons/icon-192.png" alt="">${TAG ? `<div class="auth-tag">${esc(APP)} · ${esc(TAG)}</div>` : ""}
    <h1>Connect your miner</h1><p class="lead">${esc(APP)} reads your Avalon directly over your local network. Nothing leaves your home.</p>
    <form class="panel" id="s-form" autocomplete="off">${minerForm("s")}</form>
    ${tailscaleSetupHTML()}
    <p class="fine">The miner's API listens on port 4028. For another port, enter it like <span class="mono">192.168.1.50:4029</span>.</p>
    <p class="fine">If another dashboard is already reading this miner, turn on Gentle mode in Settings after you connect.</p>
    ${S.state.pi ? `<p class="fine"><a href="#" id="s-back">← Back</a></p>` : ""}</div></div>`;
  wireMinerForm("s", async () => boot());
  if ($("#s-back")) $("#s-back").onclick = (e) => { e.preventDefault(); S.setupHere = false; viewSetup(); };
}

// First step of setup from another device (phone, Mac app showing the Pi):
// changes from other devices need an admin password, so set it before the miner.
function viewSetupPassword() { document.body.classList.remove("dash-v31");
  const ok = S.state.password_first_ok;
  root.innerHTML = `<div class="center"><div class="auth view">
    <img class="auth-logo" src="/assets/icons/icon-192.png" alt="">${TAG ? `<div class="auth-tag">${esc(APP)} · ${esc(TAG)}</div>` : ""}
    <h1>Set an admin password</h1><p class="lead">${ok ? `You'll use it to sign in to ${esc(APP)} and to change settings or your miner from this device. Next, you'll connect your miner.` : `Open ${esc(APP)} from your home network or Tailscale to set it up.`}</p>
    ${ok ? `<form class="panel" id="sp-form" autocomplete="on">
      <input type="text" name="username" autocomplete="username" value="${esc(APP)}" class="sr" tabindex="-1" aria-hidden="true">
      <label class="f" for="sp-n" style="margin-top:0">Password</label><input class="input" id="sp-n" type="password" autocomplete="new-password" minlength="6" required autofocus>
      <label class="f" for="sp-c">Confirm password</label><input class="input" id="sp-c" type="password" autocomplete="new-password" minlength="6" required>
      <div class="err" id="sp-e"></div>
      <button type="submit" class="btn accent lg block" id="sp-go">Save and continue</button>
    </form><p class="fine">At least 6 characters.</p>` : ""}</div></div>`;
  if (!ok) return;
  $("#sp-form").onsubmit = async (ev) => { ev.preventDefault(); const n = $("#sp-n").value, e = $("#sp-e"), b = $("#sp-go"); e.textContent = "";
    if (n.length < 6) { e.textContent = "Use at least 6 characters."; return; }
    if (n !== $("#sp-c").value) { e.textContent = "The passwords don't match."; return; }
    b.disabled = true;
    try { await api("/api/password", { method: "POST", body: { current: "", new: n } }); toast("Password saved"); boot(); }
    catch (er) { e.textContent = er.message; b.disabled = false; } };
}

/* ---------------- "Connect to my Pi" (macOS app only) ----------------
   The Mac app can show the HashWatch on a Raspberry Pi instead of reading the miner itself. */
const authHead = () => `<img class="auth-logo" src="/assets/icons/icon-192.png" alt="">${TAG ? `<div class="auth-tag">${esc(APP)} · ${esc(TAG)}</div>` : ""}`;
const hostOf = (u) => String(u || "").replace(/^https?:\/\//, "");
const thisPC = (cap) => { const w = (S.state.pi && S.state.pi.os === "windows") ? "this PC" : "this Mac"; return cap ? w[0].toUpperCase() + w.slice(1) : w; };
function setView(v) { const q = new URLSearchParams(location.search); v ? q.set("view", v) : q.delete("view"); const t = q.toString(); history.replaceState(null, "", location.pathname + (t ? "?" + t : "")); }
const leavePiView = () => setView("");
function viewSetupChoice() { document.body.classList.remove("dash-v31");
  root.innerHTML = `<div class="center"><div class="auth wide view">${authHead()}
    <h1>Where should ${esc(APP)} run?</h1><p class="lead">Read your miner from ${thisPC()}, or show the ${esc(APP)} that already runs on your Raspberry Pi.</p>
    <div class="found choice">
      <button type="button" id="c-here"><span class="ch-ic">${ic("laptop")}</span><span class="grow"><b>Run here on ${thisPC()}</b><span>${thisPC(1)} reads your miner. Pick this if you don't have a Pi.</span></span>${ic("chevron-right", "sm")}</button>
      <button type="button" id="c-pi"><span class="ch-ic">${ic("server")}</span><span class="grow"><b>Connect to my Pi</b><span>Show your Pi's dashboard here. Only the Pi reads your miner.</span></span>${ic("chevron-right", "sm")}</button>
    </div></div></div>`;
  $("#c-here").onclick = () => { S.setupHere = true; viewSetup(); };
  $("#c-pi").onclick = () => viewPi(true);
}
function viewPi(fromSetup) { document.body.classList.remove("dash-v31");
  const pi = S.state.pi || {};
  root.innerHTML = `<div class="center"><div class="auth wide view">${authHead()}
    <h1>${pi.mode ? "Change Pi address" : "Connect to my Pi"}</h1><p class="lead">Show the ${esc(APP)} that runs on your Raspberry Pi. Your Pi's own password applies.</p>
    <div class="panel panel-pad pi-find" id="p-find"><div class="pi-look"><span class="spin"></span>Looking for your Pi…</div></div>
    <div class="divider">or enter its address</div>
    <form class="panel" id="p-form" autocomplete="off">
      <label class="f" for="p-url" style="margin-top:0">Pi address</label>
      <input class="input mono" style="font-size:16px" id="p-url" placeholder="http://hashwatch.local:48412" value="${esc(pi.url || "")}" autocomplete="off" autocapitalize="off" spellcheck="false">
      <div class="pi-ok" id="p-ok" hidden></div>
      <div class="err" id="p-e"></div>
      <div class="pi-acts"><button type="button" class="btn ghost lg" id="p-test">Test</button><button type="submit" class="btn accent lg" id="p-go" disabled>Connect</button></div>
    </form>
    <p class="fine">At home, use <span class="mono">http://hashwatch.local:48412</span> or the Pi's IP. Away from home, turn on Tailscale and use the Pi's Tailscale address.</p>
    ${pi.mode ? `<div class="divider">or</div><button type="button" class="btn ghost lg block" id="p-local">${ic("laptop")}Switch to running on ${thisPC()}</button>
      <p class="fine">${thisPC(1)} reads your miner itself again. <a href="${esc(pi.url)}">Back to your Pi</a></p>`
      : `<p class="fine"><a href="#" id="p-back">← Back</a></p>`}</div></div>`;
  const inp = $("#p-url"), go = $("#p-go"), ok = $("#p-ok"), er = $("#p-e");
  let tested = "";
  const reset = () => { if (inp.value.trim() !== tested) { go.disabled = true; ok.hidden = true; } };
  inp.oninput = reset;
  $("#p-test").onclick = async () => { const b = $("#p-test"), u = inp.value.trim(); b.disabled = true; b.innerHTML = '<span class="spin"></span>Testing…'; er.textContent = ""; ok.hidden = true; go.disabled = true;
    try { const r = await api("/api/pi/test", { method: "POST", body: { url: u } }); tested = u; inp.value = u;
      ok.innerHTML = ic("circle-check", "sm") + `<span>Found ${esc(r.app)} ${esc(r.version)} at <span class="mono">${esc(hostOf(r.url))}</span></span>`; ok.hidden = false; go.disabled = false; }
    catch (e) { er.textContent = e.message; } finally { b.disabled = false; b.textContent = "Test"; } };
  $("#p-form").onsubmit = async (ev) => { ev.preventDefault(); if (go.disabled) return; go.disabled = true; go.textContent = "Connecting…"; er.textContent = "";
    try { const r = await api("/api/pi/connect", { method: "POST", body: { url: inp.value.trim() } }); location.href = r.url; } // the app window also opens it
    catch (e) { er.textContent = e.message; go.disabled = false; go.textContent = "Connect"; } };
  findPi();
  if ($("#p-back")) $("#p-back").onclick = (e) => { e.preventDefault(); leavePiView(); fromSetup ? viewSetup() : boot(); };
  if ($("#p-local")) $("#p-local").onclick = async () => { const b = $("#p-local"); b.disabled = true;
    try { await api("/api/pi/local", { method: "POST", body: {} }); leavePiView(); S.setupHere = true; boot(); } catch (e) { er.textContent = e.message; b.disabled = false; } };
}
// Find the Pi without typing: its home-network name, then its Tailscale address.
async function findPi() {
  const box = $("#p-find"), viaTxt = { lan: "on your home network", tailscale: "over Tailscale" };
  let found = [];
  try { found = (await api("/api/pi/find", { method: "POST", body: {} })).found || []; } catch (e) {}
  if (!box || !document.body.contains(box)) return;
  if (!found.length) { box.innerHTML = `<div class="pi-look">${ic("search", "sm")}<span>Couldn't find your Pi automatically. Enter its address below.</span></div>`; return; }
  const f = found[0], alt = found[1];
  box.innerHTML = `<div class="pi-ok">${ic("circle-check", "sm")}<span>Found your Pi at <span class="mono">${esc(hostOf(f.url))}</span> ${viaTxt[f.via] || ""}</span></div>
    ${alt ? `<p class="fine" style="margin-top:8px">Also reachable ${viaTxt[alt.via] || ""} at <span class="mono">${esc(hostOf(alt.url))}</span>. ${esc(APP)} switches between them on its own.</p>` : ""}
    <button type="button" class="btn accent lg block" id="p-found" style="margin-top:12px">Connect</button>
    <div class="err" id="p-fe"></div>`;
  $("#p-found").onclick = async () => { const b = $("#p-found"); b.disabled = true; b.textContent = "Connecting…"; $("#p-fe").textContent = "";
    try { const r = await api("/api/pi/connect", { method: "POST", body: { url: f.url } }); location.href = r.url; }
    catch (e) { $("#p-fe").textContent = e.message; b.disabled = false; b.textContent = "Connect"; } };
}
// Pi mode and the Pi didn't answer: try its other address (home network vs Tailscale) before showing an error.
async function viewPiReconnect() {
  root.innerHTML = `<div class="center"><div class="auth wide view">${authHead()}
    <h1>Connecting to your Pi…</h1><p class="lead"><span class="spin"></span> Trying your Pi on your home network and over Tailscale.</p></div></div>`;
  try {
    const r = await api("/api/pi/resolve", { method: "POST", body: {} });
    if (piAutoOpenedRecently(r.url)) return viewPiOffline();
    location.href = r.url;
  } catch (e) { viewPiOffline(); }
}
function piAutoOpenedRecently(url) { // never bounce forever between this page and a Pi the window can't open
  let last = {}; try { last = JSON.parse(sessionStorage.getItem("hw_pi_auto") || "{}"); } catch (e) {}
  const now = Date.now();
  try { sessionStorage.setItem("hw_pi_auto", JSON.stringify({ url, t: now })); } catch (e) {}
  return last.url === url && now - (last.t || 0) < 20000;
}
function viewPiOffline() { document.body.classList.remove("dash-v31");
  const pi = S.state.pi || {};
  root.innerHTML = `<div class="center"><div class="auth wide view">${authHead()}
    <h1>Can't reach your Pi</h1><p class="lead">${esc(APP)} couldn't open <span class="mono">${esc(hostOf(pi.url))}</span>. Check that the Pi is plugged in and on your network. Away from home, make sure Tailscale is on.</p>
    <div class="panel panel-pad">
      <div class="pi-acts"><button type="button" class="btn accent lg" id="o-retry">${ic("refresh-cw")}Retry</button><button type="button" class="btn ghost lg" id="o-change">Change address</button></div>
      <div class="err" id="o-e" role="alert"></div>
    </div>
    <p class="fine">Your miner isn't affected. While ${thisPC()} shows your Pi, it doesn't read the miner itself.</p></div></div>`;
  $("#o-retry").onclick = async () => { const b = $("#o-retry"); b.disabled = true; b.innerHTML = '<span class="spin"></span>Retrying…'; $("#o-e").textContent = "";
    try { const r = await api("/api/pi/resolve", { method: "POST", body: {} }); location.href = r.url; }
    catch (e) { $("#o-e").textContent = e.message; b.disabled = false; b.innerHTML = ic("refresh-cw") + "Retry"; } };
  $("#o-change").onclick = () => { setView("pi"); boot(); };
}

/* ---------------- shell: ONE scrolling page (v0.7.0) ----------------
   Everything about the miner lives on the dashboard. Settings, Share, and alert history open as a sheet. */
const PAGES = [["dashboard", "Dashboard"], ["settings", "Settings"], ["alerts", "Alerts"]];
// Old multi-page links (#/pools, #/controls, …) now scroll to that card on the single page.
const ANCHOR = { overview: "top", performance: "secShares", hardware: "secTemps", pools: "secPools", controls: "secControls", raw: "secRaw", mining: "secMining" };
function v3BP() {
  const w = window.innerWidth || 1512;
  return w <= 767 ? "iphone" : w >= 1600 ? "windows" : "mac";
}
function syncV3BP() {
  const d = v3BP();
  document.body.dataset.d = d;
  const app = $("#app");
  if (!app) return false;
  const prev = app.dataset.d;
  if (prev !== d) {
    app.dataset.d = d;
    return true;
  }
  return false;
}
window.addEventListener("resize", () => {
  if (!$("#app")) return;
  const changed = syncV3BP();
  if (changed && DASH && DASH.update) DASH.update(false);
  else if (DASH && DASH.drawCharts) DASH.drawCharts();
});

function shell() {
  document.body.classList.add("dash-v31");
  const d = v3BP();
  document.body.dataset.d = d;
  root.innerHTML = `<div class="app" id="app" data-d="${d}">${DASH.build()}</div>`;
  S.liveFan = null; S.data = null; S.hist = []; S.hits = []; S.mining = null; S.round = null; S.can = false; S.ctl.init = false; S.remote = S.state.remote || {}; S.net = null; S.netRev = 0; S.liveTok = (S.liveTok || 0) + 1; S.liveHold = false; S.liveAgain = null; if (typeof MINING !== "undefined") MINING.stop();
  S.charts.forEach(c => c.destroy()); S.charts = [];
  DASH.wire();
  mountAccount();
  window.onhashchange = () => route();
  route(true);
  refresh(true);
  loadAlerts(); // v3.1 dropped this call, so the alert history (and the per-user audit trail) never loaded
  loadFeatures();
  clearInterval(S.timer); S.timer = setInterval(tick, 1000);
}
const onScroll = () => {};
function route(first) {
  const r = (location.hash.replace(/^#\/?/, "").split(/[?#]/)[0] || "");
  if (r === "settings" || r === "alerts") { S.route = r; openSheet(r); }
  else if (r === "share" && !isUser()) { S.route = r; openShareSheet(); }
  else if (r === "raw" || r === "controls" || r === "badges") { S.route = r; openDashSheet(r); }
  else {
    S.route = "dashboard"; closeSheet();
  }
  const titles = { share: "Share", settings: "Settings", alerts: "Alerts", raw: "All miner fields", controls: "Controls", badges: "Badges" };
  document.title = S.route === "dashboard" ? `${S.miner ? S.miner.name + " · " : ""}${APP}` : `${titles[S.route] || S.route} · ${APP}`;
  renderCelebrate(); badge();
}
/* Settings / alerts / dashboard sheets: centred panel on desktop, bottom sheet on iPhone. */
function ensureSheet() {
  let sc = $("#shScrim"), sh = $("#sheet");
  if (sh) return { sc, sh };
  sc = document.createElement("div"); sc.className = "scrim"; sc.id = "shScrim";
  sh = document.createElement("div"); sh.className = "msheet"; sh.id = "sheet"; sh.setAttribute("role", "dialog"); sh.setAttribute("aria-modal", "true");
  document.body.append(sc, sh); sc.onclick = () => { location.hash = "#/"; };
  requestAnimationFrame(() => { sc.classList.add("on"); sh.classList.add("on"); });
  document.addEventListener("keydown", sheetKey); document.body.classList.add("sheet-open");
  return { sc, sh };
}
function openSheet(kind) {
  clearTimeout(S.remT);
  const { sh } = ensureSheet();
  sh.classList.remove("share-sheet", "compact-sheet", "sheet-vo");
  const title = kind === "settings" ? "Settings" : "Alerts";
  sh.setAttribute("aria-label", title);
  sh.innerHTML = `<div class="msheet-h"><div class="seg sm" id="shTabs"><button data-k="settings" class="${kind === "settings" ? "on" : ""}">Settings</button><button data-k="alerts" class="${kind === "alerts" ? "on" : ""}">Alerts <em class="badge" data-badge></em></button></div>
    <span class="grow"></span><button class="icon-btn" id="shX" aria-label="Close">${ic("x", "sm")}</button></div>
    <div class="msheet-b" id="sheetBody"><div class="view">${VIEWS[kind].build()}</div></div>`;
  seg($("#shTabs"));
  $("#shTabs").onclick = (e) => { const b = e.target.closest("button"); if (b && b.dataset.k !== kind) location.hash = "#/" + b.dataset.k; };
  $("#shX").onclick = () => { location.hash = "#/"; };
  if (VIEWS[kind].wire) VIEWS[kind].wire();
  if (VIEWS[kind].update) VIEWS[kind].update();
  badge();
}
function openDashSheet(kind) {
  clearTimeout(S.remT);
  const { sh } = ensureSheet();
  sh.classList.remove("share-sheet", "sheet-vo");
  sh.classList.add("compact-sheet");
  const titles = { raw: "All miner fields", controls: "Controls", badges: "Badges" };
  sh.setAttribute("aria-label", titles[kind] || kind);
  let bodyHTML = "";
  if (kind === "raw") {
    bodyHTML = VIEWS.raw.build();
  } else if (kind === "controls") {
    bodyHTML = buildControlsSheet();
  } else if (kind === "badges") {
    bodyHTML = buildBadgesSheet();
  }
  sh.innerHTML = `<div class="msheet-h"><h2 style="margin:0;font-size:15px;font-weight:600">${esc(titles[kind] || kind)}</h2>
    <span class="grow"></span><button class="icon-btn" id="shX" aria-label="Close">${ic("x", "sm")}</button></div>
    <div class="msheet-b" id="sheetBody"><div class="view">${bodyHTML}</div></div>`;
  $("#shX").onclick = () => { location.hash = "#/"; };
  if (kind === "raw") { VIEWS.raw.wire(); VIEWS.raw.update(); }
  else if (kind === "controls") { wireControlsSheet(); updateControlsSheet(); }
  else if (kind === "badges") { updateBadgesSheet(); }
}
function sheetKey(e) { if (e.key === "Escape" && !$(".dialog")) location.hash = "#/"; }
function closeSheet() {
  const sc = $("#shScrim"), sh = $("#sheet"); if (!sh) return;
  clearTimeout(S.remT); document.removeEventListener("keydown", sheetKey); document.body.classList.remove("sheet-open");
  sc.classList.remove("on"); sh.classList.remove("on"); sc.id = ""; sh.id = ""; setTimeout(() => { sc.remove(); sh.remove(); }, 260);
}
let nextIn = 0;
function tick() {
  liveUI();
  $$("[data-rel]").forEach(el => el.textContent = rel(+el.dataset.rel));
  if (typeof MINING !== "undefined") MINING.tickFresh();
  if (S.liveHold) return;
  if (--nextIn <= 0) refresh(false);
}
function minerStaleLimit() { return Math.max(60, S.pollS || (S.state && S.state.poll_seconds) || 5); }
function liveUI() {
  const d = S.data, age = d && d.fetched_at_unix ? Date.now() / 1000 - d.fetched_at_unix : null;
  let k = "good", t, stale = false;
  if (S.err && !d) { k = "bad"; t = "Can't refresh"; }
  else if (!d) { k = "warn"; t = "Connecting…"; }
  else if (!d.ok) { k = "bad"; t = "Miner offline"; }
  else {
    stale = isNum(age) && age > minerStaleLimit();
    if (stale) k = "warn";
    t = (stale ? "Stale · updated " : "Online · updated ") + (age < 60 ? Math.max(0, Math.floor(age)) + "s ago" : rel(d.fetched_at_unix));
  }
  const el = $("#hdrLive");
  if (el) el.innerHTML = `<span class="dot${k === "good" ? "" : " " + k}"></span><span>${esc(t)}</span>`;
  const app = $("#app");
  if (app) app.classList.toggle("is-stale", stale);
  const rd = $("#remDot"); if (rd) rd.classList.toggle("on", !!(S.remote && S.remote.active));
}
function rememberNet(net) {
  if (!net) return;
  S.net = net;
  const now = Date.now() / 1000;
  if (isNum(net.network_age)) S.netFetchedAt = now - +net.network_age;
  if (isNum(net.price_age)) S.priceFetchedAt = now - +net.price_age;
  if (isNum(net.rev)) S.netRev = +net.rev;
}
async function refresh(full) {
  if (S.liveHold) { S.liveAgain = full ? "full" : (S.liveAgain || "hold"); return; }
  const tok = (S.liveTok = (S.liveTok || 0) + 1);
  S.liveHold = true;
  const hold = !full && !!S.data;
  const since = full || !S.hist.length ? 0 : S.hist[S.hist.length - 1].t;
  let rehold = false;
  try {
    const r = await api(`/api/live?miner=${encodeURIComponent(S.miner.id)}&since=${since}&a=${S.alertSeen || 0}&hold=${hold ? 1 : 0}&net=${S.netRev || 0}`);
    if (tok !== S.liveTok) return;
    S.err = null; S.can = !!r.can_control; if (r.remote) { S.remote = r.remote; S.state.local_viewer = r.local_viewer; }
    if (r.fan) S.liveFan = r.fan;
    if (r.fleet) { S.fleet = r.fleet; if (DASH && DASH.updateTop) DASH.updateTop(); }
    if (r.mining) {
      const hits = r.mining.hits || [];
      if (full || !S.hits) S.hits = hits.slice();
      else {
        for (let i = 0; i < hits.length; i++) {
          const h = hits[i]; let seen = false;
          for (let j = 0; j < S.hits.length; j++) { const x = S.hits[j]; if (x.t === h.t && x.diff === h.diff && x.n === h.n) { seen = true; break; } }
          if (!seen) S.hits.push(h);
        }
      }
      S.mining = r.mining;
    }
    S.round = r.round || null;
    newAlerts(r.alerts || [], r.alerts_latest);
    S.hist = full ? (r.history || []) : S.hist.concat(r.history || []);
    const cut = Date.now() / 1000 - 86400; while (S.hist.length && S.hist[0].t < cut) S.hist.shift();
    if (r.poll_seconds) S.pollS = r.poll_seconds;
    if (r.lottery) S.lot = r.lottery;
    rememberNet(r.net || (r.lottery && r.lottery.net));
    if (isNum(r.net_rev)) S.netRev = +r.net_rev;
    if (r.data) { const first = !S.data; S.data = r.data; update(first); } else if (full) setTimeout(() => { if (tok === S.liveTok) refresh(true); }, 1500);
    if (r.lottery) { LOTTO.update(); if (typeof MINING !== "undefined") MINING.update(); }
    else if (r.data) loadLotto();
    window.dispatchEvent(new CustomEvent("hw:live", { detail: { live: r, state: S.state, minerId: S.miner && S.miner.id } }));
    const p = S.pollS || 5, nx = r.next_poll_unix, serverNow = r.server_time || Date.now() / 1000;
    if (hold) { nextIn = 1; rehold = true; }
    else nextIn = nx ? Math.min(p + 2, Math.max(1, Math.ceil(nx + 1.5 - serverNow))) : p;
  } catch (e) {
    if (tok !== S.liveTok) return;
    S.err = e.message; nextIn = Math.max(15, S.pollS || 15); liveUI();
    if (typeof MINING !== "undefined") MINING.update();
  } finally {
    if (tok === S.liveTok) S.liveHold = false;
  }
  if (tok !== S.liveTok) return;
  liveUI();
  const again = S.liveAgain; S.liveAgain = null;
  if (again) { setTimeout(() => { if (tok === S.liveTok || again === "full") refresh(again === "full"); }, 0); return; }
  if (rehold && !document.hidden && S.miner && $("#view")) setTimeout(() => { if (!S.liveHold) refresh(false); }, 0);
}
function update(first) { DASH.update(first); drawCharts(); }

/* ---------------- charts ---------------- */
function tipPlugin(tip, fmtRow) {
  return { hooks: { setCursor: (u) => {
    const i = u.cursor.idx; if (i == null || u.data[0][i] == null || u.cursor.left < 0) { tip.classList.remove("on"); return; }
    tip.innerHTML = `<div class="tt">${new Date(u.data[0][i] * 1000).toLocaleString(undefined, { hour: "numeric", minute: "2-digit", second: "2-digit" })}</div>` +
      u.series.slice(1).map((s, k) => s.show && s.label && u.data[k + 1][i] != null ? `<div class="tr"><span><i style="background:${s._c}"></i>${s.label}</span><b class="num">${fmtRow(u.data[k + 1][i])}</b></div>` : "").join("");
    const L = u.over.offsetLeft + u.cursor.left, W = tip.offsetWidth, PW = tip.parentElement.clientWidth;
    tip.style.left = Math.max(8, Math.min(PW - W - 8, L + 16 > PW - W - 8 ? L - W - 16 : L + 16)) + "px";
    tip.style.top = Math.max(0, u.over.offsetTop + u.cursor.top - 30) + "px"; tip.classList.add("on"); } } };
}
function xAxis() {
  return { stroke: "#5f656e", grid: { show: false }, ticks: { show: false }, font: "500 11px Geist, sans-serif", size: 30, space: 80, gap: 8,
    values: (u, ts) => { const span = (u.scales.x.max || 0) - (u.scales.x.min || 0); let last = "";
      return ts.map(t => { const s = new Date(t * 1000).toLocaleTimeString(undefined, span < 900 ? { hour: "numeric", minute: "2-digit", second: "2-digit" } : { hour: "numeric", minute: "2-digit" });
        if (s === last) return ""; last = s; return s; }); } };
}
function yAxis(f) { return { side: 1, stroke: "#5f656e", grid: { stroke: "rgba(255,255,255,.045)", width: 1, dash: [2, 4] }, ticks: { show: false }, font: "500 11px Geist, sans-serif", size: 52, gap: 10, space: 44, values: f }; }
function chart(el, series, yf, rowF, yRange) {
  if (!window.uPlot || !el) return null;
  const tip = document.createElement("div"); tip.className = "tip"; el.appendChild(tip);
  const spline = uPlot.paths.spline ? uPlot.paths.spline() : undefined;
  const u = new uPlot({
    width: el.clientWidth || 600, height: el.clientHeight || 280, padding: [12, 0, 0, 28], pxAlign: 0,
    cursor: { lock: true, focus: { prox: 28 }, points: { size: 9, width: 2.5, fill: "#0b0c0e", stroke: (u, i) => u.series[i]._c }, drag: { x: false, y: false }, y: false },
    legend: { show: false }, scales: { x: { time: true }, y: { range: yRange } }, axes: [xAxis(), yAxis(yf)],
    series: [{}].concat(series.map(s => ({ label: s.label, stroke: s.c, width: s.w || 2, dash: s.dash, _c: s.c, _k: s.k, show: s.show !== false,
      paths: s.linear ? undefined : spline, points: { show: false }, spanGaps: false,
      fill: s.fill ? (u) => { const g = u.ctx.createLinearGradient(0, u.bbox.top, 0, u.bbox.top + u.bbox.height); g.addColorStop(0, s.fill[0]); g.addColorStop(1, s.fill[1]); return g; } : undefined }))),
    plugins: [tipPlugin(tip, rowF)],
  }, [[], ...series.map(() => [])], el);
  u._keys = series.map(s => s.k);
  new ResizeObserver(() => { if (el.clientWidth) u.setSize({ width: el.clientWidth, height: el.clientHeight }); }).observe(el);
  el.addEventListener("mouseleave", () => tip.classList.remove("on"));
  S.charts.push(u); return u;
}
const HASH_SERIES = () => [
  { k: "hhero", label: "Live (chip-reported)", c: "#f5a524", w: 2.25, fill: ["rgba(245,165,36,.30)", "rgba(245,165,36,0)"], show: S.series.hhero !== false },
  { k: "h5m", label: "5m avg", c: "rgba(255,210,150,.55)", w: 1.25, dash: [3, 4], show: S.series.h5m !== false } ];
const hashRange = (u, lo, hi) => { if (lo == null) return [0, 5]; const p = Math.max(.2, (hi - lo) * .3); return [Math.max(0, lo - p), hi + p]; };
function drawCharts() { if (DASH && DASH.drawCharts) DASH.drawCharts(); }
function rangeSeg() { return `<div class="seg" id="range">${[[3600, "1H"], [21600, "6H"], [86400, "24H"]].map(([r, l]) => `<button data-r="${r}" class="${S.range === r ? "on" : ""}">${l}</button>`).join("")}</div>`; }
function wireRange() { const el = $("#range"); if (!el) return; el.onclick = (e) => { const b = e.target.closest("button"); if (!b) return; S.range = +b.dataset.r; segSet(el, "r", S.range); drawCharts(); if (VIEWS.overview && VIEWS.overview.update) VIEWS.overview.update(); }; }
function spark(vals, color, id) {
  const pts = vals.filter(isNum); if (pts.length < 2) return "";
  let lo = Math.min(...pts), hi = Math.max(...pts); const mid = (lo + hi) / 2, minSp = Math.abs(mid) * .08 || 1; if (hi - lo < minSp) { lo = mid - minSp / 2; hi = mid + minSp / 2; } const sp = hi - lo, n = vals.length; let d = "", f = true;
  vals.forEach((v, i) => { if (!isNum(v)) return; d += (f ? "M" : "L") + (i / (n - 1) * 100).toFixed(2) + " " + (26 - (v - lo) / sp * 22).toFixed(2); f = false; });
  return `<svg viewBox="0 0 100 28" preserveAspectRatio="none"><defs><linearGradient id="sg${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${color}" stop-opacity=".22"/><stop offset="1" stop-color="${color}" stop-opacity="0"/></linearGradient></defs><path d="${d} L100 28 L0 28 Z" fill="url(#sg${id})"/><path d="${d}" fill="none" stroke="${color}" stroke-width="1.5" vector-effect="non-scaling-stroke" stroke-linejoin="round" stroke-linecap="round"/></svg>`;
}
const recent = (k, secs = 3600) => { const c = Date.now() / 1000 - secs; return S.hist.filter(h => h.t >= c).map(h => typeof k === "function" ? k(h) : h[k]); };

/* ---------------- shared bits ---------------- */
const D = () => S.data || {};
const MODEL_NAMES = [
  [["avalonnano", "nano3"], "Avalon Nano 3S"],
  [["avalon nano3s", "nano3s"], "Avalon Nano 3S"],
  [["avalon nano 3s", "nano3s"], "Avalon Nano 3S"],
  [["", "nano3s"], "Avalon Nano 3S"],
];
function knownModelName(product, model) {
  const p = String(product || "").trim().toLowerCase(), m = String(model || "").trim().toLowerCase();
  for (const [[kp, km], name] of MODEL_NAMES) if (p === kp && m === km) return name;
  return "";
}
function modelName(product, model) {
  const known = knownModelName(product, model);
  if (known) return known;
  const p = String(product || "").trim(), m = String(model || "").trim();
  if (!p) return m;
  if (!m) return p;
  if (p.toLowerCase().indexOf(m.toLowerCase()) >= 0) return p;
  return p + " " + m;
}
function minerTitle() {
  const id = (D() && D().identity) || {};
  const n = (S.miner && S.miner.name) || "";
  const clean = modelName(id.product, id.model);
  const doubled = [id.product, id.model].filter(Boolean).join(" ");
  if (clean && (!n || n === doubled)) return clean;
  return n || clean || "Miner";
}
function heroVal() { const hr = D().hashrate || {}; return isNum(hr.ths_hero) ? +hr.ths_hero : isNum(hr.ghs_spd) ? hr.ghs_spd / 1000 : isNum(hr.ths_1m) ? +hr.ths_1m : isNum(hr.ths_5m) ? +hr.ths_5m : null; }
function activePool() { const ps = D().pools || []; return ps.find(p => p.stratum_active) || ps.find(p => (p.status || "").toLowerCase() === "alive"); }
const kv = (rows) => rows.map(([k, v, i]) => `<div class="row-kv"><span>${i ? ic(i, "sm t3") : ""}${esc(k)}</span><b>${v}</b></div>`).join("");
function notices() {
  return noticeItems().map(n => `<div class="notice ${n.cls}"><div class="ic">${ic(n.icon, "sm")}</div><div><b>${esc(n.title)}</b><span>${esc(n.sub || "")}</span></div></div>`).join("");
}
function noticeItems() {
  const d = D(), w = d.warnings || [], items = [];
  if (S.err && !d) items.push({ cls: "bad", icon: "wifi-off", title: "Can't refresh the dashboard", sub: S.err, kind: "refresh" });
  if (d && !d.ok) items.push({ cls: "bad", icon: "wifi-off", title: "Can't read the miner", sub: (d.query_errors || []).join("; ") || "No reply.", kind: "offline" });
  w.forEach(x => {
    const safety = /hottest chip|safety limit/i.test(x);
    const cls = safety ? "bad" : "warn";
    const icon = safety ? "circle-alert" : "triangle-alert";
    const sub = safety ? "One chip is at or above 95°C. Check airflow or lower the work speed."
      : x.includes("temperature") ? "The average chip temperature is above the miner's target. Check airflow or lower the work speed."
      : x.includes("error rate") ? "A chip error rate under 5% is normal on these miners; watch it if it keeps rising."
      : "";
    const dot = x.indexOf(". "); const head = dot >= 0 ? x.slice(0, dot + 1) : x;
    items.push({ cls, icon, title: head, sub, kind: safety ? "safety" : "warn" });
  });
  return items;
}
function renderAlert() {
  const el = $("#dashAlert"); if (!el) return;
  const items = noticeItems().filter(n => n.kind !== "offline");
  if (!items.length) { el.className = "dash-alert"; el.hidden = true; el.innerHTML = ""; return; }
  const worst = items.some(n => n.cls === "bad") ? "bad" : "warn";
  el.hidden = false;
  el.className = "dash-alert on " + worst;
  el.innerHTML = items.map(n => `<div class="notice ${n.cls}"><div class="ic">${ic(n.icon, "sm")}</div><div><b>${esc(n.title)}</b>${n.sub ? `<span>${esc(n.sub)}</span>` : ""}</div></div>`).join("");
}
function renderOffline() {
  const el = $("#dashOffline"); if (!el) return;
  const d = D();
  if (!d || d.ok) { el.hidden = true; el.innerHTML = ""; document.body.classList.remove("miner-off"); return; }
  document.body.classList.add("miner-off");
  const host = S.miner ? (S.miner.kind === "remote" ? "the shared miner" : isUser() && !S.miner.mine ? "the miner" : esc(S.miner.host + ":" + (S.miner.port || 4028))) : "the miner";
  const err = (d.query_errors || []).join("; ") || S.err || "No reply.";
  const last = d.fetched_at_unix ? `Last successful reading <span data-rel="${d.fetched_at_unix}">${rel(d.fetched_at_unix)}</span>.` : "HashWatch will keep trying automatically.";
  el.hidden = false;
  el.innerHTML = `<div class="off-ic">${ic("wifi-off")}</div><div class="off-body"><h2>Miner offline</h2><p>Can't reach ${host}. ${esc(err)}</p><p class="off-fresh">${last}</p></div>`;
}
function trend1h(now, pick, invert) {
  if (!isNum(now) || S.hist.length <= 20) return { html: "", dir: "wait" };
  const from = Date.now() / 1000 - 3600;
  const h1 = S.hist.find(h => h.t >= from && isNum(pick(h)));
  if (!h1) return { html: '<span class="kpi-tr wait">—</span>', dir: "wait" };
  const base = +pick(h1);
  if (!base) return { html: "", dir: "wait" };
  const p = (now - base) / Math.abs(base) * 100;
  const dir = p >= .5 ? "up" : p <= -.5 ? "down" : "flat";
  const tone = dir === "flat" ? "flat" : ((invert ? dir === "down" : dir === "up") ? "good" : "bad");
  const arrow = dir === "up" ? "↑" : dir === "down" ? "↓" : "→";
  return { html: `<span class="kpi-tr ${tone}" title="vs 1 hour ago">${arrow} ${Math.abs(p).toFixed(1)}%</span>`, dir, tone, p };
}
function histEff(h) { return isNum(h.w) && (h.hhero || h.h5m) ? h.w / (h.hhero || h.h5m) : null; }

function sharesBlock() {
  const sh = D().shares || {}, er = D().errors || {}, tot = (+sh.accepted || 0) + (+sh.rejected || 0) + (+sh.stale || 0);
  return { tot, html: `<div class="label">Accepted shares</div>
    <div class="acc-row"><span class="big num" id="accV">${fmt(sh.accepted)}</span><span class="t2 num acc-pct">${tot ? (sh.accepted / tot * 100).toFixed(2) + "%" : ""}</span></div>
    <div class="ratio">${tot ? `<i style="flex-grow:${sh.accepted};background:var(--good)"></i><i style="flex-grow:${Math.max(sh.stale, tot * .004)};background:var(--warn)"></i><i style="flex-grow:${Math.max(sh.rejected, tot * .004)};background:var(--bad)"></i>` : ""}</div>
    <div class="legend" style="margin-bottom:8px"><span><i style="background:var(--good)"></i>Accepted</span><span><i style="background:var(--warn)"></i>Stale <b class="num">${fmt(sh.stale_pct, 2)}%</b></span><span><i style="background:var(--bad)"></i>Rejected <b class="num">${fmt(sh.reject_pct, 2)}%</b></span></div>` };
}

/* ---------------- views ---------------- */
const VIEWS = {};
VIEWS.overview = {
  build: () => `
    <section class="hero">
      <div class="hero-top">
        <div><div class="hero-label">${ic("zap", "sm")}Hashrate <span class="t3">· Live (chip-reported)</span></div>
          <div class="hero-num num"><span id="heroV" class="sk">0.000</span><span class="unit">TH/s</span></div>
          <div class="hero-avgs t3" id="heroAvgs"></div>
          <div class="hero-meta" id="heroMeta"><span class="sk" style="width:280px;height:20px"></span></div></div>
        ${rangeSeg()}
      </div>
      <div class="hero-chart reveal" id="chHero"><div class="chart-empty"></div></div>
      <div class="hero-range">${rangeSeg().replace('id="range"', 'id="range2"')}</div>
    </section>
    <section class="panel strip" id="strip">${Array.from({ length: 5 }, () => '<div class="metric"><div class="sk" style="height:14px;width:60%"></div><div class="sk" style="height:28px;width:70%;margin-top:6px"></div><div class="sk" style="height:12px;width:50%;margin-top:6px"></div></div>').join("")}</section>
    <div class="cols">
      <section class="panel panel-pad span-7"><div class="sec-h"><h2>Status</h2><span class="t3" id="stUpd"></span></div><div id="notices"><div class="sk" style="height:48px"></div></div></section>
      <section class="panel panel-pad span-5"><div class="sec-h"><h2>Mining</h2><a class="t3" href="#/pools" style="display:inline-flex;align-items:center;gap:4px;font-size:13px">Pools${ic("chevron-right", "sm")}</a></div><div id="mining"><div class="sk" style="height:120px"></div></div></section>
    </div>`,
  wire: () => {
    wireRange();
    chart($("#chHero"), HASH_SERIES().filter(s => s.k !== "h5s").map(s => ({ ...s, show: true })), (u, v) => v.map(x => x.toFixed(1)), v => fmt(v, 3) + " TH/s", hashRange);
  },
  update: () => {
    const d = D(), hr = d.hashrate || {}, tp = d.temps || {}, pw = d.power || {}, fan = d.fan || {}, up = d.uptime || {}, er = d.errors || {};
    renderAlert();
    renderOffline();
    const hv5 = heroVal(), eff = isNum(pw.watts) && hv5 ? pw.watts / hv5 : null;
    const setKpi = (id, val, dec, unitShow) => {
      const el = unsk($(id)); if (!el) return;
      const unit = el.parentElement && el.parentElement.querySelector("small");
      if (d.ok && isNum(val)) { tween(el, val, dec); if (unit) unit.hidden = !unitShow; }
      else { el.textContent = "—"; el.dataset.v = ""; if (unit) unit.hidden = true; }
    };
    setKpi("#kpiHr", hv5, 3, true);
    setKpi("#kpiTmp", tp.max, 0, true);
    setKpi("#kpiW", pw.watts, 0, true);
    setKpi("#kpiEff", eff, 1, true);
    const tmpEl = $("#kpiTmp"); if (tmpEl && d.ok && isNum(tp.max)) tmpEl.style.color = tempTone(tp.max, "max");
    else if (tmpEl) tmpEl.style.color = "";
    const trHr = $("#kpiHrTr"), trT = $("#kpiTmpTr"), trW = $("#kpiWTr"), trE = $("#kpiEffTr");
    if (trHr) trHr.innerHTML = d.ok ? trend1h(hv5, h => h.hhero || h.h5m, false).html : "";
    if (trT) trT.innerHTML = d.ok ? trend1h(tp.max, h => h.tmax, true).html : "";
    if (trW) trW.innerHTML = d.ok ? trend1h(pw.watts, h => h.w, true).html : "";
    if (trE) trE.innerHTML = d.ok ? trend1h(eff, histEff, true).html : "";
    const sHr = $("#kpiHrS"); if (sHr) sHr.innerHTML = d.ok ? `5m <b class="num">${fmt(hr.ths_5m, 3)}</b> · boot <b class="num">${fmt(hr.ths_avg, 3)}</b>` : "Waiting for the miner";
    const sT = $("#kpiTmpS"); if (sT) sT.innerHTML = d.ok ? `avg <b class="num">${fmt(tp.avg)}</b>° · target <b class="num">${fmt(tp.target)}</b>°` : "";
    const sW = $("#kpiWS"); if (sW) sW.innerHTML = d.ok ? `<b class="num">${fmt(pw.voltage_v, 2)}</b> V · MPO <b class="num">${fmt(pw.mpo_w)}</b> W` : "";
    const sE = $("#kpiEffS"); if (sE) sE.innerHTML = d.ok ? `<b class="num">${hv5 && pw.watts ? fmt(hv5 * 1000 / pw.watts, 1) : "—"}</b> GH/W` : "";
    const ha = $("#heroAvgs");
    if (ha) {
      const down = S.range > 3600 ? `<span class="sep"></span><span class="t3">Beyond 1 hour, live is a 15s average</span>` : "";
      ha.innerHTML = d.ok ? `<span>Live <b class="num">${fmt(hv5, 3)}</b> TH/s</span><span class="sep"></span><span>5m avg <b class="num">${fmt(hr.ths_5m, 3)}</b> · since boot <b class="num">${fmt(hr.ths_avg, 3)}</b></span>${down}` : "";
    }
    const hashing = er.hash_status == 1 || (er.hash_status == null && d.ok), ap = activePool();
    const meta = $("#heroMeta");
    if (meta) meta.innerHTML = `<span class="pill ${d.ok ? (hashing ? "good" : "bad") : "bad"}"><span class="dot"></span>${d.ok ? (hashing ? "Hashing" : "Not hashing") : "Offline"}</span>` +
      (ap ? `<span class="sep"></span><span>${esc((ap.stratum_url || ap.url || "").replace(/^stratum\+tcp:\/\//, "").replace(/:\d+$/, ""))}</span>` : "") +
      (d.ok ? `<span class="sep desk-meta"></span><span class="desk-meta">5s <b class="num">${fmt(hr.ths_5s, 2)}</b></span><span class="sep desk-meta"></span><span class="desk-meta">15m <b class="num">${fmt(hr.ths_15m, 2)}</b></span>` : "");
    const qm = $("#quietMeta");
    if (qm) qm.innerHTML = d.ok ? `<span>Fan <b class="num">${fmt(fan.rpm)}</b> RPM · ${fmt(fan.percent)}%</span><span class="sep"></span><span>Uptime <b>${esc(up.human || "—")}</b>${up.seconds ? ` <span class="t3">since ${esc(absTime(Math.floor(Date.now() / 1000) - up.seconds))}</span>` : ""}</span>` : "";
    const st = $("#stUpd"); if (st) st.innerHTML = d.fetched_at_unix ? `Updated <span data-rel="${d.fetched_at_unix}">${rel(d.fetched_at_unix)}</span>` : "";
    const nt = $("#notices"); if (nt) nt.innerHTML = notices();
  },
};
VIEWS.performance = {
  build: () => `
    <section class="panel panel-pad">
      <div class="sec-h"><h2>Hashrate</h2>${rangeSeg()}</div>
      <div class="legend" id="hsLegend" style="margin-bottom:8px"></div>
      <div class="chart reveal" id="chPerf" style="height:var(--chart-h)"><div class="chart-empty"></div></div>
    </section>
    <section class="panel strip" id="hrStrip"></section>
    <div class="cols">
      <section class="panel panel-pad span-6"><div class="sec-h"><h2>Shares</h2></div><div id="shares"><div class="sk" style="height:220px"></div></div></section>
      <section class="panel panel-pad span-6"><div class="sec-h"><h2>Power <span class="t3">watts</span></h2></div>
        <div class="chart reveal" id="chPow" style="height:150px"><div class="chart-empty"></div></div><div class="list" id="powList" style="margin-top:12px"></div></section>
    </div>`,
  wire: () => {
    wireRange();
    chart($("#chPerf"), HASH_SERIES(), (u, v) => v.map(x => x.toFixed(1)), v => fmt(v, 3) + " TH/s", hashRange);
    chart($("#chPow"), [{ k: "w", label: "Power", c: "#d4d7dd", w: 1.75, fill: ["rgba(255,255,255,.10)", "rgba(255,255,255,0)"] }], (u, v) => v.map(x => x + "W"), v => fmt(v) + " W",
      (u, lo, hi) => lo == null ? [0, 200] : [Math.max(0, Math.floor(lo * .9 / 10) * 10), Math.ceil(hi * 1.08 / 10) * 10]);
    const lg = $("#hsLegend");
    lg.innerHTML = HASH_SERIES().map(s => `<button data-k="${s.k}" class="${S.series[s.k] ? "" : "off"}"><i style="background:${s.c};width:12px;height:${s.k === "hhero" ? 3 : 2}px;border-radius:2px;display:inline-block"></i>${s.label}</button>`).join("");
    lg.onclick = (e) => { const b = e.target.closest("button"); if (!b) return; const k = b.dataset.k; S.series[k] = !S.series[k]; b.classList.toggle("off", !S.series[k]);
      const u = S.charts[0]; const i = u._keys.indexOf(k) + 1; u.setSeries(i, { show: S.series[k] }); };
  },
  update: () => {
    const d = D(), hr = d.hashrate || {}, sh = d.shares || {}, er = d.errors || {}, pw = d.power || {}, c = d.control || {};
    const M = (l, v, u, s) => `<div class="metric"><div class="label">${l}</div><div class="val num">${v}<small>${u}</small></div>${s ? `<div class="sub">${s}</div>` : ""}</div>`;
    $("#hrList").innerHTML = kv([["Live (chip-reported)", `<span style="color:var(--accent)">${fmt(heroVal(), 3)}</span> <span class="t3">TH/s</span>`], ["5 seconds", `${fmt(hr.ths_5s, 2)} <span class="t3">· share-based</span>`], ["1 minute", fmt(hr.ths_1m, 2)], ["5 minutes", fmt(hr.ths_5m, 2)],
      ["15 minutes", fmt(hr.ths_15m, 2)], ["Since boot", fmt(hr.ths_avg, 2)], ["GHS spd · mm", `${fmt(hr.ghs_spd, 0)} · ${fmt(hr.ghs_mm, 0)}`]]);
    const ap = activePool();
    const echu = (er.echu && er.echu.length) ? er.echu.join(" ") : "0";
    $("#shares").innerHTML = sharesBlock().html + `<div class="list two">${kv([
      ["Rejected", `${fmt(sh.rejected)} <span class="t3">· ${fmt(sh.reject_pct, 2)}%</span>`], ["Stale", `${fmt(sh.stale)} <span class="t3">· ${fmt(sh.stale_pct, 2)}%</span>`],
      ["Hardware errors", `${fmt(sh.hw_errors)} <span class="t3">· ${isNum(sh.device_hw_pct) ? fmt(sh.device_hw_pct, 3) + "%" : "—"}</span>`], ["Chip error rate (DH)", isNum(sh.dh_pct) ? fmt(sh.dh_pct, 3) + "%" : "—"], ["Best share", `<span title="${isNum(sh.best_share) && +sh.best_share > 0 ? esc(fmt(sh.best_share)) : "No best share yet"}">${shareDiff(sh.best_share)}</span>`],
      ["Pool ping", isNum(er.ping_ms) ? fmt(er.ping_ms) + " ms" : "—"], ["Get / remote fails", `${fmt(sh.get_failures)} / ${fmt(sh.remote_failures)}`],
      ["ECHU / ECMM / CRC", `${esc(echu)} / ${fmt(er.ecmm)} / ${fmt(er.crc)}`], ["Work utility", fmt(hr.wu, 0)], ["GHS avg", fmt(hr.ghs_avg, 1)], ["Blocks found", fmt(sh.found_blocks)],
      ["Last share", ap && ap.last_share_unix ? `<span data-rel="${ap.last_share_unix}">${rel(ap.last_share_unix)}</span>` : "—"], ["Block height", ap && ap.block_height ? fmt(ap.block_height) : "—"]])}</div>`;
    const hv = heroVal();
    $("#powList").innerHTML = kv([["Draw", `${fmt(pw.watts)} W <span class="t3">· ${fmt(pw.voltage_v, 2)} V</span>`], ["Efficiency", isNum(pw.watts) && hv ? `${fmt(pw.watts / hv, 1)} J/TH` : "—"],
      ["MPO limit", isNum(pw.mpo_w) ? fmt(pw.mpo_w) + " W" : "—"], ["Work speed", c.work_name ? cap(c.work_name) : (isNum(pw.work_level) ? "Level " + pw.work_level : "—")],
      ["Power supply", `${pw.ps_ok === false ? '<span style="color:var(--bad)">Fault</span>' : "OK"} <span class="t3 mono">${esc((pw.ps_raw || []).join(" "))}</span>`]]);
  },
};
VIEWS.hardware = {
  build: () => `
    <div class="cols">
      <section class="panel panel-pad span-8"><div class="sec-h"><h2>Temperatures</h2>${rangeSeg()}</div>
        <div class="legend" id="tLegend" style="margin-bottom:8px"></div><div class="chart reveal" id="chTemp" style="height:calc(var(--chart-h) * .78)"><div class="chart-empty"></div></div></section>
      <section class="panel panel-pad span-4"><div class="sec-h"><h2>Thermals</h2></div><div class="list" id="thermList"><div class="sk" style="height:200px"></div></div></section>
      <section class="panel panel-pad span-12"><div class="sec-h"><h2>Chips <span class="t3" id="chipHint"></span></h2><span class="ramp">cool<i></i>hot</span></div>
        <div class="heat num" id="heat">${Array.from({ length: 10 }, () => '<div class="cell sk"></div>').join("")}</div></section>
      <section class="panel panel-pad span-12"><div class="sec-h"><h2>Device</h2></div><div class="list three" id="devList"></div></section>
      <section class="panel panel-pad span-6"><div class="sec-h"><h2>Network drops <span class="t3" id="nfN"></span></h2></div><div class="list" id="nfList"></div></section>
      <div class="span-6" style="display:flex;flex-direction:column;gap:12px"><a class="link-row" href="#/raw">${ic("table", "t3")}<span class="grow">All miner fields</span><span class="t3" id="rawCount"></span>${ic("chevron-right", "sm t3")}</a></div>
    </div>`,
  wire: () => {
    wireRange();
    chart($("#chTemp"), [{ k: "tmax", label: "Max", c: "#f06363", w: 2 }, { k: "tavg", label: "Avg", c: "#f5a524", w: 2 },
      { k: "tamb", label: "Board", c: "#3ccf8e", w: 1.5 }, { k: "tout", label: "Outlet", c: "#6ea8fe", w: 1.5 }, { k: "target", label: "Target", c: "rgba(255,255,255,.35)", w: 1, dash: [3, 4], linear: true }],
      (u, v) => v.map(x => x + "°"), v => fmt(v) + "°C", (u, lo, hi) => lo == null ? [20, 100] : [Math.max(0, Math.floor((lo - 6) / 10) * 10), Math.ceil((hi + 4) / 10) * 10]);
  },
  update: () => {
    const d = D(), tp = d.temps || {}, fan = d.fan || {}, id = d.identity || {}, ch = d.chips || {}, er = d.errors || {}, dev = d.device || {}, pw = d.power || {};
    $("#tLegend").innerHTML = [["Max", tp.max, "#f06363"], ["Avg", tp.avg, "#f5a524"], ["Board", tp.ambient, "#3ccf8e"], ["Outlet", tp.outlet, "#6ea8fe"]].map(([k, v, c]) => `<span><i style="background:${c}"></i>${k} <b class="num">${fmt(v)}°</b></span>`).join("") + `<span><i style="background:rgba(255,255,255,.35)"></i>Target <b class="num">${fmt(tp.target)}°</b></span>`;
    $("#thermList").innerHTML = kv([["Max chip", `<span style="color:${tempTone(tp.max, "max")}">${fmt(tp.max)}°C</span>`, "flame"], ["Average", fmt(tp.avg) + "°C", "thermometer"], ["Target", fmt(tp.target) + "°C", "gauge"],
      ["Board", fmt(tp.ambient) + "°C", "circuit-board"], ["Outlet", fmt(tp.outlet) + "°C", "waypoints"], ["Fan", `${fmt(fan.rpm)} RPM <span class="t3">· ${fmt(fan.percent)}%</span>`, "fan"]]);
    const ct = ch.temps || [], cv = ch.volts_mv || [], cn = ch.nonces || [], n = Math.max(ct.length, cv.length, cn.length);
    if (n) { const v = ct.filter(isNum), lo = Math.min(...v), hi = Math.max(...v), tg = tgtOf(), mwMax = Math.max(...cn.filter(isNum), 1);
      $("#chipHint").textContent = v.length ? `${fmt(lo)}–${fmt(hi)}°C · spread ${fmt(hi - lo)}°` : "";
      $("#heat").innerHTML = Array.from({ length: n }, (_, i) => `<div class="cell" style="--c:${heat(ct[i], Math.min(lo - 4, tg - 6), Math.max(hi + 2, tg + 4))}"><div class="n"><span>Chip ${i + 1}</span>${ct[i] === hi ? ic("flame", "sm") : ""}</div>
        <div class="t">${isNum(ct[i]) ? fmt(ct[i]) : "—"}<small>°C</small></div>
        <div><div class="m"><span>${isNum(cv[i]) ? fmt(cv[i]) + " mV" : ""}</span><span class="v2">${isNum(cn[i]) ? si(cn[i], 1) + " MW" : ""}</span></div><div class="mw"><i style="width:${isNum(cn[i]) ? cn[i] / mwMax * 100 : 0}%"></i></div></div></div>`).join("");
    } else { $("#heat").innerHTML = '<div class="t3">No per-chip data in this reply.</div>'; }
    const c = d.control || {};
    $("#devList").innerHTML = kv([["Model", esc(modelName(id.product, id.model) || "—")], ["Core", esc(id.core ? `${id.core} · ${id.chips || "?"} chips` : "—")],
      ["Firmware", `<span class="mono">${esc(id.firmware || "—")}</span>`], ["Hardware", `<span class="mono">${esc(id.hardware || "—")}</span>`],
      ["Type", `<span class="mono">${esc([id.hwtype, id.swtype].filter(Boolean).join(" / ") || "—")}</span>`], ["cgminer · API", `${esc(id.cgminer || "—")} · ${esc(id.api || "—")}`],
      ["Device", esc([dev.name, dev.status].filter(Boolean).join(" · ") || "—")], ["Work speed", c.work_name ? cap(c.work_name) : "—"],
      ["Light", c.led_mode ? `${c.led_hex ? `<span class="sw-i" style="background:${esc(c.led_hex)}"></span>` : ""}${esc(MODE[c.led_mode] || cap(c.led_mode))}${isNum(c.led_brightness) ? " · " + c.led_brightness + "%" : ""}` : (er.led ? "LED " + esc(er.led) : "—")],
      ["Soft-off", esc(er.soft_off == null ? "0" : er.soft_off)], ["Host", d.source === "remote" ? "Preview" : userVO() ? '<span class="owner-miner">Owner\'s miner</span>' : `<span class="mono">${esc(d.miner_host || "—")}</span>`], ["Uptime", esc((d.uptime || {}).human || "—")]]);
    const nf = (er.net_fail || []).slice().reverse();
    $("#nfN").textContent = nf.length ? `${nf.length} recorded` : "";
    $("#nfList").innerHTML = nf.length ? nf.slice(0, 6).map(x => `<div class="row-kv"><span>${ic("wifi-off", "sm t3")}${esc(absTime(x.unix))}</span><b class="t2" data-rel="${x.unix}">${rel(x.unix)}</b></div>`).join("") : '<div class="row-kv"><span>None recorded</span><b></b></div>';
    $("#rawCount").textContent = Object.keys(d.mm_fields || {}).length + " fields";
  },
};
VIEWS.pools = {
  build: () => `<section class="panel" id="poolList"><div class="pool"><div class="sk" style="height:40px;grid-column:1/-1"></div></div></section>
    <section class="panel panel-pad"><div class="sec-h"><h2>Connection</h2></div><div class="list three" id="poolStats"></div></section>`,
  update: () => {
    const d = D(), ps = d.pools || [], sh = d.shares || {}, er = d.errors || {};
    $("#poolList").innerHTML = ps.length ? ps.map((p, i) => { const alive = (p.status || "").toLowerCase() === "alive", url = (p.url || "").replace(/^stratum\+tcp:\/\//, "");
      return `<div class="pool${p.stratum_active ? " active" : ""}"><div class="pi">${ic(p.stratum_active ? "zap" : alive ? "globe" : "wifi-off", "sm")}</div>
        <div style="min-width:0"><div class="pu">${esc(url)}</div><div class="pw mono">${esc(workerLabel(p.user, i + 1))}</div>
          <div class="pstats num"><div><span>Accepted</span><b>${fmt(p.accepted)}</b></div><div><span>Rejected · stale</span><b>${fmt(p.rejected)} · ${fmt(p.stale)}</b></div>
            <div><span>Difficulty</span><b>${fmt(p.difficulty)}</b></div><div><span>Last share</span><b>${p.last_share_unix ? `<span data-rel="${p.last_share_unix}">${rel(p.last_share_unix)}</span>` : "never"}</b></div>
            ${p.block_height ? `<div><span>Block</span><b>${fmt(p.block_height)}</b></div>` : ""}</div></div>
        <div>${p.stratum_active ? '<span class="pill accent"><span class="dot" style="background:var(--accent)"></span>Active</span>' : alive ? '<span class="pill">Standby</span>' : `<span class="pill bad"><span class="dot"></span>${esc(p.status || "Down")}</span>`}</div></div>`; }).join("")
      : '<div class="pool"><span class="t3" style="grid-column:1/-1">No pools reported.</span></div>';
    $("#poolStats").innerHTML = kv([["Pools alive", `${ps.filter(p => (p.status || "").toLowerCase() === "alive").length} of ${ps.length}`], ["Pool ping", isNum(er.ping_ms) ? fmt(er.ping_ms) + " ms" : "—"],
      ["Best share", shareDiff(sh.best_share)], ["Get failures", fmt(sh.get_failures)], ["Remote failures", fmt(sh.remote_failures)], ["Network blocks", fmt(sh.network_blocks)]]);
  },
};

/* ---------------- controls ---------------- */
const PRESETS = [["Red", "#ff3b30"], ["Orange", "#ff6a00"], ["Amber", "#f0a020"], ["Yellow", "#ffd60a"], ["Green", "#30d158"],
  ["Cyan", "#40c8e0"], ["Blue", "#0a84ff"], ["Purple", "#8000ff"], ["Pink", "#ff40a0"], ["White", "#ffffff"]];
const LEVEL = { low: "Low", medium: "Medium", high: "High" };
const MODE = { off: "Off", fixed: "Steady", flash: "Flash", pulse: "Pulse", loop: "Loop" };
VIEWS.controls = {
  build: () => `
    <div id="ctlBanner"></div>
    <div class="cols" id="ctlCols">
      <section class="panel panel-pad span-12 ws-panel" id="wsPanel"><div class="ws-text">
        <div class="ctl-head"><h2 style="margin:0;font-size:15px;font-weight:600">Work speed</h2><span class="t3" id="wsNow">—</span></div>
        <p class="ctl-desc">Higher speed means more hashrate, power, heat and fan noise.</p></div>
        <div class="ws-ctl"><div class="seg lg full" id="wsSeg"><button data-l="low">Low</button><button data-l="medium">Medium</button><button data-l="high">High</button></div>
        <div class="status-line" id="wsMsg"></div></div>
      </section>
      <section class="panel panel-pad span-12" id="ledPanel">
        <div class="ctl-head"><h2 style="margin:0;font-size:15px;font-weight:600">Light</h2><span class="t3" id="ledNow">—</span></div>
        <p class="ctl-desc">Colour, brightness and effect of the ring on the front of the miner.</p>
        <div class="cols" style="--gap:24px">
          <div class="span-6"><div class="device" id="dev"><div class="glow"></div><div class="unit"><div class="ring"></div></div><div class="cap" id="devCap"></div></div></div>
          <div class="span-6">
            <div class="ctl-field"><div class="lab">Colour <span id="hexLab" class="mono"></span></div>
              <div class="chips" id="chips">${PRESETS.map(([n, h]) => `<button class="chip-c" data-hex="${h}" title="${n}" aria-label="${n}" style="--sw:${h}"></button>`).join("")}<label class="custom-c" id="customC" title="Custom colour"><input type="color" id="cPick" aria-label="Custom colour"></label></div></div>
            <div class="ctl-field"><div class="lab">Brightness <span class="num" id="brVal">100%</span></div>
              <div class="slider">${ic("lightbulb", "sm")}<input type="range" id="br" min="0" max="100" value="100" aria-label="Brightness"></div></div>
            <div class="ctl-field"><div class="lab">Effect</div>
              <div class="seg full" id="fxSeg">${Object.entries(MODE).map(([k, v]) => `<button data-m="${k}">${v}</button>`).join("")}</div></div>
          </div>
        </div>
        <div class="apply-bar"><span class="t3" id="ledDirty">No changes</span><button class="btn ghost" id="ledReset" disabled>Reset</button><button class="btn" id="ledApply" disabled>Apply</button></div>
        <div class="status-line" id="ledMsg"></div>
      </section>
    </div>`,
  wire: () => {
    $("#wsSeg").onclick = async (e) => {
      const b = e.target.closest("button"); if (!b || !S.can) return;
      const l = b.dataset.l, cur = (D().control || {}).work_name;
      if (l === cur) return;
      if (!await confirmDialog(`Set work speed to ${LEVEL[l]}?`, `From ${cur ? LEVEL[cur] || cur : "the current setting"} to <b style="color:var(--t1)">${LEVEL[l]}</b>. Hashrate, power use, heat and fan noise will change. The miner may take a minute to settle.`, `Set ${LEVEL[l]}`)) return;
      const pw = await askMinerPassword(); if (pw == null) return;
      send("/api/control/workmode", { miner: S.miner.id, mode: l, password: pw }, `Work speed set to ${LEVEL[l]}`, "#wsMsg");
    };
    wireFan();
    $("#chips").onclick = (e) => { const b = e.target.closest(".chip-c"); if (b) setLed({ color: b.dataset.hex }); };
    $("#cPick").oninput = (e) => setLed({ color: e.target.value });
    $("#br").oninput = (e) => setLed({ bright: +e.target.value });
    $("#fxSeg").onclick = (e) => { const b = e.target.closest("button"); if (b) setLed({ mode: b.dataset.m }); };
    $("#ledReset").onclick = () => { S.ctl.init = false; ctlFromMiner(); };
    $("#ledApply").onclick = async () => {
      if (!S.can) return; const { mode, color, bright } = S.ctl;
      if (!await confirmDialog("Update the miner light?", `<span class="sw-i" style="background:${esc(color)}"></span><b style="color:var(--t1)">${MODE[mode]}</b> · <span class="mono">${esc(color)}</span> · ${bright}% brightness`, "Apply")) return;
      const pw = await askMinerPassword(); if (pw == null) return;
      const c = D().control || {}, body = { miner: S.miner.id, mode, color, brightness: bright, password: pw }; if (Number.isInteger(c.led_temper)) body.temper = c.led_temper;
      send("/api/control/led", body, "Light updated", "#ledMsg", () => { S.ctl.dirty = false; ledUI(); });
    };
    wireAdvanced();
    ctlFromMiner(); ledUI();
  },
  update: () => {
    const c = D().control || {}, remote = D().source === "remote";
    $("#ctlBanner").innerHTML = S.can ? "" : `<div class="banner">${ic(remote ? "lock" : "info")}<div><b>${remote ? "Read-only preview." : "Controls unavailable."}</b> ${remote ? "Controls are switched off here, so nothing on this page can change this miner. When you run ${esc(APP)} on your own network, they talk directly to your miner." : "This miner can't be controlled from here."}</div></div>`;
    const adv = $("#advCtl"); if (adv) { adv.hidden = !S.state.advanced_controls || isView(); if (S.state.advanced_controls && !adv.dataset.ready) { fillAdvPool(0); adv.dataset.ready = "1"; } }
    $("#ctlCols").classList.toggle("ctl-locked", !S.can);
    $$("#ctlCols button, #ctlCols input").forEach(x => x.disabled = !S.can || x.id === "ledApply" && !S.ctl.dirty || x.id === "ledReset" && !S.ctl.dirty);
    $("#wsNow").textContent = c.work_name ? "Currently " + (LEVEL[c.work_name] || c.work_name) : "—";
    segSet($("#wsSeg"), "l", c.work_name || "");
    fanUI();
    $("#ledNow").innerHTML = c.led_mode ? `Currently ${c.led_hex ? `<span class="sw-i" style="background:${esc(c.led_hex)}"></span>` : ""}${esc(MODE[c.led_mode] || c.led_mode)}${isNum(c.led_brightness) ? " · " + c.led_brightness + "%" : ""}` : "—";
    if (!S.ctl.init) ctlFromMiner();
  },
};
const FAN_NOTE = "Fixed speed. The miner won't speed the fan up on its own if the room gets hotter. The 95°C safety alarm still watches the hottest chip.";
function clampFanPct(n) { n = Math.round(Number(n)); if (!Number.isFinite(n)) return 50; return Math.max(40, Math.min(100, n)); }
function fanNowText() {
  const f = (D().fan) || {};
  const parts = [];
  if (isNum(f.rpm)) parts.push(fmt(f.rpm) + " RPM");
  if (isNum(f.percent)) parts.push(fmt(f.percent) + "%");
  return parts.length ? "Currently " + parts.join(" · ") : "—";
}
function fanUI() {
  if (window.HWFanControl) { renderFanControl(); return; }
  const box0 = $("#fanCooler"); if (!box0) return;
  const fan = S.liveFan || {};
  if (isView() || !fan.supported) { box0.hidden = true; return; }
  const mode = fan.mode === "cooler" ? "cooler" : "auto";
  const pct = clampFanPct(fan.percent || 50);
  const now = $("#fanNow"); if (now) now.textContent = fanNowText();
  const seg = $("#fanSeg"); if (seg) segSet(seg, "m", mode);
  const box = $("#fanCooler"); if (box) box.hidden = mode !== "cooler";
  const sl = $("#fanPct"), lab = $("#fanPctVal");
  if (sl && document.activeElement !== sl) { sl.value = pct; sl.style.setProperty("--p", ((pct - 40) / 60 * 100) + "%"); }
  if (lab && document.activeElement !== sl) lab.textContent = (sl ? clampFanPct(sl.value) : pct) + "%";
}
async function sendFan(mode, percent) {
  if (!S.can) return;
  const body = { miner: S.miner.id, mode };
  if (mode === "cooler") body.percent = clampFanPct(percent);
  const pw = await askMinerPassword(); if (pw == null) return;
  const okText = mode === "auto" ? "Fan set to Auto" : `Fan set to ${body.percent}%`;
  send("/api/control/fan", { ...body, password: pw }, okText, "#fanMsg", () => {
    S.liveFan = Object.assign({}, S.liveFan, { mode, percent: mode === "cooler" ? body.percent : (S.liveFan && S.liveFan.percent) || 50 });
    fanUI();
  });
}
let HWFan = null;
let lastLive = null;
window.addEventListener("hw:live", e => { lastLive = e.detail && e.detail.live; });
function renderFanControl() {
  if (!window.HWFanControl) return;
  if (!HWFan) {
    HWFan = window.HWFanControl.attach({
      get() {
        return {
          minerId: S.miner ? S.miner.id : null,
          fan: S.liveFan || null,
          data: S.data || null,
          offline: !!S.data && S.data.ok === false,
          viewOnly: isView(),
          can: !!S.can,
          initial: !S.liveFan || !S.data,
          // S.can is the server's per-miner can_control value.
        };
      },
      confirm: (title, html, label) => confirmDialog(title, html, label),
      password: () => askMinerPassword(),
      post: (path, body) => api(path, { method: "POST", body }),
      saved(fan, result) {
        S.liveFan = fan;
        if (result && result.data) {
          const prev = (S.data && S.data.pools) || [];
          (result.data.pools || []).forEach((p, i) => {
            const q = prev[i];
            if (q && q.relay && !p.relay && q.url === p.url && q.stratum_url === p.stratum_url) p.relay = q.relay;
          });
          S.data = result.data;
        }
        update(false);
        if (lastLive) {
          lastLive = Object.assign({}, lastLive, { fan, data: S.data });
          window.dispatchEvent(new CustomEvent("hw:live", {
            detail: { live: lastLive, state: S.state, minerId: S.miner && S.miner.id }
          }));
        }
      },
      toast: text => toast(text)
    });
  }
  HWFan.render();
}

function wireFan() {
  if (window.HWFanControl) return;
  const seg = $("#fanSeg"); if (!seg) return;
  seg.onclick = async (e) => {
    const b = e.target.closest("button"); if (!b || !S.can || !(S.liveFan && S.liveFan.supported)) return;
    const mode = b.dataset.m, cur = ((S.liveFan || {}).mode === "cooler") ? "cooler" : "auto";
    if (mode === cur) return;
    if (mode === "auto") {
      if (!await confirmDialog("Return the fan to automatic speed?", "The miner will choose the fan speed again.", "Back to Auto")) return;
      return sendFan("auto");
    }
    const n = clampFanPct($("#fanPct") ? $("#fanPct").value : ((S.liveFan || {}).percent || 50));
    if (!await confirmDialog(`Set a fixed fan speed of ${n}%?`, `The miner will hold ${n}% and will not speed the fan up on its own if the room gets hotter. The 95°C safety alarm still watches the hottest chip.`, `Set ${n}%`)) return;
    return sendFan("cooler", n);
  };
  const sl = $("#fanPct");
  if (sl) {
    sl.oninput = () => { const n = clampFanPct(sl.value); sl.style.setProperty("--p", ((n - 40) / 60 * 100) + "%"); const lab = $("#fanPctVal"); if (lab) lab.textContent = n + "%"; };
    sl.onchange = async () => {
      if (!S.can || ((S.liveFan || {}).mode !== "cooler")) return;
      const n = clampFanPct(sl.value), cur = clampFanPct((S.liveFan || {}).percent || 50);
      if (n === cur) return;
      if (!await confirmDialog(`Set a fixed fan speed of ${n}%?`, `The miner will hold ${n}% and will not speed the fan up on its own if the room gets hotter. The 95°C safety alarm still watches the hottest chip.`, `Set ${n}%`)) { fanUI(); return; }
      return sendFan("cooler", n);
    };
  }
  const back = $("#fanBack");
  if (back) back.onclick = async () => {
    if (!S.can || ((S.liveFan || {}).mode !== "cooler")) return;
    if (!await confirmDialog("Return the fan to automatic speed?", "The miner will choose the fan speed again.", "Back to Auto")) return;
    return sendFan("auto");
  };
}
function ctlFromMiner() {
  const c = D().control; if (!c) return;
  if (c.led_hex) S.ctl.color = c.led_hex; if (Number.isInteger(c.led_brightness)) S.ctl.bright = c.led_brightness; if (c.led_mode && MODE[c.led_mode]) S.ctl.mode = c.led_mode;
  S.ctl.init = true; S.ctl.dirty = false; ledUI();
}
function setLed(p) { Object.assign(S.ctl, p); S.ctl.dirty = true; ledUI(); }
function ledUI() {
  const dv = $("#dev"); if (!dv) return; const { mode, color, bright, dirty } = S.ctl;
  dv.style.setProperty("--lc", color); dv.style.setProperty("--lb", Math.max(.05, bright / 100));
  dv.className = "device m-" + mode;
  $("#devCap").innerHTML = `<span class="sw-i" style="background:${esc(color)}"></span>${MODE[mode]} · ${bright}%`;
  $$("#chips .chip-c").forEach(b => b.classList.toggle("on", b.dataset.hex === color.toLowerCase()));
  $("#customC").classList.toggle("on", !PRESETS.some(p => p[1] === color.toLowerCase()));
  $("#cPick").value = color; $("#hexLab").textContent = color;
  const br = $("#br"); br.value = bright; br.style.setProperty("--p", bright + "%"); $("#brVal").textContent = bright + "%";
  segSet($("#fxSeg"), "m", mode);
  $("#ledDirty").textContent = dirty ? "Unsaved changes" : "No changes";
  $("#ledApply").disabled = $("#ledReset").disabled = !dirty || !S.can;
  $("#ledApply").className = "btn" + (dirty ? " accent" : "");
}
async function send(path, body, okText, msgSel, after) {
  const m = msgSel ? $(msgSel) : null; if (m) { m.className = "status-line on"; m.innerHTML = '<span class="spin"></span>Sending to the miner, then reading it back…'; }
  $$("#ctlCols button, #ctlCols input").forEach(x => x.disabled = true);
  try {
    const r = await api(path, { method: "POST", body });
    if (r.data) {
      // Control replies omit relay metadata; keep what the live view already showed for the same pool.
      const prev = (S.data && S.data.pools) || [];
      (r.data.pools || []).forEach((p, i) => {
        const q = prev[i];
        if (q && q.relay && !p.relay && q.url === p.url && q.stratum_url === p.stratum_url) p.relay = q.relay;
      });
      S.data = r.data;
    }
    if (after) after();
    update(false);
    const c = r.control || {}, mm = msgSel ? $(msgSel) : null;
    if (mm) { mm.className = "status-line on ok"; mm.innerHTML = `${ic("circle-check", "sm")}<span><b style="color:var(--t1);font-weight:550">${esc(okText)}.</b> Miner replied “${esc(r.message || "OK")}”. Now ${esc(LEVEL[c.work_name] || c.work_name || "—")} · light ${esc(MODE[c.led_mode] || c.led_mode || "—")}.</span>`; }
    toast(okText);
  } catch (e) { update(false); const mm = msgSel ? $(msgSel) : null; if (mm) { mm.className = "status-line on bad"; mm.innerHTML = `${ic("circle-alert", "sm")}<span><b>Not applied.</b> ${esc(e.message)}</span>`; } }
}
function fillAdvPool(n) {
  const ps = (D().pools || []), p = ps[n] || {};
  const sel = $("#advPool"); if (sel) segSet(sel, "n", String(n));
  const u = $("#advURL"), w = $("#advWorker");
  if (u) u.value = p.url || "";
  if (w) {
    w.value = "";
    w.placeholder = workerLabel(p.user, n + 1) + " — paste a new pool user only if you are changing it";
  }
  S.advPool = n;
}
function wireAdvanced() {
  const seg = $("#advPool"); if (!seg) return;
  S.advPool = 0;
  seg.onclick = (e) => { const b = e.target.closest("button"); if (b) fillAdvPool(+b.dataset.n); };
  const ask = async (title, html, okLabel) => {
    if (!S.state.auth_required) { toast("Set an admin password in Settings first.", "bad"); return null; }
    if (!await confirmDialog(title, html + `<p class="fine" style="margin-top:10px">This command is from Canaan's Nano 3S / Avalon Q docs and hasn't been tested on a real Nano 3.</p>`, okLabel)) return null;
    return askMinerPassword();
  };
  $("#advPoolGo").onclick = async () => {
    if (!S.can) return;
    const n = S.advPool || 0, url = $("#advURL").value.trim(), typed = $("#advWorker").value.trim(), wpass = $("#advWPass").value;
    const cur = ((D().pools || [])[n] || {}).user || "";
    const worker = typed || (isUser() ? "" : cur); // a user account never holds the pool user; empty keeps it
    if (!url || (!worker && !isUser())) { toast("Enter the pool URL and worker name.", "bad"); return; }
    const shown = typed ? esc(typed) : esc(workerLabel(cur, n + 1)) + " (unchanged)";
    const pw = await ask("Save pool " + (n + 1) + "?", `This writes the new URL, worker and password to pool ${n + 1} on the miner. Canaan says the change only takes effect after a reboot.<br><br><span class="mono">${esc(url)}</span><br>${shown}`, "Save pool");
    if (!pw) return;
    const body = { miner: S.miner.id, pool: n, url, worker, worker_pass: wpass, password: pw, web_user: $("#advWebUser").value.trim(), web_pass: $("#advWebPass").value };
    send("/api/control/pool", body, "Pool saved · reboot the miner for it to take effect", "#advMsg");
  };
  $("#advReboot").onclick = async () => {
    if (!S.can) return;
    const pw = await ask("Reboot the miner?", "The miner will go offline for a minute or two, then come back. Any saved pool change will start being used after this restart.", "Reboot");
    if (!pw) return;
    send("/api/control/reboot", { miner: S.miner.id, password: pw }, "Reboot sent", "#advMsg");
  };
}
function confirmDialog(title, html, okLabel, auth) {
  if (auth) return confirmPasswordDialog(title, html, okLabel, auth);
  return new Promise((resolve) => {
    const sc = document.createElement("div"); sc.className = "scrim";
    const d = document.createElement("div"); d.className = "dialog"; d.setAttribute("role", "alertdialog"); d.setAttribute("aria-modal", "true");
    d.innerHTML = `<h2>${esc(title)}</h2><p>${html}</p><div class="acts"><button class="btn ghost" data-a="0">Cancel</button><button class="btn accent" data-a="1">${esc(okLabel)}</button></div>`;
    document.body.append(sc, d); requestAnimationFrame(() => { sc.classList.add("on"); d.classList.add("on"); });
    const done = (v) => { sc.classList.remove("on"); d.classList.remove("on"); setTimeout(() => { sc.remove(); d.remove(); }, 220); document.removeEventListener("keydown", key); resolve(v); };
    const key = (e) => { if (e.key === "Escape") done(false); };
    document.addEventListener("keydown", key); sc.onclick = () => done(false);
    $$("[data-a]", d).forEach(b => b.onclick = () => done(b.dataset.a === "1")); $('[data-a="1"]', d).focus();
  });
}

// The v3.1 confirm dialog with a password field, used for automation changes.
// auth.submit(password) returns a promise; the dialog stays open on a wrong password.
function confirmPasswordDialog(title, html, okLabel, auth) {
  return new Promise((resolve) => {
    const previous = document.activeElement;
    const sc = document.createElement("div"); sc.className = "scrim scrim-dlg-v31";
    const d = document.createElement("div"); d.className = "dialog dlg-v31"; d.setAttribute("role", "alertdialog"); d.setAttribute("aria-modal", "true");
    d.setAttribute("aria-labelledby", "cdT"); d.setAttribute("aria-describedby", "cdB");
    const label = isUser() ? "Your password" : "Admin password";
    d.innerHTML = '<h2 id="cdT">' + esc(title) + '</h2><p id="cdB">' + html + '</p><form id="cdF" novalidate>' +
      (auth.needsPassword ? '<input type="text" autocomplete="username" value="' + esc(isUser() ? (S.state.user || {}).name || "" : APP) + '" class="sr" tabindex="-1" aria-hidden="true">' +
      '<label class="f" for="cdP">' + label + '</label><div class="pw-wrap"><input class="input" id="cdP" type="password" autocomplete="current-password" aria-describedby="cdE">' +
      '<button type="button" class="eye" id="cdEye" aria-label="Show password">' + ic("eye") + '</button></div>' +
      '<div class="cd-err" id="cdE" role="alert" aria-live="assertive"></div>' : '') +
      '<div class="acts"><button type="button" class="btn ghost" data-a="0">Cancel</button><button type="submit" class="btn accent" data-a="1"><span>' + esc(okLabel) + '</span></button></div></form>';
    document.body.append(sc, d);
    const input = $("#cdP", d), err = $("#cdE", d), ok = $('[data-a="1"]', d), cancel = $('[data-a="0"]', d);
    let pending = false, closed = false;
    const done = (v) => {
      if (closed) return; closed = true;
      if (input) input.value = "";
      sc.classList.remove("on"); d.classList.remove("on");
      setTimeout(() => { sc.remove(); d.remove(); }, 220);
      document.removeEventListener("keydown", key, true);
      if (previous && previous.isConnected) previous.focus({ preventScroll: true });
      resolve(v);
    };
    const leave = () => { if (!pending) done(null); };
    const key = (e) => {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); leave(); }
      else if (e.key === "Tab") {
        const fs = $$("button, input", d).filter(x => !x.disabled && x.tabIndex >= 0);
        if (!fs.length) { e.preventDefault(); return; }
        const first = fs[0], last = fs[fs.length - 1];
        if (e.shiftKey && (document.activeElement === first || !d.contains(document.activeElement))) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && (document.activeElement === last || !d.contains(document.activeElement))) { e.preventDefault(); first.focus(); }
      }
    };
    document.addEventListener("keydown", key, true);
    sc.onclick = leave; cancel.onclick = leave;
    const showErr = (text, bad) => {
      if (!err) { toast(text, "bad"); return; }
      err.textContent = text; err.title = text;
      if (input) { input.classList.toggle("bad", !!bad); input.setAttribute("aria-invalid", bad ? "true" : "false"); }
    };
    if (input) {
      $("#cdEye", d).onclick = () => {
        const show = input.type === "password"; input.type = show ? "text" : "password";
        $("#cdEye", d).setAttribute("aria-label", show ? "Hide password" : "Show password");
        $("#cdEye", d).innerHTML = ic(show ? "eye-off" : "eye");
      };
      input.addEventListener("input", () => showErr("", false));
    }
    $("#cdF", d).onsubmit = async (e) => {
      e.preventDefault();
      if (pending || closed) return;
      const pw = input ? input.value : "";
      if (input && !pw) { showErr("Incorrect password.", true); input.focus(); return; }
      pending = true; showErr("", false);
      d.setAttribute("aria-busy", "true");
      ok.disabled = true; cancel.disabled = true;
      ok.innerHTML = '<span class="spin" aria-hidden="true"></span><span class="sr">Confirming…</span>';
      if (input) input.readOnly = true;
      try {
        const result = await auth.submit(pw);
        pending = false; done({ result });
      } catch (ex) {
        pending = false;
        if (closed) return;
        const m = (ex && ex.message) || "Something went wrong.";
        if (m === "Signed out") { done(null); return; }
        const wrong = /^(That isn't the admin password|That isn't your password|Incorrect password)\.?$/i.test(m);
        if (!wrong && !/^Too many wrong tries/.test(m)) { done({ error: ex }); return; }
        d.removeAttribute("aria-busy");
        ok.disabled = false; cancel.disabled = false;
        ok.innerHTML = "<span>" + esc(okLabel) + "</span>";
        if (input) { input.readOnly = false; input.value = ""; }
        showErr(wrong ? "Incorrect password." : m, true);
        if (input) input.focus();
      }
    };
    requestAnimationFrame(() => { sc.classList.add("on"); d.classList.add("on"); (input || ok).focus(); });
  });
}

/* ---------------- the single dashboard page ---------------- */
const skList = (h) => `<div class="sk" style="height:${h}px"></div>`;
/* ---------------- v3.1 icons, charts & sheets ---------------- */
const V3I = {
  zap: '<path d="M13 2 4 14h7l-1 8 9-12h-7z"/>',
  thermo: '<path d="M14 14.8V5a2 2 0 0 0-4 0v9.8a4 4 0 1 0 4 0z"/>',
  plug: '<path d="M9 2v6M15 2v6M6 8h12v3a6 6 0 0 1-12 0zM12 17v5"/>',
  leaf: '<path d="M5 19c0-8 5-14 15-14 0 9-5 14-13 14M5 19l6-6"/>',
  fan: '<circle cx="12" cy="12" r="2"/><path d="M12 10c0-4 1-7 4-7 2 0 3 2 1 4l-3 3M14 12c4 0 7 1 7 4 0 2-2 3-4 1l-3-3M12 14c0 4-1 7-4 7-2 0-3-2-1-4l3-3M10 12c-4 0-7-1-7-4 0-2 2-3 4-1l3 3"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  bell: '<path d="M6 9a6 6 0 0 1 12 0c0 6 2 7 2 7H4s2-1 2-7M10 20a2 2 0 0 0 4 0"/>',
  gear: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
  share: '<path d="M12 3v13M7 8l5-5 5 5M5 13v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6"/>',
  x: '<path d="M18 6 6 18M6 6l12 12"/>',
  lock: '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
  table: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M9 10v10"/>',
  chev: '<path d="m9 6 6 6-6 6"/>',
  ticket: '<path d="M3 8a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v2a2 2 0 0 0 0 4v2a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-2a2 2 0 0 0 0-4z"/>',
  target: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1"/>',
  box: '<path d="M21 8 12 3 3 8v8l9 5 9-5zM3 8l9 5 9-5M12 13v8"/>',
};
const v3ic = (n, c = "") => `<svg class="i ${c}" viewBox="0 0 24 24" aria-hidden="true">${V3I[n] || ""}</svg>`;
const v3pill = (t, c = "") => `<span class="pill ${c}">${c.includes("live") ? "<i></i>" : ""}${esc(t)}</span>`;
const V3_SWATCHES = ["#ff6a00", "#ff3b30", "#ffcc00", "#34c759", "#30d0c0", "#2f7bff", "#7d5cff", "#ff4fa3", "#ffffff"];

function v3Smooth(a, k = 2) {
  return a.map((_, i) => {
    let s = 0, c = 0;
    for (let j = Math.max(0, i - k); j <= Math.min(a.length - 1, i + k); j++) { s += a[j]; c++; }
    return s / c;
  });
}
function v3Path(vals, W, H, lo, hi, pad = 2) {
  const X = i => vals.length > 1 ? pad + (i / (vals.length - 1)) * (W - pad * 2) : W / 2;
  const Y = v => H - pad - ((v - lo) / (hi - lo || 1)) * (H - pad * 2);
  let d = `M${X(0).toFixed(1)},${Y(vals[0]).toFixed(1)}`;
  for (let i = 1; i < vals.length; i++) {
    const x0 = X(i - 1), y0 = Y(vals[i - 1]), x1 = X(i), y1 = Y(vals[i]), mx = (x0 + x1) / 2;
    d += ` C${mx.toFixed(1)},${y0.toFixed(1)} ${mx.toFixed(1)},${y1.toFixed(1)} ${x1.toFixed(1)},${y1.toFixed(1)}`;
  }
  return { d, X, Y };
}
function v3Downsample(arr, maxN = 90) {
  if (arr.length <= maxN) return arr;
  const step = (arr.length - 1) / (maxN - 1);
  const out = [];
  for (let i = 0; i < maxN; i++) out.push(arr[Math.round(i * step)]);
  return out;
}
let v3Sid = 0;
function v3Spark(rawVals, color, opt = {}) {
  const clean = (rawVals || []).filter(isNum).map(Number);
  if (clean.length < 2) return "";
  const W = 160, H = 40;
  const vals = v3Smooth(v3Downsample(clean, 36), 2);
  let lo = Math.min(...vals), hi = Math.max(...vals);
  const sp = (hi - lo) || Math.max(1, Math.abs(hi) * 0.05);
  lo -= sp * 0.18; hi += sp * 0.18;
  const p = v3Path(vals, W, H, lo, hi, 4);
  const id = "sp" + (v3Sid++);
  const ex = p.X(vals.length - 1), ey = p.Y(vals[vals.length - 1]);
  const tg = isNum(opt.target) && opt.target > lo && opt.target < hi
    ? `<line x1="0" x2="${W}" y1="${p.Y(opt.target).toFixed(1)}" y2="${p.Y(opt.target).toFixed(1)}" stroke="rgba(240,99,99,.5)" stroke-width="1" stroke-dasharray="2 3"/>`
    : "";
  return `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none"><defs><linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${color}" stop-opacity=".28"/><stop offset="1" stop-color="${color}" stop-opacity="0"/></linearGradient></defs>${tg}<path d="${p.d} L${W - 4},${H} L4,${H} Z" fill="url(#${id})"/><path d="${p.d}" fill="none" stroke="${color}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" vector-effect="non-scaling-stroke"/></svg><i class="ed" style="left:${(ex / W * 100).toFixed(2)}%;top:${(ey / H * 100).toFixed(2)}%;--c:${color}"></i>`;
}
function v3HeroChart(el) {
  if (!el) return;
  const W = el.clientWidth, H = el.clientHeight; if (!W || !H) return;
  const dev = v3BP();
  const fs = dev === "windows" ? 13 : 12;
  const R = dev === "windows" ? 46 : 40, bot = 24, top = 10, yb = H - bot - top;
  const cut = Date.now() / 1000 - (S.range || 3600);
  const pts = S.hist.filter(h => h.t >= cut && isNum(h.hhero || h.h5m || h.h1m));
  const xlabs = S.range === 21600 ? ["−6h", "−4.5h", "−3h", "−1.5h", "now"]
    : S.range === 86400 ? ["−24h", "−18h", "−12h", "−6h", "now"]
    : ["−60m", "−45m", "−30m", "−15m", "now"];
  const labels = xlabs.map((t, i) => `<text x="${(W - R) * i / 4}" y="${H - 4}" fill="#8b929c" font-size="${fs}" text-anchor="${i === 0 ? "start" : i === 4 ? "end" : "middle"}" font-family="Geist">${t}</text>`).join("");
  if (pts.length < 2) {
    const grid = [0, 0.5, 1].map(f => {
      const y = top + (1 - f) * yb;
      return `<line x1="0" x2="${W - R}" y1="${y.toFixed(1)}" y2="${y.toFixed(1)}" stroke="rgba(255,255,255,.05)"/>`;
    }).join("");
    el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">${grid}${labels}</svg><div class="tip"></div>`;
    el.onmousemove = null; el.onmouseleave = null;
    return;
  }
  const ds = v3Downsample(pts, 90);
  const liveRaw = ds.map(h => +(isNum(h.hhero) ? h.hhero : isNum(h.h1m) ? h.h1m : h.h5m));
  const avgRaw = ds.map(h => +(isNum(h.h5m) ? h.h5m : liveRaw[0]));
  const live = v3Smooth(liveRaw, 2), avg = v3Smooth(avgRaw, 2);
  let lo = Math.min(...live, ...avg), hi = Math.max(...live, ...avg);
  const padY = Math.max(0.15, (hi - lo) * 0.22);
  lo = Math.max(0, lo - padY); hi = hi + padY;
  const p = v3Path(live, W - R, yb, lo, hi, 3);
  const q = v3Path(avg, W - R, yb, lo, hi, 3);
  const area = `${p.d} L${W - R},${yb} L0,${yb} Z`;
  const grid = [0, 0.5, 1].map(f => {
    const y = top + (1 - f) * yb, v = lo + (hi - lo) * f;
    return `<line x1="0" x2="${W - R}" y1="${y.toFixed(1)}" y2="${y.toFixed(1)}" stroke="rgba(255,255,255,.05)"/><text x="${W - R + 8}" y="${(y + 4).toFixed(1)}" fill="#8b929c" font-size="${fs}" font-family="Geist">${v.toFixed(1)}</text>`;
  }).join("");
  const ex = p.X(live.length - 1), ey = p.Y(live[live.length - 1]);
  const drawn = el.dataset.drawn === "1";
  el.dataset.drawn = "1";
  el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
    <defs><linearGradient id="hg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#f5a524" stop-opacity=".26"/><stop offset="1" stop-color="#f5a524" stop-opacity="0"/></linearGradient></defs>
    ${grid}${labels}
    <g transform="translate(0,${top})"><path d="${area}" fill="url(#hg)"${drawn ? "" : ' class="fadein"'}/>
    <path d="${q.d}" fill="none" stroke="#8b929c" stroke-width="1.4" stroke-dasharray="2 4" stroke-linecap="round" opacity=".85"${drawn ? "" : ' class="fadein"'}/>
    <path d="${p.d}" fill="none" stroke="#f5a524" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" pathLength="1"${drawn ? "" : ' class="draw"'}/>
    <circle cx="${ex}" cy="${ey}" r="8" fill="#f5a524" opacity=".16"${drawn ? "" : ' class="fadein"'}/><circle cx="${ex}" cy="${ey}" r="3.4" fill="#ffc35c" stroke="#101317" stroke-width="1.6"${drawn ? "" : ' class="fadein"'}/></g>
    <line class="cx" y1="${top}" y2="${top + yb}" stroke="rgba(255,255,255,.18)" opacity="0"/>
  </svg><div class="tip"></div>`;
  const tip = el.querySelector(".tip"), cx = el.querySelector(".cx");
  el.onmousemove = e => {
    const r = el.getBoundingClientRect();
    const x = Math.max(0, Math.min(W - R, e.clientX - r.left));
    const i = Math.round(x / Math.max(1, W - R) * (live.length - 1));
    cx.setAttribute("x1", x); cx.setAttribute("x2", x); cx.setAttribute("opacity", 1);
    tip.style.opacity = 1;
    tip.innerHTML = `<b>${liveRaw[i].toFixed(3)} TH/s</b><span>5m avg ${avgRaw[i].toFixed(3)}</span>`;
    tip.style.left = Math.min(W - 140, Math.max(0, x + 12)) + "px";
    tip.style.top = "6px";
  };
  el.onmouseleave = () => { tip.style.opacity = 0; cx.setAttribute("opacity", 0); };
}
function v3TempChart(el) {
  if (!el) return;
  const W = el.clientWidth, H = el.clientHeight; if (!W || !H) return;
  const dev = v3BP();
  const fs = dev === "windows" ? 13 : 12;
  const lo = 25, hi = 97, R = dev === "windows" ? 42 : 36, bot = fs + 8, top = 8, yb = H - bot - top;
  const cut = Date.now() / 1000 - 3600;
  const pts = v3Downsample(S.hist.filter(h => h.t >= cut && isNum(h.tmax)), 60);
  const Y = v => yb - 3 - ((v - lo) / (hi - lo)) * (yb - 6);
  const grid = [40, 60, 80].map(t => `<line x1="0" x2="${W - R}" y1="${(Y(t) + top).toFixed(1)}" y2="${(Y(t) + top).toFixed(1)}" stroke="rgba(255,255,255,.05)"/><text x="${W - R + 8}" y="${(Y(t) + top + 4).toFixed(1)}" fill="#8b929c" font-size="${fs}" font-family="Geist">${t}°</text>`).join("");
  const target = tgtOf();
  const ty = Y(Math.min(hi - 2, Math.max(lo + 2, target))) + top;
  const tgt = `<line x1="0" x2="${W - R}" y1="${ty.toFixed(1)}" y2="${ty.toFixed(1)}" stroke="rgba(240,99,99,.9)" stroke-width="1.5" stroke-dasharray="3 4"/><text x="2" y="${(ty - 5).toFixed(1)}" text-anchor="start" fill="rgba(240,120,120,.9)" font-size="${fs}" font-family="Geist">${Math.round(target)}°</text>`;
  const xl = ["−60m", "−30m", "now"].map((t, i) => `<text x="${(W - R) * i / 2}" y="${H - 3}" fill="#8b929c" font-size="${fs}" text-anchor="${i === 0 ? "start" : i === 2 ? "end" : "middle"}" font-family="Geist">${t}</text>`).join("");
  if (pts.length < 2) {
    el.innerHTML = `<svg viewBox="0 0 ${W} ${H}">${grid}${xl}${tgt}</svg>`;
    return;
  }
  const mx = v3Smooth(pts.map(h => +h.tmax), 2);
  const av = v3Smooth(pts.map(h => isNum(h.tavg) ? +h.tavg : +h.tmax), 2);
  const bd = v3Smooth(pts.map(h => isNum(h.tamb) ? +h.tamb : isNum(h.tavg) ? +h.tavg : +h.tmax), 2);
  const P = a => v3Path(a, W - R, yb, lo, hi, 3);
  const pm = P(mx), pa = P(av), pb = P(bd);
  const area = `${pm.d} L${W - R},${yb} L0,${yb} Z`;
  const drawn = el.dataset.drawn === "1";
  el.dataset.drawn = "1";
  el.innerHTML = `<svg viewBox="0 0 ${W} ${H}"><defs><linearGradient id="tg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#f08a3c" stop-opacity=".28"/><stop offset="1" stop-color="#f08a3c" stop-opacity="0"/></linearGradient></defs>${grid}${xl}<g transform="translate(0,${top})"><path d="${area}" fill="url(#tg)"/><path d="${pb.d}" fill="none" stroke="#6fb3d9" stroke-width="1.5" stroke-linecap="round"/><path d="${pa.d}" fill="none" stroke="#d4a24a" stroke-width="1.5" stroke-linecap="round"/><path d="${pm.d}" fill="none" stroke="#f08a3c" stroke-width="1.8" stroke-linecap="round" pathLength="1"${drawn ? "" : ' class="draw"'}/></g>${tgt}</svg>`;
}

function v3BigGuesses(n) {
  if (!isNum(n) || n <= 0) return ["—", ""];
  n = +n;
  if (n >= 1e15) return [(n / 1e15).toFixed(2), "quadrillion"];
  if (n >= 1e12) return [(n / 1e12).toFixed(2), "trillion"];
  if (n >= 1e9) return [(n / 1e9).toFixed(2), "billion"];
  if (n >= 1e6) return [(n / 1e6).toFixed(2), "million"];
  return [fmt(n), ""];
}
function v3MilestonesHTML(best) {
  const st = S.lot && S.lot.stats;
  const earnedIds = new Set();
  if (st) {
    for (const arr of [st.milestones || [], st.badges || []]) {
      for (const b of arr) if (b && b.earned) earnedIds.add(b.id);
    }
  }
  const ms = [["1M", 1e6, "share_1m"], ["10M", 1e7, "share_10m"], ["100M", 1e8, "share_100m"], ["1B", 1e9, "share_1g"], ["1T", 1e12, "share_1t"]];
  return `<div class="miles">${ms.map(([l, v, id]) => `<span class="${(best >= v || earnedIds.has(id)) ? "on" : ""}"><i></i>${l}</span>`).join("")}</div>`;
}

/* ---------------- Controls sheet (Light mode/custom/Apply, Fan slider, Advanced pool & reboot) ---------------- */
function buildControlsSheet() {
  return `
    <div id="ctlBanner"></div>
    <div id="ctlCols" class="stack" style="gap:16px">
      <section id="fanPanel" hidden></section>
      <section class="panel panel-pad" id="ledPanel">
        <div class="ctl-head"><h2 style="margin:0;font-size:15px;font-weight:600">Light</h2><span class="t3" id="ledNow">—</span></div>
        <p class="ctl-desc">Colour, brightness and effect of the ring on the front of the miner.</p>
        <div class="device" id="dev" style="margin-bottom:14px"><div class="glow"></div><div class="unit"><div class="ring"></div></div><div class="cap" id="devCap"></div></div>
        <div class="ctl-field"><div class="lab">Colour <span id="hexLab" class="mono"></span></div>
          <div class="chips" id="chips">${PRESETS.map(([n, h]) => `<button class="chip-c" data-hex="${h}" title="${n}" aria-label="${n}" style="--sw:${h}"></button>`).join("")}<label class="custom-c" id="customC" title="Custom colour"><input type="color" id="cPick" aria-label="Custom colour"></label></div></div>
        <div class="ctl-field"><div class="lab">Brightness <span class="num" id="brVal">100%</span></div>
          <div class="slider">${ic("lightbulb", "sm")}<input type="range" id="br" min="0" max="100" value="100" aria-label="Brightness"></div></div>
        <div class="ctl-field"><div class="lab">Effect</div>
          <div class="seg full" id="fxSeg">${Object.entries(MODE).map(([k, v]) => `<button data-m="${k}">${v}</button>`).join("")}</div></div>
        <div class="apply-bar"><span class="t3" id="ledDirty">No changes</span><button class="btn ghost" id="ledReset" disabled>Reset</button><button class="btn" id="ledApply" disabled>Apply</button></div>
        <div class="status-line" id="ledMsg"></div>
      </section>
      <section class="panel panel-pad adv-ctl" id="advCtl" hidden>
        <div class="ctl-head"><h2 style="margin:0;font-size:15px;font-weight:600">Advanced miner controls</h2><span class="pill warn">Confirm + password</span></div>
        <p class="ctl-desc">Edit a pool slot or reboot the miner. Turned on in Settings.</p>
        <div class="seg full" id="advPool"><button data-n="0">Pool 1</button><button data-n="1">Pool 2</button><button data-n="2">Pool 3</button></div>
        <div class="ctl-field" style="margin-top:12px"><div class="lab">Pool URL</div><input class="input mono" id="advURL" placeholder="stratum+tcp://…" autocomplete="off" spellcheck="false"></div>
        <div class="ctl-field"><div class="lab">Worker / user</div><input class="input mono" id="advWorker" placeholder="Paste a new pool user only if changing it" autocomplete="off" spellcheck="false"></div>
        <div class="ctl-field"><div class="lab">Pool password</div><input class="input mono" id="advWPass" placeholder="x" autocomplete="off" spellcheck="false"></div>
        <div class="ctl-field"><div class="lab">Miner web login (optional)</div><div style="display:grid;grid-template-columns:1fr 1fr;gap:8px"><input class="input mono" id="advWebUser" placeholder="root" autocomplete="off"><input class="input mono" id="advWebPass" type="password" placeholder="miner web password" autocomplete="off"></div></div>
        <div class="apply-bar"><button class="btn danger" id="advReboot">Reboot miner</button><span class="grow"></span><button class="btn" id="advPoolGo">Save pool</button></div>
        <div class="status-line" id="advMsg"></div>
      </section>
    </div>`;
}
function wireControlsSheet() {
  const fseg = $("#fanSheetSeg");
  if (fseg) {
    seg(fseg);
    fseg.onclick = async (e) => {
      const b = e.target.closest("button"); if (!b || !S.can || !(S.liveFan && S.liveFan.supported)) return;
      const mode = b.dataset.m, cur = ((S.liveFan || {}).mode === "cooler") ? "cooler" : "auto";
      if (mode === cur) return;
      if (mode === "auto") {
        if (!await confirmDialog("Return the fan to automatic speed?", "The miner will choose the fan speed again.", "Back to Auto")) return;
        return sendFan("auto");
      }
      const n = clampFanPct($("#fanPct") ? $("#fanPct").value : ((S.liveFan || {}).percent || 50));
      if (!await confirmDialog(`Set a fixed fan speed of ${n}%?`, `The miner will hold ${n}% and will not speed the fan up on its own if the room gets hotter. The 95°C safety alarm still watches the hottest chip.`, `Set ${n}%`)) return;
      return sendFan("cooler", n);
    };
  }
  const sl = window.HWFanControl ? null : $("#fanPct");
  if (sl) {
    sl.oninput = () => {
      const n = clampFanPct(sl.value);
      sl.style.setProperty("--p", ((n - 40) / 60 * 100) + "%");
      const lab = $("#fanPctVal"); if (lab) lab.textContent = n + "%";
    };
  }
  const fb = window.HWFanControl ? null : $("#fanBack"); if (fb) fb.onclick = async () => { if (!S.can) return; if (!await confirmDialog("Return the fan to automatic speed?", "The miner will choose the fan speed again.", "Back to Auto")) return; return sendFan("auto"); };
  const fa = window.HWFanControl ? null : $("#fanApply");
  if (fa) {
    fa.onclick = async () => {
      if (!S.can) return;
      const n = clampFanPct($("#fanPct") ? $("#fanPct").value : 50);
      if (!await confirmDialog(`Set a fixed fan speed of ${n}%?`, FAN_NOTE, `Set ${n}%`)) return;
      return sendFan("cooler", n);
    };
  }
  if ($("#chips")) $("#chips").onclick = (e) => { const b = e.target.closest(".chip-c"); if (b) setLed({ color: b.dataset.hex }); };
  if ($("#cPick")) $("#cPick").oninput = (e) => setLed({ color: e.target.value });
  if ($("#br")) $("#br").oninput = (e) => setLed({ bright: +e.target.value });
  if ($("#fxSeg")) { seg($("#fxSeg")); $("#fxSeg").onclick = (e) => { const b = e.target.closest("button"); if (b) setLed({ mode: b.dataset.m }); }; }
  if ($("#ledReset")) $("#ledReset").onclick = () => { S.ctl.init = false; ctlFromMiner(); };
  if ($("#ledApply")) $("#ledApply").onclick = async () => {
    if (!S.can) return; const { mode, color, bright } = S.ctl;
    if (!await confirmDialog("Update the miner light?", `<span class="sw-i" style="background:${esc(color)}"></span><b style="color:var(--t1)">${MODE[mode]}</b> · <span class="mono">${esc(color)}</span> · ${bright}% brightness`, "Apply")) return;
    const pw = await askMinerPassword(); if (pw == null) return;
    const c = D().control || {}, body = { miner: S.miner.id, mode, color, brightness: bright, password: pw };
    if (Number.isInteger(c.led_temper)) body.temper = c.led_temper;
    send("/api/control/led", body, "Light updated", "#ledMsg", () => { S.ctl.dirty = false; ledUI(); DASH.updateControls(); });
  };
  if ($("#advPool")) seg($("#advPool"));
  wireAdvanced();
  if (!S.ctl.init) ctlFromMiner();
  ledUI();
}
function updateControlsSheet() {
  if (!$("#ctlCols")) return;
  const c = D().control || {}, remote = D().source === "remote";
  $("#ctlBanner").innerHTML = S.can ? "" : `<div class="banner">${ic(remote ? "lock" : "info")}<div><b>${remote ? "Read-only preview." : "Controls unavailable."}</b> ${remote ? `Controls are switched off here, so nothing on this page can change this miner.` : "This miner can't be controlled from here."}</div></div>`;
  const fanPanel = $("#fanPanel");
  if (fanPanel) {
    const fan = S.liveFan || {};
    fanPanel.hidden = window.HWFanControl ? true : (!fan.supported || isView());
    if (!fanPanel.hidden) {
      const mode = fan.mode === "cooler" ? "cooler" : "auto";
      const pct = clampFanPct(fan.percent || 50);
      if ($("#fanNow")) $("#fanNow").textContent = fanNowText();
      if ($("#fanSheetSeg")) segSet($("#fanSheetSeg"), "m", mode);
      if ($("#fanCooler")) $("#fanCooler").hidden = mode !== "cooler";
      const sl = $("#fanPct"), lab = $("#fanPctVal");
      if (sl && document.activeElement !== sl) { sl.value = pct; sl.style.setProperty("--p", ((pct - 40) / 60 * 100) + "%"); }
      if (lab && document.activeElement !== sl) lab.textContent = pct + "%";
    }
  }
  const adv = $("#advCtl");
  if (adv) {
    adv.hidden = !S.state.advanced_controls || isView();
    if (S.state.advanced_controls && !adv.dataset.ready) { fillAdvPool(0); adv.dataset.ready = "1"; }
  }
  $("#ctlCols").classList.toggle("ctl-locked", !S.can);
  $$("#ctlCols button, #ctlCols input").forEach(x => {
    x.disabled = !S.can || (x.id === "ledApply" && !S.ctl.dirty) || (x.id === "ledReset" && !S.ctl.dirty);
  });
  if ($("#ledNow")) $("#ledNow").innerHTML = c.led_mode ? `Currently ${c.led_hex ? `<span class="sw-i" style="background:${esc(c.led_hex)}"></span>` : ""}${esc(MODE[c.led_mode] || c.led_mode)}${isNum(c.led_brightness) ? " · " + c.led_brightness + "%" : ""}` : "—";
  ledUI();
  decorateSheetVO();
}

/* ---------------- Badges sheet ---------------- */
function buildBadgesSheet() {
  return `<div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px"><span class="t2" style="font-size:13px">Milestones &amp; streaks</span><span id="streak"></span></div>
    <div id="sumList" style="margin-bottom:12px"></div>
    <div class="badges" id="badgeList">${skList(90)}</div>`;
}
function updateBadgesSheet() {
  const el = $("#badgeList"); if (!el) return;
  const L = S.lot || {}, st = L.stats || {};
  const sm = (st.summaries || [])[0];
  if ($("#sumList")) {
    const td = st.today;
    const todayRecord = labeledRecordText(td);
    const todayHTML = td && td.date ? `<div class="sum" id="sumToday">${ic("calendar-clock", "sm t3")}<span title="${esc(todayRecord)}">${sumSegments(["<b>Today</b>", esc(todayRecord)])}</span></div>` : "";
    const previousParts = sm ? [
      `<b>${sm.kind === "weekly" ? "Last week" : "Yesterday"}</b>`,
      `${fmt(sm.avg_ths, 2)} TH/s avg`,
      `${fmt(sm.uptime_pct, 1)}% online`,
      esc(labeledRecordText(sm)),
      `${big(sm.hashes)} tickets`
    ] : [];
    if (sm && sm.blocks) previousParts.push(`<b style="color:var(--accent)">${sm.blocks} block!</b>`);
    const previousHTML = sm ? `<div class="sum" id="sumPrevious">${ic("calendar-clock", "sm t3")}<span>${sumSegments(previousParts)}</span></div>` : "";
    $("#sumList").innerHTML = todayHTML + previousHTML;
  }
  if ($("#streak")) $("#streak").innerHTML = st.streak_days ? `<span class="pill accent">${ic("flame", "sm")}${st.streak_days}-day streak</span>` : "";
  const bd = st.badges || [];
  el.innerHTML = bd.length ? bd.map(b => `<div class="bdg${b.earned ? " got" : ""}" title="${esc(b.desc)}"><div class="bdg-ic">${ic(b.icon || "award")}</div><div class="bdg-t"><b>${esc(b.title)}</b><span>${b.earned ? "Earned " + esc(new Date(b.earned * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric" })) : esc(b.hint || b.desc)}</span>${b.earned ? "" : `<div class="bdg-bar"><i style="width:${Math.round((b.progress || 0) * 100)}%"></i></div>`}</div></div>`).join("")
    : `<div class="empty sm">${ic("award")}<b>No badges yet</b><span>Keep mining to unlock share and uptime milestones.</span></div>`;
}

/* ---------------- DASH (v3.1 layout) ---------------- */
const DASH = {
  build: () => {
    const ms = (S.state && S.state.miners) || [];
    const curId = S.miner ? S.miner.id : "";
    return `
    <header class="top" id="topbar">
      <div class="brand"><img src="/assets/icons/icon-192.png" alt=""><div><b>${esc(APP)}</b>${TAG ? `<small>${esc(TAG)}</small>` : ""}</div></div>
      <div class="miners" id="minerBar">${ms.map(m => `<button class="mc ${m.id === curId ? "on" : ""}" data-m="${esc(m.id)}"><span class="dot warn"></span><span class="nm">${esc(m.name)}</span><span class="ip">${minerIP(m)}</span><span class="hr">—</span></button>`).join("")}</div>
      <div class="fleet" id="fleetBar" hidden></div>
      <div class="stat" id="hdrLive"><span class="dot warn"></span><span>Connecting…</span></div>
      <div class="acts">
        ${isView() || isUser() ? "" : `<button class="ib" data-sheet="share" title="Share my dashboard" aria-label="Share my dashboard">${v3ic("share")}<em class="rem-dot" id="remDot" style="display:none"></em></button>`}
        <button class="ib" data-sheet="alerts" title="Alerts" aria-label="Alerts">${v3ic("bell")}<em data-badge></em></button>
        <button class="ib" data-sheet="settings" title="Settings" aria-label="Settings">${v3ic("gear")}</button>
      </div>
    </header>
    <div class="app-banners empty" id="appBanners">
      <div id="celebrate"></div>
      ${S.state && S.state.wifi_no_password && !isView() ? `<div class="banner">${ic("shield-alert")}<div><b>Wi-Fi access is on without a password.</b> Anyone on your Wi-Fi can change this miner until you <a href="#/settings">set an admin password in Settings</a>.</div></div>` : ""}
      <div id="dashAlert" class="dash-alert" hidden></div>
      <div id="dashOffline" class="dash-offline" hidden></div>
    </div>
    <main class="main" id="view">
      <section class="card hero" style="--n:0">
        <div class="hero-top">
          <div>
            <div class="lab">${v3ic("zap")}<span id="heroLab">Hashrate · ${esc(S.miner ? S.miner.name : "")}</span></div>
            <div class="hv"><span id="hrLive" class="sk">0.000</span><span class="unit">TH/s</span><span class="delta" id="hrDelta" hidden></span></div>
            <div class="sub only-phone" id="hrSubPhone">—</div>
          </div>
          <div class="hero-side hide-phone">
            <div><span>5 min avg</span><b id="hr5m">—</b></div>
            <div><span>Since boot</span><b id="hrBoot">—</b></div>
            <div><span>Work speed</span><b id="hrWs">—</b></div>
          </div>
        </div>
        <div class="hero-tools">
          <div class="legend"><span><i style="background:#f5a524"></i>Live (chip-reported)</span><span><i class="dash"></i>5m avg</span></div>
          <div class="seg sm" id="rangeSeg">${[[3600, "1H"], [21600, "6H"], [86400, "24H"]].map(([r, l]) => `<button data-r="${r}" class="${S.range === r ? "on" : ""}">${l}</button>`).join("")}</div>
        </div>
        <div class="chart" id="heroChart"></div>
      </section>

      <section class="vitals lc-vitals" style="--n:1" aria-label="Vitals">
        <article class="tile"><div class="tl"><span class="lab">${v3ic("thermo")}Temperature</span></div><div class="val"><span id="vTmp" class="sk">0</span><span class="unit">°C</span></div><div class="sub" id="vTmpS">—</div></article>
        <article class="tile"><div class="tl"><span class="lab">${v3ic("plug")}Power</span></div><div class="val"><span id="vPow" class="sk">0</span><span class="unit">W</span></div><div class="sub" id="vPowS">—</div></article>
        <article class="tile"><div class="tl"><span class="lab">${v3ic("leaf")}Efficiency</span></div><div class="val"><span id="vEff" class="sk">0.0</span><span class="unit">J/TH</span></div><div class="sub" id="vEffS">—</div></article>
        <article class="tile"><div class="tl"><span class="lab">${v3ic("fan")}Fan</span></div><div class="val"><span id="vFan" class="sk">0</span><span class="unit">RPM</span></div><div class="sub" id="vFanS">—</div></article>
        <article class="tile"><div class="tl"><span class="lab">${v3ic("clock")}Uptime</span></div><div class="val"><span id="vUp" class="sk">0m</span></div><div class="sub" id="vUpS">—</div></article>
      </section>

      <section class="card mining" id="secMining" style="--n:2">
        <div class="ch"><h2>${v3ic("box")}Mining</h2><div class="r"><span class="hide-phone" id="mineFresh"></span><span id="mineLive"></span></div></div>
        <div class="time" id="mineTime"></div>
        <div class="mbody">
          <div class="guess">
            <div class="lab">${v3ic("zap")}Guesses this round</div>
            <div class="gv"><span id="guessN">—</span><span class="unit" id="guessU"></span></div>
            <div class="sub mono gx" id="guessX">—</div>
            <div class="sub" id="guessSub">hashes tried since the last network block</div>
          </div>
          <div class="mstats lc-mstats" id="mineStats">
            <div class="lc-ms"><span>Block height</span><b>—</b><small>current network block</small></div>
            <div class="lc-ms lc-pd" tabindex="0" title="${esc(LC_POOL_DIFF_TIP)}" aria-label="${esc(LC_POOL_DIFF_TIP)}"><span>Pool difficulty<i class="lc-info" aria-hidden="true">i</i></span><b>—</b><small>minimum per share</small></div>
          </div>
        </div>
        <div class="today"><span class="sub" id="mineToday">—</span><div id="mineMiles"></div></div>
      </section>

      <section class="card lotto" id="secLotto" style="--n:3">
        <div class="ch"><h2>${v3ic("ticket")}Lottery</h2><div class="r"><span id="lotMeta"></span><span id="lotLive"></span>${opt("badges") ? `<button class="lnk" data-sheet="badges">Badges ${v3ic("chev")}</button>` : ""}</div></div>
        <div class="meter" id="lotMeter"></div>
        <div class="lgrid" id="lotGrid"></div>
        <div class="lsub lc-best only-desk" id="lotSubDesk">
          <div><h3>Best shares <span id="lotBestN">top 3</span></h3><div id="lotBestDesk"></div></div>
        </div>
      </section>

      <section class="card feed lc-feed only-phone" style="--n:4">
        <div class="ch"><h2>${v3ic("target")}Best shares</h2></div>
        <div class="cols2">
          <div><h3>Best shares <span>top 3</span></h3><div id="feedBest"></div><div id="feedMiles"></div></div>
        </div>
      </section>

      <section class="card therm" id="secTemps" style="--n:5">
        <div class="ch"><h2>${v3ic("thermo")}Thermals</h2><div class="r"><span class="legend" id="thermLegend"></span></div></div>
        <div class="tbody">
          <div class="cwrap" id="chipWrap"></div>
        </div>
        <div class="tfoot" id="thermFoot"></div>
      </section>

      <section class="card ps" id="secPools" style="--n:6">
        <div class="ch"><h2>${v3ic("share")}Pool &amp; shares</h2><div class="r" id="psAlive"></div></div>
        <div class="shstrip" id="psStrip"></div>
        <div id="lcHealth" class="lc-health off" tabindex="0"><i></i><span>Share health · waiting for pool data</span></div>
        <div class="pbody">
          <div class="plx" id="psPools"></div>
          <div class="kv kfoot lc-kfoot" id="psFoot"></div>
        </div>
      </section>

      <section class="card ctl" id="secControls" style="--n:7">
        <div class="ch"><h2>${v3ic("gear")}Controls</h2><div class="r"><span class="cf hide-phone">${v3ic("lock")}Confirms first</span><button class="lnk hide-phone" data-sheet="raw">All miner fields ${v3ic("chev")}</button>${isView() ? "" : `<button class="lnk only-phone" data-sheet="controls">More ${v3ic("chev")}</button>`}</div></div>
        <div class="crow"><div class="cl"><b>Work speed</b><span id="ctlWsNow">—</span></div><div class="seg full" id="wsSeg"><button data-l="low">Low</button><button data-l="medium">Medium</button><button data-l="high">High</button></div></div>
        <div class="crow" id="ctlFanRow"><div class="cl"><b>Fan</b><span id="ctlFanNow">—</span></div><div class="seg full" id="fanSeg"><button data-m="auto">Auto</button><button data-m="cooler">Cooler</button></div></div>
        <div id="fanCooler" class="fan-cooler" hidden>
          <div class="ctl-field"><div class="lab">Fixed speed <span class="num" id="fanPctVal">50%</span></div>
            <div class="slider">${ic("fan", "sm")}<input type="range" id="fanPct" min="40" max="100" value="50" aria-label="Fan speed percent"></div></div>
          <div class="apply-bar"><button class="btn ghost" id="fanBack">Back to Auto</button><span class="grow"></span><button class="btn" id="fanApply">Apply fan</button></div>
        </div>
        <div class="status-line" id="fanMsg"></div>
        <div class="crow light" id="ctlLightRow"><div class="cl"><b>Light${isView() ? "" : ` <button class="light-btn" data-sheet="controls">Edit ${v3ic("chev")}</button>`}</b><span id="ctlLedNow">—</span></div>
          <div class="led"><div class="lamp" id="ctlLamp" style="--lc:#ff6a00" title="Open light controls"><i></i></div>
            <div class="sw" id="ctlSw">${V3_SWATCHES.map(c => `<button data-c="${c}" style="--c:${c}" aria-label="Light colour ${c}"></button>`).join("")}</div>
            <div class="bri" id="ctlBri" title="Open light controls"><i style="width:80%"></i><em style="left:80%"></em></div></div>
        </div>
        <div class="autos" id="ctlAutos"><span class="al">Automations</span><span class="au"><i></i>Schedule <b>Off</b></span><span class="au"><i></i>Failover <b>Off</b></span><span class="au"><i></i>Light effects <b>Off</b></span></div>
        <div class="devmini hide-phone" id="ctlDev"><span>—</span></div>
      </section>

      <section class="card dev only-phone" style="--n:8">
        <div class="ch"><h2>${v3ic("box")}Device</h2><div class="r mono" id="devIp">—</div></div>
        <div class="kv" id="devKv"></div>
        <button class="rawbtn" data-sheet="raw">${v3ic("table")}All miner fields<span id="devRawCount">—</span>${v3ic("chev")}</button>
      </section>
    </main>`;
  },

  wire: () => {
    const mb = $("#minerBar");
    if (mb) mb.onclick = (e) => {
      const b = e.target.closest(".mc"); if (!b) return;
      const id = b.dataset.m;
      if (S.miner && id === S.miner.id) return;
      localStorage.setItem("hw_miner", id);
      const m = $("#view"); if (m) m.classList.add("swap");
      boot();
    };
    const rseg = $("#rangeSeg");
    if (rseg) rseg.onclick = (e) => {
      const b = e.target.closest("button"); if (!b) return;
      S.range = +b.dataset.r;
      $$("#rangeSeg button").forEach(x => x.classList.toggle("on", x === b));
      const hc = $("#heroChart"); if (hc) { delete hc.dataset.drawn; v3HeroChart(hc); }
      DASH.updateVitals();
    };
    $("#app").addEventListener("click", (e) => {
      const b = e.target.closest("[data-sheet]");
      if (b) { location.hash = "#/" + b.dataset.sheet; }
    });
    const ws = $("#wsSeg");
    if (ws) ws.onclick = async (e) => {
      const b = e.target.closest("button"); if (!b || !S.can) return;
      const l = b.dataset.l, cur = (D().control || {}).work_name;
      if (l === cur) return;
      if (!await confirmDialog(`Set work speed to ${LEVEL[l]}?`, `From ${cur ? LEVEL[cur] || cur : "the current setting"} to <b style="color:var(--t1)">${LEVEL[l]}</b>. Hashrate, power use, heat and fan noise will change. The miner may take a minute to settle.`, `Set ${LEVEL[l]}`)) return;
      const pw = await askMinerPassword(); if (pw == null) return;
      send("/api/control/workmode", { miner: S.miner.id, mode: l, password: pw }, `Work speed set to ${LEVEL[l]}`, null);
    };
    const fseg = window.HWFanControl ? null : $("#fanSeg");
    if (fseg) fseg.onclick = async (e) => {
      const b = e.target.closest("button"); if (!b || !S.can || !(S.liveFan && S.liveFan.supported)) return;
      const mode = b.dataset.m, cur = ((S.liveFan || {}).mode === "cooler") ? "cooler" : "auto";
      if (mode === cur) return;
      if (mode === "auto") {
        if (!await confirmDialog("Return the fan to automatic speed?", "The miner will choose the fan speed again.", "Back to Auto")) return;
        return sendFan("auto");
      }
      const n = clampFanPct((S.liveFan || {}).percent || 50);
      if (!await confirmDialog(`Set a fixed fan speed of ${n}%?`, FAN_NOTE, `Set ${n}%`)) return;
      return sendFan("cooler", n);
    };
    const swEl = $("#ctlSw");
    if (swEl) swEl.onclick = (e) => {
      const b = e.target.closest("button"); if (!b || isView()) return;
      if (!S.ctl.init) ctlFromMiner();
      S.ctl.color = b.dataset.c; S.ctl.dirty = true;
      location.hash = "#/controls";
    };
    const lamp = $("#ctlLamp"); if (lamp) lamp.onclick = () => { if (!isView()) location.hash = "#/controls"; };
    const bri = $("#ctlBri"); if (bri) bri.onclick = () => { if (!isView()) location.hash = "#/controls"; };
    renderFanControl();
    MINING.wire();
    DASH.updateTop();
  },

  updateTop: () => {
    const ms = (S.state && S.state.miners) || [];
    const curId = S.miner ? S.miner.id : "";
    const f = S.fleet;
    const byId = {};
    if (f && f.miners) f.miners.forEach(x => { byId[x.id] = x; });
    const mb = $("#minerBar");
    if (mb) {
      const key = ms.map(m => m.id).join(",");
      if (mb.dataset.ids !== key) {
        mb.dataset.ids = key;
        mb.innerHTML = ms.map(m => `<button class="mc" data-m="${esc(m.id)}"><span class="dot warn"></span><span class="nm">${esc(m.name)}</span><span class="ip">${minerIP(m)}</span><span class="hr">—</span></button>`).join("");
      }
      ms.forEach(m => {
        const btn = mb.querySelector(`.mc[data-m="${CSS.escape(m.id)}"]`);
        if (!btn) return;
        const fm = byId[m.id];
        let dotCls = "warn", hrHTML = "—";
        if (fm) {
          dotCls = fm.online ? "" : "bad";
          if (fm.online && isNum(fm.ths)) hrHTML = `${Number(fm.ths).toFixed(2)}<small>TH/s</small>`;
        } else if (m.id === curId && S.data) {
          dotCls = S.data.ok ? "" : "bad";
          const hv = heroVal();
          if (S.data.ok && isNum(hv)) hrHTML = `${hv.toFixed(2)}<small>TH/s</small>`;
        }
        btn.classList.toggle("on", m.id === curId);
        const dot = btn.querySelector(".dot");
        if (dot) dot.className = "dot" + (dotCls ? " " + dotCls : "");
        const nm = btn.querySelector(".nm");
        if (nm && nm.textContent !== m.name) nm.textContent = m.name;
        const hr = btn.querySelector(".hr");
        if (hr && hr.innerHTML !== hrHTML) hr.innerHTML = hrHTML;
      });
    }
    const fb = $("#fleetBar");
    if (fb) {
      if (f && f.total > 0) {
        fb.hidden = false;
        const ths = isNum(f.total_ths) ? Number(f.total_ths).toFixed(2) : "—";
        const wBit = isNum(f.total_w) ? `<span class="sep"></span><div class="f"><b>${Math.round(f.total_w)}</b> W</div>` : "";
        const html = `<div class="f">Fleet <b>${ths}</b> TH/s</div>${wBit}<span class="sep"></span><div class="f"><b>${f.online}</b> of ${f.total} online</div>`;
        if (fb.innerHTML !== html) fb.innerHTML = html;
      } else {
        fb.hidden = true;
      }
    }
  },

  updateVitals: () => {
    const d = D(), off = !d || d.ok === false;
    const t = d.temps || {}, p = d.power || {}, fn = d.fan || {}, u = d.uptime || {}, hr = heroVal();
    const eff = isNum(p.watts) && isNum(hr) && hr > 0 ? p.watts / hr : null;
    const ghw = isNum(p.watts) && p.watts > 0 && isNum(hr) ? (hr * 1000) / p.watts : null;
    const secs = S.range || 3600;
    const setV = (id, v) => { const e = unsk($("#" + id)); if (e) e.textContent = v; };

    setV("vTmp", off ? "—" : isNum(t.max) ? fmt(t.max, 0) : "—");
    if ($("#vTmpS")) $("#vTmpS").innerHTML = off ? "—" : `avg <b>${isNum(t.avg) ? fmt(t.avg, 0) + "°" : "—"}</b> · target <b>${Math.round(tgtOf())}°</b>`;

    setV("vPow", off ? "—" : isNum(p.watts) ? fmt(p.watts, 0) : "—");
    if ($("#vPowS")) $("#vPowS").innerHTML = off ? "—" : `<span class="mw-power-part"><b>${isNum(p.voltage_v) ? '<span class="mw-voltage-full">' + fmt(p.voltage_v, 2) + ' V</span><span class="mw-voltage-short">' + fmt(p.voltage_v, 0) + ' V</span>' : "—"}</b></span> <span class="mw-power-part">· MPO ${isNum(p.mpo_w) ? fmt(p.mpo_w, 0) + " W" : "—"}</span>`;
    if ($("#vPowS")) $("#vPowS").title = off ? "" : (isNum(p.voltage_v) ? fmt(p.voltage_v, 2) + " V" : "—") + " · MPO " + (isNum(p.mpo_w) ? fmt(p.mpo_w, 0) + " W" : "—");

    setV("vEff", off ? "—" : isNum(eff) ? fmt(eff, 1) : "—");
    if ($("#vEffS")) $("#vEffS").innerHTML = off ? "—" : `<b>${isNum(ghw) ? fmt(ghw, 1) : "—"}</b> GH/W`;

    setV("vFan", off ? "—" : isNum(fn.rpm) ? fmt(fn.rpm, 0) : "—");
    const fanMode = (S.liveFan && S.liveFan.mode === "cooler") ? "Cooler" : "Auto";
    if ($("#vFanS")) $("#vFanS").innerHTML = off ? "—" : `<b>${isNum(fn.percent) ? fmt(fn.percent, 0) + "%" : "—"}</b> · ${fanMode}`;

    setV("vUp", off ? "—" : mwUptime(u));
    const sinceUnix = u.seconds ? Math.round(Date.now() / 1000 - u.seconds) : 0;
    if ($("#vUpS")) {
      if (off || !sinceUnix) $("#vUpS").textContent = "—";
      else {
        const full = "since " + absTime(sinceUnix);
        const short = "since " + new Date(sinceUnix * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric" });
        $("#vUpS").innerHTML = '<span class="mw-full">' + esc(full) + '</span><span class="mw-short">' + esc(short) + '</span>';
      }
    }
  },

  updateThermals: () => {
    const d = D(), off = !d || d.ok === false;
    const t = d.temps || {}, fn = d.fan || {};
    if ($("#thermLegend")) {
      $("#thermLegend").innerHTML = `<span><i style="background:#f08a3c"></i>Max ${!off && isNum(t.max) ? fmt(t.max, 0) + "°" : "—"}</span><span><i style="background:#d4a24a"></i>Avg ${!off && isNum(t.avg) ? fmt(t.avg, 0) + "°" : "—"}</span><span><i style="background:#6fb3d9"></i>Board ${!off && isNum(t.ambient) ? fmt(t.ambient, 0) + "°" : "—"}</span>`;
    }
    const cw = $("#chipWrap");
    if (cw) {
      const temps = !off && d.chips && Array.isArray(d.chips.temps) ? d.chips.temps.filter(isNum).map(Number) : [];
      if (!temps.length) {
        cw.innerHTML = `<div class="chead"><span>Chips</span><span>—</span></div><div class="v3-empty">${off ? "—" : "No per-chip data in this reply."}</div>`;
      } else {
        const cmin = Math.min(...temps), cmax = Math.max(...temps);
        const cavg = temps.reduce((a, b) => a + b, 0) / temps.length;
        const hot = temps.indexOf(cmax);
        const bLo = cmin - 3, bHi = Math.max(cmax + 3, cmin + 9);
        const tgt = tgtOf();
        const barCol = (v) => {
          if (v >= tgt) return "#e5484d";
          const f = Math.max(0, Math.min(1, (v - cmin) / Math.max(1, cmax - cmin)));
          const a = [122, 138, 160], b = [224, 160, 84];
          return `rgb(${a.map((x, i) => Math.round(x + (b[i] - x) * f)).join(",")})`;
        };
        const bars = temps.map((v, i) => `<div class="cb${i === hot ? " hot" : ""}${i === hot && v >= tgt ? " over" : ""}"><div class="cbt">${i === hot ? '<i class="hd"></i>' : ""}<b style="height:${(34 + ((v - bLo) / (bHi - bLo)) * 62).toFixed(1)}%;background:${barCol(v)}"></b></div><span class="cv">${Math.round(v)}</span><span class="ci">${i + 1}</span></div>`).join("");
        const previousLegend = cw.querySelector("#lrHeatLegend");
        const restoreLegendFocus = !!previousLegend && previousLegend.contains(document.activeElement);
        cw.innerHTML = `<div class="chead"><span>Chips</span><span>hottest · chip ${hot + 1}</span></div><div class="cbars" style="grid-template-columns:repeat(${temps.length},minmax(0,1fr))">${bars}</div><div class="csum"><span>Min <b>${Math.round(cmin)}°</b></span><span>Avg <b>${cavg.toFixed(1)}°</b></span><span>Max <b>${Math.round(cmax)}°</b></span><span>Spread <b>${Math.round(cmax - cmin)}°</b></span></div>`;
        if (previousLegend) {
          cw.querySelector(".cbars").after(previousLegend);
          if (restoreLegendFocus) {
            const info = previousLegend.querySelector("#lrHeatInfo");
            if (info) info.focus({ preventScroll: true });
          }
        }
      }
    }
    if ($("#thermFoot")) {
      const fanTxt = !off && isNum(fn.rpm) ? `${fmt(fn.rpm, 0)} RPM${isNum(fn.percent) ? ` <em>${fmt(fn.percent, 0)}%</em>` : ""}` : "—";
      $("#thermFoot").innerHTML = `<span>Target<b>${off ? "—" : Math.round(tgtOf()) + "°"}</b></span><span>Board<b>${!off && isNum(t.ambient) ? fmt(t.ambient, 0) + "°" : "—"}</b></span><span>Outlet<b>${!off && isNum(t.outlet) ? fmt(t.outlet, 0) + "°" : "—"}</b></span><span>Fan<b>${fanTxt}</b></span>`;
    }
  },

  updatePools: () => {
    const d = D(), off = !d || d.ok === false;
    const sh = d.shares || {}, ps = d.pools || [], er = d.errors || {};
    const alive = ps.filter(p => (p.status || "").toLowerCase() === "alive").length;
    if ($("#psAlive")) {
      $("#psAlive").innerHTML = ps.length ? v3pill(`${alive} of ${ps.length} alive`, alive === ps.length ? "good" : alive > 0 ? "amber" : "bad") : "";
    }
    const acc = isNum(sh.accepted) ? +sh.accepted : 0;
    const rej = isNum(sh.rejected) ? +sh.rejected : 0;
    const stl = isNum(sh.stale) ? +sh.stale : 0;
    const tot = acc + rej + stl;
    const accPct = tot > 0 ? (acc / tot * 100) : 0;
    const stlPct = tot > 0 ? (stl / tot * 100) : 0;
    const rejPct = tot > 0 ? (rej / tot * 100) : 0;
    if ($("#psStrip")) {
      $("#psStrip").innerHTML = `<div class="sh-top"><span class="val">${off ? "—" : fmt(acc)}</span><span class="sub">accepted</span><span class="pct">${off || !tot ? "—" : accPct.toFixed(2) + "%"}</span></div>
        <div class="shbar"><div class="bar">${tot > 0 ? `<i style="width:${accPct.toFixed(2)}%;background:#3ccf8e"></i>${stl > 0 ? `<i style="width:${Math.max(0.6, stlPct).toFixed(2)}%;background:#d4a24a"></i>` : ""}${rej > 0 ? `<i style="width:${Math.max(0.6, rejPct).toFixed(2)}%;background:#f06363"></i>` : ""}` : ""}</div>
          <div class="bl"><span><i style="background:#3ccf8e"></i>Accepted</span>${mwLegendCount("#d4a24a", "Stale", stl)}${mwLegendCount("#f06363", "Rejected", rej)}</div></div>`;
    }
    lcHealthLine(off);
    if ($("#psPools")) {
      const rows = ps.slice(0, 3).map((p, i) => {
        const isAct = !!p.stratum_active;
        const aliveP = (p.status || "").toLowerCase() === "alive";
        const stTxt = isAct ? "Active" : aliveP ? "Standby" : (p.status || "Down");
        const stCls = isAct ? "amber" : aliveP ? "" : "bad";
        const wk = workerLabel(p.user, i + 1);
        const rejStl = isNum(p.rejected) || isNum(p.stale) ? `${fmt(p.rejected || 0)} · ${fmt(p.stale || 0)}` : "— · —";
        return `<div class="pool ${isAct ? "act" : ""}"><span class="pn">${i + 1}</span>${mwPoolRowHTML(p, wk)}<span class="c">${isNum(p.accepted) ? fmt(p.accepted) : "—"}</span><span class="c rej">${rejStl}</span>${v3pill(stTxt, stCls)}</div>`;
      }).join("");
      $("#psPools").innerHTML = `<div class="pool hd"><span></span><span>Pool · worker</span><span class="c">Accepted</span><span class="c rej">Rej · stale</span><span></span></div>${rows || '<div class="v3-empty">No pools reported.</div>'}`;
    }
    if ($("#psFoot")) {
      const lastU = MINING.lastShareUnix();
      const fo = S.feat && S.feat.opts && S.feat.opts.failover && S.feat.opts.failover.on ? "On" : "Off";
      $("#psFoot").innerHTML = `
        <div><span>Hardware errors</span><b>${off ? "—" : fmt(sh.hw_errors)}</b></div>
        <div><span>Chip error rate</span><b>${off || !isNum(sh.dh_pct) ? "—" : fmt(sh.dh_pct, 3) + "%"}</b></div>
        <div><span>Pool ping</span><b>${!off && isNum(er.ping_ms) ? fmt(er.ping_ms, 0) + " ms" : "—"}</b></div>
        <div><span>Last share</span><b>${lastU ? MINING.agoText(lastU) : "—"}</b></div>
        <div><span>Blocks found</span><b>${off ? "—" : fmt(sh.found_blocks || 0)}</b></div>
        <div><span>Failover</span><b>${fo}</b></div>`;
    }
  },

  updateControls: () => {
    const d = D(), c = d.control || {}, fn = d.fan || {}, id = d.identity || {}, u = d.uptime || {}, er = d.errors || {};
    const ctlCard = $("#secControls");
    if (ctlCard) ctlCard.classList.toggle("ctl-locked", !S.can || isView());
    const wsName = c.work_name ? (LEVEL[c.work_name] || cap(c.work_name)) : "—";
    if ($("#ctlWsNow")) $("#ctlWsNow").textContent = c.work_name ? "Currently " + wsName : "—";
    $$("#wsSeg button").forEach(b => { b.classList.toggle("on", b.dataset.l === c.work_name); b.disabled = !S.can || isView(); });

    const fanRow = window.HWFanControl ? null : $("#ctlFanRow");
    if (fanRow) {
      fanRow.hidden = isView();
      // Fan control not supported by this miner: keep the row, but read-only.
      const fanUnsupported = !(S.liveFan && S.liveFan.supported);
      fanRow.classList.toggle("fan-ro", fanUnsupported);
      const coolerBox = $("#fanCooler");
      if (coolerBox && (fanRow.hidden || fanUnsupported)) coolerBox.hidden = true;
      const mode = (S.liveFan && S.liveFan.mode === "cooler") ? "cooler" : "auto";
      const rpmTxt = isNum(fn.rpm) ? fmt(fn.rpm, 0) + " RPM · " : "";
      const fanNow = $("#ctlFanNow");
      if (fanNow) fanNow.textContent = fanUnsupported ? rpmTxt + "Not supported" : rpmTxt + (mode === "cooler" ? "Cooler" : "Auto");
      const fanSeg = $("#fanSeg");
      if (fanSeg) {
        if (fanUnsupported) fanSeg.setAttribute("aria-disabled", "true"); else fanSeg.removeAttribute("aria-disabled");
      }
      $$("#fanSeg button").forEach(b => {
        b.classList.toggle("on", b.dataset.m === mode);
        b.disabled = fanUnsupported || !S.can || isView();
        if (fanUnsupported) { b.tabIndex = -1; b.setAttribute("aria-disabled", "true"); }
        else { b.removeAttribute("tabindex"); b.removeAttribute("aria-disabled"); }
      });
    }

    const modeName = c.led_mode ? (MODE[c.led_mode] || cap(c.led_mode)) : "—";
    const bri = isNum(c.led_brightness) ? Math.max(0, Math.min(100, +c.led_brightness)) : 0;
    const hex = (c.led_hex || "#ff6a00").toLowerCase();
    if ($("#ctlLedNow")) $("#ctlLedNow").textContent = c.led_mode ? `${modeName}${isNum(c.led_brightness) ? " · " + bri + "%" : ""}` : "—";
    if ($("#ctlLamp")) $("#ctlLamp").style.setProperty("--lc", hex);
    $$("#ctlSw button").forEach(b => b.classList.toggle("on", b.dataset.c.toLowerCase() === hex));
    const briEl = $("#ctlBri");
    if (briEl) {
      const bar = briEl.querySelector("i"), knob = briEl.querySelector("em");
      if (bar) bar.style.width = bri + "%";
      if (knob) knob.style.left = bri + "%";
    }

    const mdl = modelName(id.product, id.model) || "Avalon Miner";
    const chipsN = id.chips || (d.chips && d.chips.temps ? d.chips.temps.length : 0);
    const mdlFull = chipsN ? `${mdl} · ${chipsN} chips` : mdl;
    const nf = (er.net_fail || []).filter(x => x && x.unix);
    const lastDrop = nf.length ? nf[nf.length - 1].unix : 0;
    const dropTxt = lastDrop ? `${absTime(lastDrop)} · ${rel(lastDrop)}` : "None";
    if ($("#ctlDev")) {
      $("#ctlDev").innerHTML = `<span class="dm-l">${esc(mdlFull)}</span><span class="mono fwx">${esc(id.firmware || "—")}</span><span class="drx">Drops <b>${esc(dropTxt)}</b></span>`;
    }
    if ($("#devIp")) showMinerAddress($("#devIp"), isUser() && S.miner && !S.miner.mine);
    if ($("#devKv")) {
      $("#devKv").innerHTML = `
        <div><span>Model</span><b>${esc(mdlFull)}</b></div>
        <div><span>Firmware</span><b class="mono">${esc(id.firmware || "—")}</b></div>
        <div><span>Work speed</span><b>${esc(wsName)}</b></div>
        <div><span>Light</span><b>${c.led_mode ? `${esc(modeName)}${isNum(c.led_brightness) ? " · " + bri + "%" : ""}` : "—"}</b></div>
        <div><span>Uptime</span><b>${esc(u.human || "—")}</b></div>
        <div><span>Network drops</span><b>${esc(dropTxt)}</b></div>`;
    }
    if ($("#devRawCount")) {
      const cnt = Object.keys(d.mm_fields || {}).length;
      $("#devRawCount").textContent = cnt ? `${cnt} fields` : "—";
    }
    if (S.route === "controls") updateControlsSheet();
    if (S.route === "raw") VIEWS.raw.update();
    decorateVO();
    renderFanControl();
  },

  drawCharts: () => {
    requestAnimationFrame(() => {
      v3HeroChart($("#heroChart"));
    });
  },

  update: (first) => {
    if (!$("#app")) return;
    const d = D(), off = !d || d.ok === false;
    const hr = d.hashrate || {}, hv = heroVal(), c = d.control || {};
    const wsName = c.work_name ? (LEVEL[c.work_name] || cap(c.work_name)) : "—";

    if ($("#heroLab")) $("#heroLab").textContent = "Hashrate · " + minerTitle();
    const hrEl = unsk($("#hrLive"));
    if (hrEl) hrEl.textContent = off || !isNum(hv) ? "—" : hv.toFixed(3);

    const tr = off ? { html: "", dir: "wait" } : trend1h(hv, h => h.hhero || h.h5m);
    const dl = $("#hrDelta");
    if (dl) {
      if (tr && tr.dir && tr.dir !== "wait" && tr.dir !== "flat" && isNum(tr.p)) {
        dl.hidden = false;
        dl.className = "delta " + (tr.p >= 0 ? "up" : "dn");
        dl.textContent = `${tr.p >= 0 ? "↑" : "↓"} ${Math.abs(tr.p).toFixed(1)}%`;
      } else {
        dl.hidden = true;
      }
    }
    if ($("#hr5m")) $("#hr5m").textContent = off || !isNum(hr.ths_5m) ? "—" : Number(hr.ths_5m).toFixed(3);
    if ($("#hrBoot")) $("#hrBoot").textContent = off || !isNum(hr.ths_avg) ? "—" : Number(hr.ths_avg).toFixed(3);
    if ($("#hrWs")) $("#hrWs").textContent = off ? "—" : wsName;
    if ($("#hrSubPhone")) {
      $("#hrSubPhone").innerHTML = off ? "Miner offline" : `5m avg <b>${isNum(hr.ths_5m) ? Number(hr.ths_5m).toFixed(3) : "—"}</b> · boot <b>${isNum(hr.ths_avg) ? Number(hr.ths_avg).toFixed(3) : "—"}</b> · ${esc(wsName)}`;
    }

    renderAlert();
    renderOffline();
    const ban = $("#appBanners");
    if (ban) {
      const hasVisible = [...ban.children].some(ch => !ch.hidden && ch.innerHTML.trim() !== "");
      ban.classList.toggle("empty", !hasVisible);
    }

    DASH.updateTop();
    DASH.updateVitals();
    DASH.updateThermals();
    DASH.updatePools();
    DASH.updateControls();
    MINING.update();
    autoCard();
  },
};

/* ---------------- mining view ---------------- */
const MINING = {
  _seenH: 0,
  _seenAcc: null,
  _seenBest: 0,
  _ready: false,
  _raceKey: "",
  _tipH: 0,
  _raf: 0,
  _toastT: 0,
  wire() { this.armGuess(); },
  stop() {
    this._seenH = 0; this._seenAcc = null; this._seenBest = 0; this._ready = false; this._raceKey = ""; this._tipH = 0;
    if (this._raf) { cancelAnimationFrame(this._raf); this._raf = 0; }
    if (this._toastT) { clearTimeout(this._toastT); this._toastT = 0; }
  },
  armGuess() {
    if (this._raf) cancelAnimationFrame(this._raf);
    const tick = () => { this._raf = requestAnimationFrame(tick); this.paintGuess(); };
    this._raf = requestAnimationFrame(tick);
  },
  netInfo() { return (S.net || (S.lot && S.lot.net) || {}); },
  netDiff() { const L = S.lot; return L && isNum(L.difficulty) && L.difficulty > 0 ? +L.difficulty : 0; },
  netOn() { const n = this.netInfo(); return !!(n.network_on && (this.netDiff() > 0 || n.tip_height || (n.blocks && n.blocks.length))); },
  netBlocks() {
    const n = this.netInfo(), L = S.lot || {};
    return (n.blocks && n.blocks.length) ? n.blocks : (L.blocks || []);
  },
  tipMeta() {
    const n = this.netInfo(), L = S.lot || {}, blocks = this.netBlocks();
    let height = n.tip_height || L.tip_height || 0, time = n.tip_time || 0;
    if ((!height || !time) && blocks.length) {
      let tip = blocks[0];
      for (let i = 1; i < blocks.length; i++) if ((blocks[i].height || 0) > (tip.height || 0)) tip = blocks[i];
      if (!height) height = tip.height || 0;
      if (!time) time = tip.time || 0;
    }
    return { height: +height || 0, time: +time || 0 };
  },
  best() {
    const sh = (D() || {}).shares || {};
    const miner = isNum(sh.best_share) ? +sh.best_share : 0;
    const stored = S.mining && isNum(S.mining.best_share) ? +S.mining.best_share : 0;
    const o = S.lot && S.lot.odds;
    const lottery = o && isNum(o.best_share) ? +o.best_share : 0;
    let b = miner;
    if (stored > b) b = stored;
    if (lottery > b) b = lottery;
    return b > 0 ? b : 0;
  },
  bestToday() {
    const st = S.lot && S.lot.stats, d = st && st.today;
    const v = d && !d.no_new_record && isNum(d.best_share) ? +d.best_share : 0;
    return v > 0 ? v : 0;
  },
  agoText(unix) {
    if (!unix) return "—";
    return `<span data-rel="${unix}">${rel(unix)}</span>`;
  },
  freshBit(label, unix, staleAfter, extra) {
    if (!unix) return `<span class="fresh-bit dim">${esc(label)} —</span>`;
    const age = Date.now() / 1000 - unix, stale = isNum(staleAfter) && age > staleAfter;
    const when = age < 60 ? Math.max(0, Math.floor(age)) + "s ago" : rel(unix);
    return `<span class="fresh-bit${stale ? " stale" : ""}">${esc(label)} ${stale ? "stale · " : ""}${when}${extra || ""}</span>`;
  },
  tickFresh() {
    const el = $("#mineFresh"), lv = $("#mineLive");
    if (!el && !lv) return;
    const d = D(), n = this.netInfo();
    const minerAt = d && d.fetched_at_unix;
    const netAt = S.netFetchedAt || (isNum(n.network_age) ? Date.now() / 1000 - n.network_age : 0);
    const fmtAge = (u) => {
      if (!u) return "—";
      const s = Math.max(0, Math.floor(Date.now() / 1000 - u));
      return s < 60 ? s + "s ago" : rel(u);
    };
    const bits = ["Miner " + fmtAge(minerAt)];
    if (n.network_on) bits.push("Network " + fmtAge(netAt));
    if (el) el.textContent = bits.join(" · ");
    if (lv) lv.innerHTML = n.ws_live ? v3pill("Live", "live") : "";
  },
  workerName(ap, index) { return workerLabel((ap && (ap.user || ap.worker)) || "", index); },
  lastShareUnix() {
    const ap = activePool();
    if (ap && ap.last_share_unix) return +ap.last_share_unix;
    const ps = (D() || {}).pools || [];
    let best = 0;
    for (let i = 0; i < ps.length; i++) if (ps[i].last_share_unix > best) best = +ps[i].last_share_unix;
    return best || 0;
  },
  paintGuess() {
    const gN = $("#guessN"), gU = $("#guessU"), gX = $("#guessX"), gS = $("#guessSub");
    if (!gN) return;
    const d = D(), hv = heroVal(), tip = this.tipMeta(), R = S.round;
    if (!(d && d.ok)) {
      gN.textContent = "—"; if (gU) gU.textContent = "";
      if (gX) gX.textContent = "—";
      if (gS) gS.textContent = "Hidden while the miner is offline";
      return;
    }
    if (R && R.exact && R.height) {
      const val = roundNow(R, hv, Date.now(), (S.pollS || 5) * 2 + 3);
      const [num, unit] = v3BigGuesses(val);
      gN.textContent = num; if (gU) gU.textContent = unit;
      if (gX) gX.textContent = groupDigits(val);
      const rs = R.restarts || [], last = rs[rs.length - 1];
      const rNote = last ? ` · restarted at ${new Date(last.t * 1000).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })} (~${fmt(last.down_s || 0)} s downtime)` : "";
      if (gS) gS.textContent = `hashes tried since block ${fmt(R.height)} · counted by the miner${rNote}`;
      return;
    }
    const partial = R && R.partial && R.height, h = (partial ? R.height : 0) || tip.height;
    if (!(isNum(hv) && hv > 0 && tip.time)) {
      gN.textContent = "—"; if (gU) gU.textContent = "";
      if (gX) gX.textContent = "—";
      if (gS) gS.textContent = !tip.time ? (this.netInfo().network_on ? "Waiting for the last block's time" : "Network data is off in Settings") : "hashes tried since the last network block";
      return;
    }
    const val = estimateSince(hv, tip.time, Date.now());
    const [num, unit] = v3BigGuesses(val);
    gN.textContent = num; if (gU) gU.textContent = unit;
    if (gX) gX.textContent = groupDigits(val);
    const why = partial ? (R.partial_why === "unreachable" ? " · partial, miner unreachable" : " · partial, HashWatch was offline") : "";
    if (gS) gS.textContent = `estimated${h ? " since block " + fmt(h) : ""} · at ${fmt(hv, 3)} TH/s${why}`;
  },
  update() {
    if (!$("#secMining")) return;
    this.tickFresh();
    this.paintGuess();
    const d = D(), n = this.netInfo(), blocks = this.netBlocks().slice(), tip = this.tipMeta();
    const phone = v3BP() === "iphone";
    const timeEl = $("#mineTime");
    if (timeEl) {
      if (!n.network_on) {
        timeEl.innerHTML = `<div class="v3-empty">Network data is off · <a href="#/settings">Settings › Privacy</a></div>`;
      } else {
        const count = phone ? 3 : 6;
        const b = blocks.slice(0, count).reverse();
        const nextTx = n.mempool_next && isNum(n.mempool_next.n_tx) ? fmt(n.mempool_next.n_tx) + " tx" : "pending";
        timeEl.style.setProperty("--k", String(b.length + 1)); timeEl.innerHTML = `${b.map(x => `<div class="tn"><i></i><b>${fmt(x.height)}</b><span>${esc(x.pool || "Unknown")}</span><em data-rel="${x.time}">${rel(x.time)}</em></div>`).join("")}<div class="tn next"><i></i><b>Next</b><span>in progress</span><em>${esc(nextTx)}</em></div>`;
      }
    }
    const blkH = tip.height || (S.mining && S.mining.height && S.mining.height.height) || 0;
    if ($("#mineStats")) {
      const pd = lcPoolDifficulty();
      const off = !d || d.ok === false;
      $("#mineStats").innerHTML = `
        <div class="lc-ms"><span>Block height</span><b>${blkH ? fmt(blkH) : "—"}</b><small>${blkH ? "current network block" : (n.network_on ? "waiting for network" : "network data off")}</small></div>
        <div class="lc-ms lc-pd" tabindex="0" title="${esc(LC_POOL_DIFF_TIP)}" aria-label="${esc(LC_POOL_DIFF_TIP)}"><span>Pool difficulty<i class="lc-info" aria-hidden="true">i</i></span><b>${!off && pd ? esc(lcUnit(pd, 2)) : "—"}</b><small>minimum per share</small></div>`;
    }
    const st = S.lot && S.lot.stats, td = st && st.today;
    const best = this.best();
    if ($("#mineToday")) {
      if (td) {
        const upH = td.online_sec ? Math.floor(td.online_sec / 3600) + "h " + Math.floor((td.online_sec % 3600) / 60) + "m" : "—";
        let html = `<span class="lc-nb">Today <b>${fmt(td.shares || 0)} shares</b><span class="lc-sep"> · </span></span><wbr><span class="lc-nb">uptime ${upH}</span>`;
        const dt = lcDowntime();
        if (dt && dt.sec >= 60) {
          const full = `${lcDown(dt.sec)} down · ~${lcHashes(dt.missed)} hashes missed`;
          const short = `${lcDown(dt.sec)} down · ~${lcHashes(dt.missed)} missed`;
          html += `<wbr><span class="lc-down" title="${esc(full)}"><i></i><span class="lc-down-full">${esc(full)}</span><span class="lc-down-short">${esc(short)}</span></span>`;
        }
        $("#mineToday").innerHTML = html;
      } else {
        $("#mineToday").innerHTML = `Today <b>—</b>`;
      }
    }
    if ($("#mineMiles")) $("#mineMiles").innerHTML = v3MilestonesHTML(best);
  },
};

/* ---------------- raw ---------------- */
VIEWS.raw = {
  build: () => `<div class="search">${ic("search", "sm")}<input class="input" id="rawQ" placeholder="Filter fields" autocomplete="off" autocapitalize="off" spellcheck="false"></div>
    <section class="panel" style="overflow:hidden"><div class="raw-table" id="rawT"></div></section>`,
  wire: () => { $("#rawQ").oninput = () => VIEWS.raw.update(); },
  update: () => {
    const mm = D().mm_fields || {}, q = ($("#rawQ").value || "").toLowerCase();
    const ks = Object.keys(mm).sort((a, b) => a.localeCompare(b)).filter(k => !q || k.toLowerCase().includes(q) || String(mm[k]).toLowerCase().includes(q));
    const users = ((D() || {}).pools || []).map(p => p.user).filter(Boolean);
    const redact = (s) => {
      let out = String(s == null ? "" : s);
      users.forEach(u => {
        if (!u) return;
        if (out.indexOf(u) >= 0) out = out.split(u).join(workerLabel(u, 1));
        const i = u.lastIndexOf(".");
        if (i >= 20 && out.indexOf(u.slice(0, i)) >= 0) out = out.split(u.slice(0, i)).join(workerLabel(u, 1));
      });
      return out;
    };
    const hiddenAddr = isUser() && S.miner && !S.miner.mine && (!q || "address".includes(q) || "owner's miner".includes(q));
    if (hiddenAddr || (isUser() && S.miner && !S.miner.mine)) {
      const rows = (hiddenAddr ? '<div><span>Address</span><b class="owner-miner">Owner\'s miner</b></div>' : "") +
        ks.map(k => '<div><span>' + esc(k) + '</span><b' + (mm[k] === "Owner's miner" ? ' class="owner-miner"' : '') + '>' + esc(redact(mm[k])) + '</b></div>').join("");
      $("#rawT").innerHTML = rows || '<div><span>No matches</span></div>';
      return;
    }
    $("#rawT").innerHTML = ks.map(k => `<div><span>${esc(k)}</span><b>${esc(redact(mm[k]))}</b></div>`).join("") || '<div><span>No matches</span></div>';
  },
};

/* ---------- display fixes: daily records and share health windows ---------- */
function recordText(d, period = "today") {
  if (d && !d.no_new_record && isNum(d.best_share) && +d.best_share > 0) return "best share " + big(d.best_share, 2);
  if (period === "yesterday") return "No new record yesterday";
  if (period === "week") return "No new record this week";
  if (period === "24h") return "No new record in the last 24 hours";
  return "No new record today";
}
// The row label already names the period in the Today / Yesterday summary.
function labeledRecordText(d) {
  const text = recordText(d);
  return text === "No new record today" ? "No new record" : text;
}
// Keep each separator attached to the preceding segment; wrap only after it.
function sumSegments(parts) {
  return parts.map(part => '<span class="sum-seg">' + part + '</span>').join("\u00a0· ");
}
function shareDiff(v, d = 2) { return isNum(v) && +v > 0 ? si(v, d) : "—"; }
function displayAlertBody(a) {
  const body = String(a.body || "");
  if (a.kind !== "summary") return body;
  const title = String(a.title || "");
  const period = title.startsWith("This week on ") ? "week" : title.startsWith("Daily summary") ? "24h" : "yesterday";
  return body.replace(/best share 0(?:\.0+)?(?=\s*·|\.|$)/g, recordText(null, period));
}

/* ---------------- alerts ---------------- */
const KIND_ICON = { block: "party-popper", offline: "wifi-off", hashrate: "activity", temp: "thermometer", pool: "network", link: "link", test: "bell", nearmiss: "crosshair", badge: "award", summary: "calendar-clock", auto: "sliders-horizontal", user: "users" };
async function loadAlerts() {
  try {
    const r = await api("/api/alerts");
    S.alerts = r.items || []; S.kinds = r.kinds || []; S.desktop = r.desktop; S.desktopOK = r.desktop_available; S.dailyAt = r.daily_summary_at || "09:00";
    const seen = +LS.get("hw_alert_seen", 0);
    S.alertSeen = Math.max(seen, r.latest || 0); LS.set("hw_alert_seen", S.alertSeen);
    if (!LS.get("hw_alert_read")) LS.set("hw_alert_read", r.latest || 0);
    badge(); renderCelebrate(); if (S.route === "alerts") VIEWS.alerts.update();
  } catch (e) {}
}
function newAlerts(items, latest) {
  if (S.alertSeen == null) return; // loadAlerts sets the baseline, including 0 when the list is empty
  const fresh = items.filter(a => a.id > S.alertSeen && !S.alerts.some(x => x.id === a.id));
  if (!fresh.length) return;
  fresh.forEach(a => S.alerts.unshift(a));
  S.alertSeen = Math.max(S.alertSeen, latest || 0, ...fresh.map(a => a.id)); LS.set("hw_alert_seen", S.alertSeen);
  const last = fresh[fresh.length - 1];
  if (last.kind !== "block") toast(alertTitle(last), last.level, displayAlertBody(last));
  badge(); renderCelebrate(); if (S.route === "alerts") VIEWS.alerts.update();
}
function badge() {
  const read = +LS.get("hw_alert_read", 0), n = S.alerts.filter(a => a.id > read && a.kind !== "test").length;
  $$("[data-badge]").forEach(b => { b.textContent = b.classList.contains("dot-badge") ? "" : (n > 9 ? "9+" : n || ""); b.classList.toggle("on", n > 0); });
}
function renderCelebrate() {
  const el = $("#celebrate"); if (!el) return;
  const ack = +LS.get("hw_block_ack", 0), b = S.route === "alerts" ? null : S.alerts.find(a => a.kind === "block" && a.id > ack);
  if (!b) { el.innerHTML = ""; return; }
  if (b.t > Date.now() / 1000 - 6 * 3600 && LS.get("hw_block_big") !== String(b.id)) { LS.set("hw_block_big", b.id); bigCelebrate(b); }
  if (el.dataset.id === String(b.id) && el.innerHTML) return;
  el.dataset.id = b.id;
  el.innerHTML = `<section class="celebrate" role="status"><canvas class="coins" aria-hidden="true"></canvas>
    <div class="cel-ic"><img class="cel-coin" src="/assets/icons/btc-coin.webp" alt="" width="512" height="512"></div>
    <div class="cel-txt"><div class="cel-k">Block found · <span data-rel="${b.t}">${rel(b.t)}</span></div><h2>${esc(b.miner_name || "Your miner")} found a block!</h2><p>${esc(b.body)}</p></div>
    <div class="cel-acts"><a class="btn ghost" href="#/alerts">Details</a><button class="btn accent" id="celOk">Dismiss</button></div></section>`;
  $("#celOk").onclick = () => { LS.set("hw_block_ack", b.id); el.firstChild.classList.add("out"); setTimeout(renderCelebrate, 260); };
  if (!reducedMotion()) coinSheet(() => { const sec = el.firstChild, cv = sec && $(".coins", sec), icn = sec && $(".cel-ic", sec); if (!cv || !icn) return;
    coinShower(cv, null, Object.assign({}, COIN_BANNER, { origin: () => { const a = sec.getBoundingClientRect(), r = icn.getBoundingClientRect(); return [r.left - a.left + r.width / 2, r.top - a.top + r.height / 2]; } })); });
}
function dayLabel(t) {
  const d = new Date(t * 1000), now = new Date(), y = new Date(now); y.setDate(now.getDate() - 1);
  if (d.toDateString() === now.toDateString()) return "Today"; if (d.toDateString() === y.toDateString()) return "Yesterday";
  return d.toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" });
}
// User actions: the title without the acting user's name, the miner next to it, and a chip from `by`.
// Older user entries have no action, so the title decides their icon.
function alertIcon(a) {
  if (a.kind !== "user") return KIND_ICON[a.kind] || "bell";
  const icons = { auto: "sliders-horizontal", light: "lightbulb", power: "power", pool: "network", fan: "fan" };
  if (a.action && icons[a.action]) return icons[a.action];
  const t = alertTitle(a).toLowerCase();
  if (t.includes("changed the light") || t.includes("turned off the light")) return icons.light;
  if (t.includes("rebooted")) return icons.power;
  if (/^(saved|changed) pool/.test(t)) return icons.pool;
  if (t.includes("fan")) return icons.fan;
  return icons.auto;
}
function alertTitle(a) {
  let t = String(a.title || "");
  if (!a.by) return t;
  const by = String(a.by), suffix = " · " + by;
  if (t.toLowerCase().endsWith(suffix.toLowerCase())) t = t.slice(0, -suffix.length);
  // Older entries stored the acting user before the action: "Grumpy changed the light".
  if (a.kind === "user" && t.toLowerCase().startsWith(by.toLowerCase() + " ")) {
    const rest = t.slice(by.length + 1);
    if (/^(changed|set|saved|rebooted)\b/.test(rest)) t = rest;
  }
  return a.kind === "user" ? t.charAt(0).toUpperCase() + t.slice(1) : t;
}
function alertText(a) {
  if (a.by && a.kind === "user") {
    const t = alertTitle(a);
    return `<b>${esc(t)}${a.miner_name ? ` <span class="mn">· ${esc(a.miner_name)}</span>` : ""}</b><span><span class="al-by"><span class="av${a.by === "Owner" ? " owner" : ""}">${esc(initials(a.by))}</span>${esc(a.by)}</span></span>`;
  }
  const t = alertTitle(a);
  if (a.by) return `<b>${esc(t)}</b><span><span class="al-by"><span class="av">${esc(initials(a.by))}</span>${esc(a.by)}</span></span>`;
  return `<b>${esc(t)}${a.kind === "user" && a.miner_name ? ` <span class="mn">· ${esc(a.miner_name)}</span>` : ""}</b><span>${esc(displayAlertBody(a))}</span>`;
}
VIEWS.alerts = {
  build: () => `<section class="panel panel-pad"><div class="sec-h"><h2>Alert history <span class="t3" id="alCount"></span></h2>
      <div style="display:flex;gap:8px">${isUser() ? "" : `<a class="btn ghost sm" href="#/settings?alerts">${ic("settings", "sm")}Alert settings</a><button class="btn ghost sm" id="alClear">Clear</button>`}</div></div>
      <div id="alList"><div class="sk" style="height:64px"></div></div></section>`,
  wire: () => {
    if (!$("#alClear")) return; // user accounts: history only
    $("#alClear").onclick = async () => { if (!await confirmDialog("Clear alert history?", "This removes every alert from the list. Alert settings stay the same.", "Clear")) return;
      try { await api("/api/alerts/clear", { method: "POST", body: {} }); S.alerts = []; VIEWS.alerts.update(); badge(); } catch (e) { toast(e.message, "bad"); } };
    if (S.state.locked) $("#alClear").disabled = true;
  },
  update: () => {
    const el = $("#alList"); if (!el) return;
    const top = S.alerts.length ? S.alerts[0].id : 0; LS.set("hw_alert_read", Math.max(+LS.get("hw_alert_read", 0), top)); badge();
    $("#alCount").textContent = S.alerts.length ? S.alerts.length : "";
    if (!S.alerts.length) { el.innerHTML = `<div class="empty">${ic("bell")}<b>No alerts yet</b><span>Block finds, offline miners, hashrate drops, heat and pool problems show up here, and as a notification on this computer.</span></div>`; return; }
    let last = "";
    el.innerHTML = S.alerts.map(a => { const [, c] = TONE[a.level] || TONE.info, dl = dayLabel(a.t), h = dl !== last ? `<div class="al-day">${esc(dl)}</div>` : ""; last = dl;
      return h + `<div class="al-row ${a.kind === "block" ? "is-block" : ""}"><div class="al-ic t-${c}">${ic(alertIcon(a), "sm")}</div>
        <div class="al-txt">${alertText(a)}${a.url ? `<span class="mono al-url">${esc(a.url)}</span>` : ""}</div>
        <div class="al-t"><span data-rel="${a.t}">${rel(a.t)}</span><small>${esc(new Date(a.t * 1000).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }))}</small></div></div>`; }).join("");
  },
};

/* ---------------- share sheet (header share button) ---------------- */
const qrSrc = (u) => "/api/remote/qr.svg?u=" + encodeURIComponent(u);
const tsQR = (u) => "/api/tailscale/qr.svg?u=" + encodeURIComponent(u);
function tailscaleInfo() { return (S.state && S.state.tailscale) || {}; }
function tailscaleSetupHTML() {
  const T = tailscaleInfo(), u = T.url;
  if (!u) return "";
  return `<div class="panel" style="margin-top:16px;padding:16px 18px;text-align:left">
    <div class="set-h" style="margin-bottom:8px"><div class="set-ic">${ic("globe")}</div><div class="set-t"><h2 style="margin:0;font-size:15px">Tailscale</h2><p style="margin:4px 0 0">A permanent link on your tailnet. It stays the same after restarts.</p></div></div>
    <div class="mono" style="font-size:14px;word-break:break-all">${esc(u)}</div>
    ${T.https ? `<p class="fine" style="margin:8px 0 0">HTTPS through <span class="mono">tailscale serve</span>.</p>` : `<p class="fine" style="margin:8px 0 0">Open this from any device signed into the same Tailscale network.</p>`}
  </div>`;
}

async function copyLink(u, btn) {
  try { await navigator.clipboard.writeText(u); } catch (e) { const t = document.createElement("textarea"); t.value = u; document.body.append(t); t.select(); document.execCommand("copy"); t.remove(); }
  toast("Link copied"); if (btn) { const h = btn.innerHTML; btn.innerHTML = ic("check", "sm") + "Copied"; setTimeout(() => btn.innerHTML = h, 1600); }
}
function openShareSheet() {
  clearTimeout(S.remT);
  const { sh } = ensureSheet();
  sh.classList.add("share-sheet");
  sh.setAttribute("aria-label", "Share");
  sh.innerHTML = `<div class="msheet-h"><b class="share-h-title">${ic("share", "sm")}Share</b>
    <span class="grow"></span><button class="icon-btn" id="shX" aria-label="Close">${ic("x", "sm")}</button></div>
    <div class="msheet-b" id="sheetBody"><div class="share-pane" id="sharePane"></div></div>`;
  $("#shX").onclick = () => { location.hash = "#/"; };
  shareSheetPaint();
  shareRemoteLoad();
}
function shareURL() {
  const r = S.remote || {}, rem = S.rem || {}, st = rem.status || {};
  return r.url || st.url || "";
}
function shareSheetPaint() {
  const el = $("#sharePane"); if (!el) return;
  const r = S.remote || {}, rem = S.rem || {}, st = rem.status || {};
  const url = shareURL();
  const on = !!(r.enabled || rem.enabled);
  const state = r.state || st.state || (on ? "starting" : "off");
  const can = rem.available !== false && (rem.local_viewer !== false) && !!(S.state && S.state.local_viewer);
  const shown = url.replace(/^https:\/\//, "");
  const shownHTML = esc(shown).replace(/\.([A-Za-z0-9-]+)$/, ".<wbr>$1");
  if (on && state === "online" && url) {
    const seen = LS.get("hw_seen_link"), changed = !!seen && seen !== url;
    if (!seen) LS.set("hw_seen_link", url);
    el.innerHTML = `<div class="share-k">${ic("share", "sm")}Share link ${changed ? '<span class="pill accent">New link</span>' : '<span class="pill good"><span class="dot"></span>On</span>'}</div>
      <div class="share-qr"><img src="${qrSrc(url)}" alt="QR code for your share link" width="168" height="168"></div>
      <div class="share-url mono">${shownHTML}</div>
      <p class="share-ex">${changed ? "Your share link changed since you last saw it. The old one no longer works: send this one to anyone you share with." : "Anyone with this link can watch your dashboard. They can't sign in or change anything."}</p>
      <div class="share-acts"><button class="btn accent" id="shCopy">${ic("copy", "sm")}Copy</button>
        <button class="btn ghost" id="shStop"${can ? "" : " disabled"}>Stop sharing</button></div>`;
    $("#shCopy").onclick = (e) => copyLink(url, e.currentTarget);
    const stop = $("#shStop"); if (stop) stop.onclick = shareStop;
    return;
  }
  if (on && state === "error") {
    el.innerHTML = `<div class="notice-s bad">${ic("circle-alert", "sm")}<span><b>Couldn't start sharing.</b> ${esc(st.error || r.error || "")}</span></div>
      <div class="share-acts" style="margin-top:16px"><button class="btn ghost" id="shRetry">${ic("refresh-cw", "sm")}Try again</button>
        <button class="btn ghost" id="shStop"${can ? "" : " disabled"}>Stop sharing</button></div>`;
    const rt = $("#shRetry"); if (rt) rt.onclick = async () => { await remoteSet({ enabled: false }); await remoteSet({ enabled: true }); shareSheetPaint(); };
    const stop = $("#shStop"); if (stop) stop.onclick = shareStop;
    return;
  }
  if (on) {
    el.innerHTML = `<div class="conn"><span class="spin"></span><span>${esc(st.detail || "Connecting…")}</span></div>`;
    return;
  }
  el.innerHTML = `<div class="share-k">${ic("share", "sm")}Share link</div>
    <p class="share-ex">Turn Share on to get a view-only link. Anyone with the link can watch your dashboard. They can't sign in or change anything.</p>
    <div class="share-acts"><button class="btn accent" id="shStart"${can ? "" : " disabled"}>${ic("share", "sm")}Share my dashboard</button></div>
    ${can ? "" : `<div class="notice-s" style="margin-top:16px">${ic("lock", "sm")}<span>For safety, Share can only be switched from your home network.</span></div>`}`;
  const start = $("#shStart"); if (start) start.onclick = shareStart;
}
async function shareRemoteLoad() {
  clearTimeout(S.remT);
  try { S.rem = await api("/api/remote"); } catch (e) { S.rem = S.rem || {}; }
  if (S.rem && S.rem.status) {
    const st = S.rem.status;
    S.remote = Object.assign({}, S.remote || {}, { enabled: S.rem.enabled, url: st.url || (S.remote || {}).url, state: st.state || (S.remote || {}).state });
    liveUI();
  }
  if (S.route === "share") shareSheetPaint();
  const busy = S.rem && S.rem.status && ["downloading", "starting", "restarting"].includes(S.rem.status.state);
  if (S.route === "share") S.remT = setTimeout(shareRemoteLoad, busy ? 800 : 5000);
}
async function shareStop() {
  if (!await confirmDialog("Stop sharing?", "Your share link stops working right away and everyone watching is disconnected. Next time you turn Share on you'll get a new link.", "Stop sharing")) return;
  try { await remoteSet({ enabled: false }); toast("Share is off · the link no longer works"); liveUI(); shareSheetPaint(); }
  catch (e) { toast(e.message, "bad"); }
}
async function shareStart() {
  if (!S.rem || S.rem.password_set === undefined) await shareRemoteLoad();
  if (S.rem && S.rem.password_set === false) { S.remForm = true; location.hash = "#/settings?remote"; return; }
  try { await remoteToggle(); liveUI(); shareSheetPaint(); shareRemoteLoad(); }
  catch (e) { toast(e.message, "bad"); }
}

/* ---------------- settings ---------------- */
const sw = (id, on, dis, label) => `<button class="switch" role="switch" id="${id}" aria-checked="${on ? "true" : "false"}"${dis ? " disabled" : ""} aria-label="${esc(label || "")}"><i></i></button>`;
const setH = (icn, title, desc, right) => `<div class="set-h"><div class="set-ic">${ic(icn)}</div><div class="set-t"><h2>${title}</h2>${desc ? `<p>${desc}</p>` : ""}</div>${right || ""}</div>`;
VIEWS.settings = {
  build: () => {
    const st = S.state, locked = st.locked;
    if (isUser()) return userSettingsHTML();
    if (isView()) return `<div class="banner">${ic("eye", "sm")}<div><b>View-only access.</b> You can watch everything, but the owner's settings, controls and sharing can't be changed from here.</div></div>
      <div class="cols set-cols"><div class="span-7 set-col"><section class="panel panel-pad" id="funSet">${skList(200)}</section></div>
      <div class="span-5 set-col"><section class="panel panel-pad" id="displaySet"></section><section class="panel panel-pad">${setH("info", "About", TAG ? esc(TAG) : "")}<p class="t2" style="margin:0;font-size:13.5px;line-height:1.55">${esc(APP)} ${esc(st.version || "")} · view-only.</p>
        <button class="btn ghost block" id="so" style="margin-top:16px">${ic("log-out", "sm")}Sign out</button></section></div></div>`;
    return `${locked ? `<div class="banner">${ic("lock", "sm")}<div><b>Read-only preview.</b> Settings, sharing and alert switches are locked here. In your own copy of ${esc(APP)} they all work.</div></div>` : ""}
    <div class="cols set-cols">
      <div class="span-7 set-col">
        <section class="panel panel-pad" id="usersSet"><div class="sk" style="height:160px"></div></section>
        <section class="panel panel-pad" id="remoteSet"><div class="sk" style="height:120px"></div></section>
        <section class="panel panel-pad" id="tsSet" hidden></section>
        <section class="panel panel-pad" id="secSet"><div class="sk" style="height:220px"></div></section>
        <section class="panel panel-pad" id="sessSet"><div class="sk" style="height:120px"></div></section>
        <section class="panel panel-pad" id="autoFeat"><div class="sk" style="height:220px"></div></section>
        <section class="panel panel-pad" id="alertsSet"><div class="sk" style="height:220px"></div></section>
        <section class="panel panel-pad" id="ntfySet"><div class="sk" style="height:220px"></div></section>
      </div>
      <div class="span-5 set-col">
        <section class="panel panel-pad" id="displaySet"></section>
        <section class="panel panel-pad">${setH("server", "Miners", "")}
          <div class="list">${(st.miners || []).map(m => `<div class="row-kv"><span style="flex-direction:column;align-items:flex-start;gap:0"><b style="color:var(--t1);font-weight:550">${esc(m.name)}</b><span class="mono t3">${m.kind === "remote" ? "preview source" : esc(m.host + ":" + (m.port || 4028))}</span></span>${locked ? "" : `<button class="btn danger sm" data-del="${esc(m.id)}">Remove</button>`}</div>`).join("")}</div>
          ${locked ? "" : `<details class="disclose"><summary>${ic("plus", "sm")}Add a miner</summary><form id="a-form" autocomplete="off" style="padding-top:12px">${minerForm("a")}</form></details>`}</section>
        <section class="panel panel-pad" id="funSet"><div class="sk" style="height:200px"></div></section>
        <section class="panel panel-pad" id="autoSet"><div class="sk" style="height:56px"></div></section>
        <section class="panel panel-pad">${setH("lock", "Password", locked ? "Managed by the preview host." : st.auth_required ? "Required to open " + esc(APP) + " on your network. People you share a link with don't need it." : "Optional on your home network. Required before you can share a link.")}
          ${locked ? "" : `<form id="pwf"><input type="text" autocomplete="username" value="${esc(APP)}" class="sr" tabindex="-1" aria-hidden="true">
            ${st.auth_required ? `<label class="f" style="margin-top:0" for="pwc">Current password</label><input class="input" id="pwc" type="password" autocomplete="current-password">` : ""}
            <label class="f" for="pwn"${st.auth_required ? "" : ' style="margin-top:0"'}>${st.auth_required ? "New password · leave empty to remove" : "New password"}</label><input class="input" id="pwn" type="password" autocomplete="new-password" minlength="6">
            <div class="err" id="pwe"></div><button class="btn ghost block" style="margin-top:12px">${st.auth_required ? "Update password" : "Set password"}</button></form>`}</section>
        <section class="panel panel-pad" id="accessSet"><div class="sk" style="height:120px"></div></section>
        <section class="panel panel-pad" id="updateSet" hidden></section>
        <section class="panel panel-pad">${setH("info", "About", TAG ? esc(TAG) : "")}<p class="t2" style="margin:0;font-size:13.5px;line-height:1.55">${esc(APP)} ${esc(st.version || "")} reads your miner over its local API (port 4028). It changes miner settings only when you confirm a change in Controls on the dashboard. Running ${esc(APP)} again opens this page instead of starting a second copy.</p>
          ${st.auth_required ? `<button class="btn ghost block" id="so" style="margin-top:16px">${ic("log-out", "sm")}Sign out</button>` : ""}
          <button class="btn ghost block" id="dbg" style="margin-top:16px">${ic("copy", "sm")}Copy debug info</button>
          ${st.can_quit && st.local_viewer ? `<button class="btn danger block" id="quit" style="margin-top:8px">${ic("power", "sm")}Quit ${esc(APP)}</button><p class="fine" style="margin-top:8px">Stops ${esc(APP)} on this computer${S.remote && S.remote.enabled ? ", including your share link" : ""}. Open the app again to restart it.</p>` : ""}</section>
      </div></div>`;
  },
  wire: () => {
    const st = S.state, locked = st.locked;
    if (isUser()) return userSettingsWire();
    if (isView()) { $("#so").onclick = async () => { await api("/api/logout", { method: "POST", body: {} }); boot(); }; displaySetUI(); loadFeatures(); return; }
    $$("[data-del]").forEach(b => b.onclick = async () => { if (!await confirmDialog("Remove this miner?", "Its chart history is deleted too.", "Remove")) return;
      try { await api("/api/miners/" + encodeURIComponent(b.dataset.del), { method: "DELETE", headers: { "Content-Type": "application/json" } }); boot(); } catch (e) { toast(e.message, "bad"); } });
    if (!locked) {
      wireMinerForm("a", async (r) => { LS.set("hw_miner", r.id); boot(); });
      $("#pwf").onsubmit = async (e) => { e.preventDefault();
        try { await api("/api/password", { method: "POST", body: { current: ($("#pwc") || {}).value || "", new: $("#pwn").value } }); toast($("#pwn").value ? "Password saved" : "Password removed"); boot(); }
        catch (er) { $("#pwe").textContent = er.message; } };
    }
    const so = $("#so"); if (so) so.onclick = async () => { await api("/api/logout", { method: "POST", body: {} }); boot(); };
    const db = $("#dbg"); if (db) db.onclick = async () => {
      try { const t = await (await fetch("/api/debug", { cache: "no-store" })).text(); await copyText(t); toast("Debug info copied. Paste it into a message to support."); }
      catch (e) { toast("Couldn't copy debug info: " + e.message, "bad"); } };
    const qb = $("#quit"); if (qb) qb.onclick = async () => {
      if (!await confirmDialog("Quit " + APP + "?", `Monitoring, alerts and your share link stop until you open ${esc(APP)} again.`, "Quit")) return;
      qb.disabled = true;
      try { await api("/api/quit", { method: "POST", body: {} }); } catch (e) { toast(e.message, "bad"); qb.disabled = false; return; }
      clearInterval(S.timer);
      root.innerHTML = `<div class="center"><div class="auth view"><img class="auth-logo" src="/assets/icons/icon-192.png" alt="">${TAG ? `<div class="auth-tag">${esc(APP)} · ${esc(TAG)}</div>` : ""}
        <h1>${esc(APP)} has stopped</h1><p class="lead">You can close this tab. To start it again, open ${esc(APP)} from Applications (or run it again).</p></div></div>`;
    };
    S.remForm = false; displaySetUI(); remoteLoad(); alertsSetUI(); ntfyLoad(); secLoad(); sessLoad(); usersLoad(); S.rules = null; autoSetUI(); funSetUI(); accessUI(); updateSetUI(); loadFeatures();
    const q = location.hash.split("?")[1]; if (q) setTimeout(() => { const t = $({ alerts: "#alertsSet", ntfy: "#ntfySet", remote: "#remoteSet", auto: "#autoFeat", security: "#secSet" }[q] || null); if (t) t.scrollIntoView({ block: "start", behavior: "smooth" }); }, 120);
  },
};
async function remoteLoad() {
  clearTimeout(S.remT);
  try { S.rem = await api("/api/remote"); } catch (e) { return; }
  if (!$("#remoteSet")) return;
  remoteUI(); autoUI();
  const busy = S.rem.status && ["downloading", "starting", "restarting"].includes(S.rem.status.state);
  S.remT = setTimeout(remoteLoad, busy ? 800 : 5000);
}
function remoteUI() {
  const el = $("#remoteSet"); if (!el) return;
  const R = S.rem, st = R.status || { state: "off" }, on = R.enabled, can = R.available && R.local_viewer;
  const pill = !R.available ? '<span class="pill">Off in preview</span>' : !on ? "" : st.state === "online" ? '<span class="pill good"><span class="dot"></span>On</span>'
    : st.state === "error" ? '<span class="pill bad">Problem</span>' : '<span class="pill warn"><span class="spin"></span>Connecting</span>';
  let body = "";
  if (!R.available) body = `<div class="notice-s">${ic("info", "sm")}<span>${esc(R.note || "Sharing isn't available here.")}</span></div>`;
  else if (!R.local_viewer) body = `<div class="notice-s">${ic("lock", "sm")}<span>For safety, Share can only be switched from your home network.</span></div>`;
  if (R.available && S.remForm && !on) body += `<form class="rp-form" id="rpf"><div class="rp-k">${ic("lock", "sm")}Create a password first</div><p>It keeps your settings and controls safe. People you share with don't need it. Use at least 6 characters.</p>
      <input type="text" autocomplete="username" value="${esc(APP)}" class="sr" tabindex="-1" aria-hidden="true">
      <div class="rp-in"><input class="input" id="rp1" type="password" autocomplete="new-password" placeholder="New password" minlength="6" required><input class="input" id="rp2" type="password" autocomplete="new-password" placeholder="Repeat password" minlength="6" required></div>
      <div class="err" id="rpe"></div><div class="rp-acts"><button type="button" class="btn ghost" id="rpx">Cancel</button><button class="btn accent" id="rpgo">Create password & share</button></div></form>`;
  else if (on && st.state === "downloading") { const p = Math.round((st.progress || 0) * 100);
    body += `<div class="dl"><div class="dl-k"><span>${esc(st.detail || "Downloading cloudflared…")}</span><b class="num">${p}%</b></div><div class="dl-bar"><i style="width:${p}%"></i></div><p class="fine">One-time download of Cloudflare's official cloudflared (about 20–40 MB), checked against Cloudflare's published SHA-256.</p></div>`; }
  else if (on && st.state === "online" && st.url) body += `<div class="rl">
      <div class="rl-qr"><img src="${qrSrc(st.url)}" alt="QR code for your share link" width="168" height="168"></div>
      <div class="rl-main"><div class="label">Your share link · view only</div><div class="rl-url"><span class="mono">${esc(st.url)}</span></div>
        <div class="rl-acts"><button class="btn ghost" id="rlCopy">${ic("copy", "sm")}Copy link</button><button class="btn ghost" id="rlNew"${can ? "" : " disabled"}>${ic("refresh-cw", "sm")}New link</button></div>
        <ol class="steps"><li><span>Send the link, or let someone scan the code.</span></li><li><span>They see your dashboard live, with no password.</span></li><li><span>They can't sign in or change anything through it.</span></li></ol></div></div>
      <div class="rl-foot">${ic("circle-check", "sm")}<span>Shared through Cloudflare${st.cloudflared ? " · cloudflared " + esc(st.cloudflared) : ""} · since <span data-rel="${st.since}">${rel(st.since)}</span>${st.restarts ? ` · reconnected ${st.restarts}×` : ""}</span></div>
      ${R.named ? "" : `<div class="notice-s warn">${ic("triangle-alert", "sm")}<span><b>This free link changes</b> when ${esc(APP)} or the computer restarts. You'll get a “New share link” alert with the new one to send. Turn on <b>Start automatically</b> below so restarts are rare, or set up a permanent link.</span></div>`}`;
  else if (on && st.state === "error") body += `<div class="notice-s bad">${ic("circle-alert", "sm")}<span><b>Couldn't start sharing.</b> ${esc(st.error || "")}</span></div><button class="btn ghost" id="rlRetry" style="margin-top:12px">${ic("refresh-cw", "sm")}Try again</button>`;
  else if (on) body += `<div class="conn"><span class="spin"></span><span>${esc(st.detail || "Connecting to Cloudflare…")}</span></div>${st.error && st.state === "restarting" ? `<p class="fine">${esc(st.error)}</p>` : ""}`;
  else if (R.available) body += `<ul class="facts"><li>${ic("eye", "sm")}<span>View only. People with the link can watch, but can't sign in or change anything.</span></li>
      <li>${ic("globe", "sm")}<span>Uses a free Cloudflare quick tunnel. No account, no router changes.</span></li>
      <li>${ic("power", "sm")}<span>Turn Share off and the link stops working right away. <b>New link</b> replaces it anytime.</span></li></ul>`;
  const adv = R.available ? `<details class="disclose" ${R.named ? "open" : ""}><summary>${ic("link", "sm")}Permanent link <span class="t3">· optional, needs a free Cloudflare account</span></summary>
      <div style="padding-top:12px"><p class="t2" style="margin:0 0 4px;font-size:13px;line-height:1.55">In Cloudflare Zero Trust → Networks → Tunnels, create a tunnel, add a public hostname that points to <span class="mono">http://127.0.0.1:${location.port || 80}</span>, then paste the tunnel token and that hostname here. The address then never changes; it is still shared view-only.</p>
      <label class="f" for="tkT">Tunnel token</label><input class="input mono" id="tkT" type="password" autocomplete="off" placeholder="${R.named ? "•••••••• (saved)" : "eyJhIjoi…"}"${can ? "" : " disabled"}>
      <label class="f" for="tkH">Hostname</label><input class="input mono" id="tkH" placeholder="miner.example.com" value="${esc(R.hostname || "")}"${can ? "" : " disabled"} autocapitalize="off" spellcheck="false">
      <div class="err" id="tkE"></div><div style="display:flex;gap:8px;margin-top:12px"><button class="btn ghost" id="tkS"${can ? "" : " disabled"}>Save</button>${R.named ? `<button class="btn danger" id="tkC"${can ? "" : " disabled"}>Use free link instead</button>` : ""}</div></div></details>` : "";
  el.innerHTML = setH("share", `Share my dashboard ${pill}`, `Send a link that lets anyone watch your dashboard live, view only. Off by default.`,
    sw("remSw", on || S.remForm, !can, "Share my dashboard")) + body + adv;
  const s = $("#remSw"); if (s) s.onclick = remoteToggle;
  const c = $("#rlCopy"); if (c) c.onclick = (e) => copyLink(st.url, e.currentTarget);
  const nl = $("#rlNew"); if (nl) nl.onclick = newShareLink;
  const rt = $("#rlRetry"); if (rt) rt.onclick = async () => { await remoteSet({ enabled: false }); await remoteSet({ enabled: true }); };
  const f = $("#rpf"); if (f) { $("#rp1").focus(); $("#rpx").onclick = () => { S.remForm = false; remoteUI(); };
    f.onsubmit = async (e) => { e.preventDefault(); const a = $("#rp1").value, b = $("#rp2").value;
      if (a.length < 6) { $("#rpe").textContent = "Use at least 6 characters."; return; } if (a !== b) { $("#rpe").textContent = "The passwords don't match."; return; }
      $("#rpgo").disabled = true; try { await remoteSet({ enabled: true, password: a }); S.remForm = false; toast("Password created · sharing starts"); S.state = await api("/api/state"); route(); } catch (er) { $("#rpe").textContent = er.message; $("#rpgo").disabled = false; } }; }
  const ts = $("#tkS"); if (ts) ts.onclick = async () => { const t = $("#tkT").value.trim(), h = $("#tkH").value.trim();
    if (!t && !R.named) { $("#tkE").textContent = "Paste the tunnel token."; return; }
    try { await remoteSet({ enabled: R.enabled, token: t || undefined, hostname: h }); toast("Permanent link saved"); } catch (er) { $("#tkE").textContent = er.message; } };
  const tc = $("#tkC"); if (tc) tc.onclick = async () => { try { await remoteSet({ enabled: R.enabled, token: "", hostname: "" }); toast("Using the free link"); } catch (er) { $("#tkE").textContent = er.message; } };
  tsUI();
}
// Tailscale: the owner's own full-access address on their tailnet (unchanged, in its own panel).
function tsUI() {
  const el = $("#tsSet"); if (!el) return;
  const T = tailscaleInfo(), tsLocal = !!(S.state && S.state.local_viewer);
  let tsBlock = "";
  if (T.available && T.url) {
    tsBlock = `<div class="rl" style="margin:0">
      <div class="rl-qr"><img src="${tsQR(T.url)}" alt="QR code for your Tailscale link" width="168" height="168"></div>
      <div class="rl-main"><div class="label">Tailscale · permanent</div><div class="rl-url"><span class="mono">${esc(T.url)}</span></div>
        <div class="rl-acts"><button class="btn ghost" id="tsCopy">${ic("copy", "sm")}Copy link</button><a class="btn ghost" href="${esc(T.url)}" target="_blank" rel="noopener">${ic("external-link", "sm")}Open</a>
          ${tsLocal && !T.serve ? `<button class="btn ghost" id="tsServe">${ic("lock", "sm")}Use Tailscale HTTPS</button>` : ""}
          ${tsLocal && T.serve ? `<button class="btn ghost" id="tsServeOff">Turn off HTTPS</button>` : ""}</div>
        <p class="fine" style="margin:10px 0 0">${T.https ? "HTTPS is on through tailscale serve. This link stays the same after restarts." : "Open this from any device signed into the same Tailscale network. The address does not change when " + esc(APP) + " restarts. Optionally turn on tailscale serve for HTTPS."}</p>
        ${T.error ? `<p class="fine" style="margin:8px 0 0">${esc(T.error)}</p>` : ""}</div></div>`;
  } else if (T.available && T.error) {
    tsBlock = `<div class="notice-s" style="margin:0">${ic("info", "sm")}<span>${esc(T.error)}</span></div>`;
  } else {
    tsBlock = `<div class="notice-s" style="margin:0">${ic("info", "sm")}<span>If this computer already runs Tailscale, ${esc(APP)} shows your tailnet address here (IP or MagicDNS). ${esc(APP)} never installs Tailscale for you.</span></div>`;
  }
  el.hidden = false;
  el.innerHTML = setH("globe", "Tailscale", `Your own full dashboard from anywhere on your tailnet, with your password.`) + tsBlock;
  const tsc = $("#tsCopy"); if (tsc) tsc.onclick = (e) => copyLink(tailscaleInfo().url, e.currentTarget);
  const tss = $("#tsServe"); if (tss) tss.onclick = async () => {
    if (!await confirmDialog("Turn on Tailscale HTTPS?", "This runs tailscale serve on this computer so your tailnet link is https. " + APP + " does not change your Tailscale settings beyond that, and it will not install Tailscale.", "Turn on")) return;
    tss.disabled = true;
    try { S.state.tailscale = await api("/api/tailscale/serve", { method: "POST", body: { enabled: true } }); toast("Tailscale HTTPS is on"); tsUI(); }
    catch (e) { toast(e.message, "bad"); tss.disabled = false; }
  };
  const tso = $("#tsServeOff"); if (tso) tso.onclick = async () => {
    if (!await confirmDialog("Turn off Tailscale HTTPS?", "This runs tailscale serve reset. Your http Tailscale address will still work.", "Turn off")) return;
    try { S.state.tailscale = await api("/api/tailscale/serve", { method: "POST", body: { enabled: false } }); toast("Tailscale HTTPS is off"); tsUI(); }
    catch (e) { toast(e.message, "bad"); }
  };
}
async function newShareLink() {
  if (!await confirmDialog("Make a new share link?", "The current link stops working right away and everyone watching through it is disconnected. Send the new link to anyone you still want to share with.", "New link")) return;
  try { const r = await api("/api/remote/rotate", { method: "POST", body: {} }); toast("New share link ready", "good", `${r.signed_out} viewer${r.signed_out === 1 ? "" : "s"} disconnected`); await remoteLoad(); } catch (e) { toast(e.message, "bad"); }
}
async function remoteSet(body) {
  const r = await api("/api/remote", { method: "POST", body });
  await remoteLoad(); return r;
}
async function remoteToggle() {
  const R = S.rem;
  if (R.enabled) {
    if (!await confirmDialog("Stop sharing?", "Your share link stops working right away and everyone watching is disconnected. Next time you turn Share on you'll get a new link.", "Stop sharing")) return;
    try { await remoteSet({ enabled: false }); toast("Share is off · the link no longer works"); } catch (e) { toast(e.message, "bad"); }
    return;
  }
  if (S.remForm) { S.remForm = false; remoteUI(); return; }
  if (!R.password_set) { S.remForm = true; remoteUI(); return; }
  if (!await confirmDialog("Share your dashboard?", `${esc(APP)} makes a view-only Cloudflare link to this dashboard. Anyone with the link can watch, but can't sign in or change anything. The first time, ${esc(APP)} downloads Cloudflare's official cloudflared.`, "Share")) return;
  try { await remoteSet({ enabled: true }); } catch (e) { toast(e.message, "bad"); }
}
function autoUI() {
  const el = $("#autoSet"); if (!el) return;
  const a = S.rem.autostart, locked = S.state.locked;
  const can = a && a.supported && !locked && S.rem.local_viewer;
  el.innerHTML = setH("power", "Start automatically", `Start ${esc(APP)} quietly ${(S.state.shell || "").includes("native") ? "in the menu bar" : "in the background"} when this computer starts, with no window. Fewer restarts also means your share link changes less often.`,
    sw("autoSw", a && a.enabled, !can, "Start automatically")) +
    `<div class="set-meta">${locked ? `${ic("lock", "sm")}<span>Not available in the preview.</span>` : !a ? `${ic("info", "sm")}<span>Not available here.</span>` :
      `${ic(a.enabled ? "circle-check" : "info", "sm")}<span>${a.enabled ? `On · ${esc(a.method)}` : `Uses a ${esc(a.method)}`}${a.note ? ` · ${esc(a.note)}` : ""}</span>`}</div>
     <div class="set-meta">${ic("external-link", "sm")}<span>${(S.state.shell || "").includes("native") ? `To open it later, click the ${esc(APP)} icon in the menu bar or open ${esc(APP)} again.` : `To open it later, just run ${esc(APP)} again. It opens your browser to the copy that's already running.`}</span></div>`;
  const s = $("#autoSw"); if (s) s.onclick = async () => { const want = !(a && a.enabled); s.disabled = true;
    try { const r = await api("/api/autostart", { method: "POST", body: { enabled: want } }); S.rem.autostart = r.autostart; toast(want ? `${APP} will start automatically` : "Auto-start is off"); }
    catch (e) { toast(e.message, "bad"); } autoUI(); };
}
function alertsSetUI() {
  const el = $("#alertsSet"); if (!el) return;
  const locked = S.state.locked;
  el.innerHTML = setH("bell", "Alerts", `${esc(APP)} watches your miners and tells you here and with a notification on this computer. No extra app needed.`) +
    `<div class="toggles">${S.kinds.map(k => `<div class="tg-row"><div class="tg-ic">${ic(KIND_ICON[k.kind] || "bell", "sm")}</div><div class="tg-t"><b>${esc(k.label)}</b><span>${esc(k.desc)}</span></div>${sw("ak-" + k.kind, k.on, locked, k.label)}</div>`).join("")}
      <div class="tg-row tg-sep"><div class="tg-ic">${ic("monitor", "sm")}</div><div class="tg-t"><b>Desktop notifications</b><span>${S.desktopOK ? "Native notifications on the computer running " + esc(APP) + "." : "Off in the preview. The preview runs on a server with no screen."}</span></div>${sw("akDesk", S.desktop, locked || !S.desktopOK, "Desktop notifications")}</div></div>
    <label class="f" for="dailyAt">Daily summary time</label>
    <input class="input" id="dailyAt" type="time" value="${esc(S.dailyAt || "09:00")}" ${locked ? "disabled" : ""}>
    <p class="fine" style="margin:8px 0 0">Once a day at this local time, a briefing of the last 24 hours is added to Alerts: uptime, average hashrate, top temperature, best share and current odds. It is also sent to your phone if iPhone alerts are on.</p>
    <div class="set-foot"><button class="btn ghost" id="akTest"${locked ? " disabled" : ""}>${ic("bell-ring", "sm")}Send a test alert</button><a class="t2 link" href="#/alerts">View history${ic("chevron-right", "sm")}</a></div>`;
  $$(".tg-row .switch", el).forEach(b => b.onclick = async () => {
    const on = b.getAttribute("aria-checked") !== "true"; b.setAttribute("aria-checked", on); b.disabled = true;
    const body = b.id === "akDesk" ? { desktop: on } : { kinds: { [b.id.slice(3)]: on } };
    try { const r = await api("/api/alerts/settings", { method: "POST", body }); S.kinds = r.kinds; S.desktop = r.desktop; S.dailyAt = r.daily_summary_at || S.dailyAt; } catch (e) { toast(e.message, "bad"); }
    alertsSetUI(); });
  const dat = $("#dailyAt"); if (dat) dat.onchange = async () => {
    try { const r = await api("/api/alerts/settings", { method: "POST", body: { daily_summary_at: dat.value } }); S.dailyAt = r.daily_summary_at || dat.value; toast("Daily summary time saved"); }
    catch (e) { toast(e.message, "bad"); dat.value = S.dailyAt || "09:00"; }
  };
  $("#akTest").onclick = async () => { try { await api("/api/alerts/test", { method: "POST", body: {} }); refresh(false); } catch (e) { toast(e.message, "bad"); } };
}

async function ntfyLoad() {
  if (!$("#ntfySet")) return;
  try { S.ntfy = await api("/api/ntfy"); } catch (e) { return; }
  ntfyUI();
}
function ntfyQR(u) { return "/api/ntfy/qr.svg?u=" + encodeURIComponent(u); }
function ntfyUI() {
  const el = $("#ntfySet"); if (!el) return;
  const N = S.ntfy || {}, locked = S.state.locked, can = !locked;
  const kinds = N.kinds || [];
  const sub = N.subscribe_url || "", app = N.app_link || "";
  const server = N.server || "https://ntfy.sh";
  el.innerHTML = setH("smartphone", "iPhone & Apple Watch", `Get alerts on your iPhone or Apple Watch through the free ntfy app, even when ${esc(APP)} isn't open. Off by default. The topic is a long random name; an optional access token stays on this computer and is never put in a message.`,
    sw("ntfySw", !!N.enabled, !can, "iPhone and Apple Watch alerts")) +
    (sub && N.enabled ? `<div class="rl" style="margin:12px 0 0">
      <div class="rl-qr"><img src="${ntfyQR(sub)}" alt="QR code to subscribe in the ntfy app" width="168" height="168"></div>
      <div class="rl-main"><div class="label">Subscribe in the ntfy app</div>
        <div class="rl-url"><span class="mono">${esc(sub)}</span></div>
        <div class="rl-acts"><button class="btn ghost" id="ntfyCopy">${ic("copy", "sm")}Copy link</button>
          <a class="btn ghost" href="${esc(app || sub)}" id="ntfyOpen">${ic("external-link", "sm")}Open in ntfy</a></div>
        <ol class="steps"><li><span>Install <b>ntfy</b> from the App Store on your iPhone (Apple Watch uses the same app).</span></li>
          <li><span>Scan this code, or paste the topic link, to subscribe.</span></li>
          ${N.token_set ? `<li><span>This topic has an access token. Add the same token in ntfy under the subscription's authentication. The token is never shown in a notification.</span></li>` : ""}
        </ol></div></div>` : `<p class="fine" style="margin:12px 0 0">Turn this on, then scan the QR code in the ntfy iOS app to subscribe. You can use the public server at ntfy.sh or your own.</p>`) +
    `<label class="f" for="ntfyServer">ntfy server</label><input class="input mono" id="ntfyServer" value="${esc(server)}" ${can ? "" : "disabled"} autocapitalize="off" spellcheck="false">
    <label class="f" for="ntfyTopic">Topic</label><input class="input mono" id="ntfyTopic" value="${esc(N.topic || "")}" ${can ? "" : "disabled"} autocapitalize="off" spellcheck="false">
    <label class="f" for="ntfyToken">Access token ${N.token_set ? "(saved · leave blank to keep)" : "(optional)"}</label><input class="input mono" id="ntfyToken" type="password" autocomplete="off" placeholder="${N.token_set ? "•••••••• (saved)" : "optional"}" ${can ? "" : "disabled"}>
    <div class="err" id="ntfyErr"></div>
    <div style="display:flex;gap:8px;margin-top:12px;flex-wrap:wrap"><button class="btn ghost" id="ntfySave"${can ? "" : " disabled"}>Save</button>
      <button class="btn ghost" id="ntfyNew"${can ? "" : " disabled"}>New topic</button>
      ${N.token_set ? `<button class="btn ghost" id="ntfyClearTok"${can ? "" : " disabled"}>Remove token</button>` : ""}</div>
    <div class="toggles" style="margin-top:16px">${kinds.map(k => `<div class="tg-row"><div class="tg-ic">${ic(KIND_ICON[k.kind] || "bell", "sm")}</div><div class="tg-t"><b>${esc(k.label)}</b><span>${esc(k.desc)}</span></div>${sw("nk-" + k.kind, k.on, !can || !N.enabled, k.label)}</div>`).join("")}</div>
    <div class="set-foot"><button class="btn ghost" id="ntfyTest"${!can || !N.enabled ? " disabled" : ""}>${ic("bell-ring", "sm")}Send test</button></div>`;
  const swOn = $("#ntfySw"); if (swOn) swOn.onclick = async () => {
    swOn.disabled = true;
    try { S.ntfy = await api("/api/ntfy", { method: "POST", body: { enabled: !N.enabled, server: ($("#ntfyServer") || {}).value } }); toast(!N.enabled ? "iPhone alerts are on. Subscribe with the QR code." : "iPhone alerts are off"); }
    catch (e) { toast(e.message, "bad"); }
    ntfyUI();
  };
  const save = $("#ntfySave"); if (save) save.onclick = async () => {
    const token = ($("#ntfyToken") || {}).value || "";
    const body = { server: ($("#ntfyServer") || {}).value, topic: ($("#ntfyTopic") || {}).value };
    if (token) body.token = token;
    save.disabled = true;
    try { S.ntfy = await api("/api/ntfy", { method: "POST", body }); toast("Saved"); ntfyUI(); }
    catch (e) { $("#ntfyErr").textContent = e.message; save.disabled = false; }
  };
  const neu = $("#ntfyNew"); if (neu) neu.onclick = async () => {
    if (!await confirmDialog("Generate a new topic?", "The old topic stops getting alerts. You'll need to subscribe again in the ntfy app with the new QR code.", "New topic")) return;
    try { S.ntfy = await api("/api/ntfy", { method: "POST", body: { new_topic: true } }); toast("New topic ready · re-subscribe in ntfy"); ntfyUI(); }
    catch (e) { toast(e.message, "bad"); }
  };
  const ct = $("#ntfyClearTok"); if (ct) ct.onclick = async () => {
    try { S.ntfy = await api("/api/ntfy", { method: "POST", body: { clear_token: true } }); toast("Access token removed"); ntfyUI(); }
    catch (e) { toast(e.message, "bad"); }
  };
  const copy = $("#ntfyCopy"); if (copy) copy.onclick = (e) => copyLink(sub, e.currentTarget);
  $$(".tg-row .switch", el).forEach(b => { if (!b.id.startsWith("nk-")) return;
    b.onclick = async () => {
      const on = b.getAttribute("aria-checked") !== "true"; b.setAttribute("aria-checked", on); b.disabled = true;
      try { S.ntfy = await api("/api/ntfy", { method: "POST", body: { kinds: { [b.id.slice(3)]: on } } }); } catch (e) { toast(e.message, "bad"); }
      ntfyUI();
    };
  });
  const test = $("#ntfyTest"); if (test) test.onclick = async () => {
    test.disabled = true;
    try { await api("/api/ntfy/test", { method: "POST", body: {} }); toast("Test sent to ntfy"); }
    catch (e) { toast(e.message, "bad"); }
    test.disabled = false;
  };
}

// Add these helpers inside the existing app.js closure.
// Uptime KPI only. Keep backend uptime.human unchanged for other views.
function mwUptime(u) {
  u = u || {};
  if (!isNum(u.seconds)) return u.human || "—";
  const s = Math.max(0, Math.floor(Number(u.seconds)));
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  if (d >= 1) return d + "d " + h + "h";
  if (h >= 1) return h + "h " + m + "m";
  return m + "m";
}

// Compact decimal units for the four Lottery stats.
function mwCompact(v) {
  if (!isNum(v)) return "—";
  v = Number(v);
  const units = ["", "K", "M", "B", "T", "Q", "Qi", "Sx", "Sp"];
  if (v < 1000) return fmt(v);
  let i = 0;
  while (v >= 1000 && i < units.length - 1) { v /= 1000; i++; }
  let rounded = v < 100 ? Number(v.toFixed(1)) : Math.round(v);
  if (rounded >= 1000 && i < units.length - 1) { rounded = 1; i++; }
  return String(rounded) + units[i];
}
function mwTime(y) {
  if (!isNum(y) || y <= 0) return "—";
  if (y < 1 / 12) return Math.round(y * 365) + " days";
  if (y < 2) return (y * 12).toFixed(0) + " months";
  if (Math.round(y) < 10000) return fmt(Math.round(y)) + " years";
  return mwCompact(y) + " years";
}
function mwUSD(v) {
  if (!isNum(v) || v <= 0) return "—";
  return Number(v) < 1000000 ? usd(v) : "$" + mwCompact(v);
}

function mwEndpoint(raw) {
  let s = String(raw || "").trim();
  if (!s) return null;
  let scheme = "";
  const sm = s.match(/^([a-z][a-z0-9+.-]*):\/\//i);
  if (sm) { scheme = sm[1].toLowerCase(); s = s.slice(sm[0].length); }
  // Ignore any user info, path, query or fragment. Never display credentials or payout data.
  s = s.split(/[/?#]/)[0];
  if (s.includes("@")) s = s.slice(s.lastIndexOf("@") + 1);
  let host = "", port = "";
  if (s.startsWith("[")) {
    const end = s.indexOf("]");
    if (end < 0) return null;
    host = s.slice(0, end + 1);
    const rest = s.slice(end + 1);
    if (rest.startsWith(":")) port = rest.slice(1);
  } else {
    const parts = s.split(":");
    host = parts[0];
    if (parts.length === 2) port = parts[1];
  }
  host = host.toLowerCase().replace(/\.$/, "");
  if (!host || !/^[a-z0-9.\[\]:-]+$/.test(host)) return null;
  if (!/^\d+$/.test(port)) port = "";
  return { scheme, host, port, address: host + (port ? ":" + port : "") };
}

function mwPoolName(host) {
  const names = [
    ["ckpool.org", "ckpool"],
    ["public-pool.io", "Public Pool"],
    ["braiins.com", "Braiins"],
    ["slushpool.com", "Braiins"],
    ["f2pool.com", "F2Pool"],
    ["antpool.com", "AntPool"],
    ["viabtc.com", "ViaBTC"],
    ["foundrydigital.com", "Foundry USA"]
  ];
  for (const [domain, name] of names) {
    if (host === domain || host.endsWith("." + domain)) return name;
  }
  return host;
}

function mwPool(d, mining) {
  const ps = (d && d.pools) || [];
  const ap = ps.find(p => p.stratum_active) || ps.find(p => String(p.status || "").toLowerCase() === "alive");
  let ep = ap ? mwEndpoint(ap.url) : null;
  const reported = ap ? mwEndpoint(ap.stratum_url) : null;
  if (!ep) ep = reported;
  else if (reported && reported.host === ep.host) {
    ep = { ...ep, port: ep.port || reported.port, scheme: ep.scheme || reported.scheme };
    ep.address = ep.host + (ep.port ? ":" + ep.port : "");
  }
  if (!ep) {
    const h = mining && mining.height;
    ep = h ? (mwEndpoint(h.pool_url) || mwEndpoint(h.pool)) : null;
  }
  if (!ep) return { label: "—", address: "", title: "" };

  const relay = ap && ap.relay;
  const protocol = p => p === "sv2" ? "SV2" : p === "sv1" ? "SV1" : "";
  let label;
  if (relay) {
    const up = mwEndpoint(relay.upstream);
    const proto = protocol(relay.protocol);
    const suffix = proto ? " (" + proto + ")" : "";
    label = up ? "Pi relay → " + mwPoolName(up.host) + suffix : "Pi relay" + suffix;
    return {
      label: label,
      address: ep.host,
      title: label + "\n" + ep.address + (up ? "\nUpstream: " + up.address : "\nUpstream unknown")
    };
  }
  const directSV2 = ep.scheme.indexOf("stratum2+") === 0;
  label = mwPoolName(ep.host) + (directSV2 ? " (SV2)" : "");
  // For an unmapped host, avoid printing the same host twice.
  const secondary = label === ep.host
    ? (ep.port ? "Port " + ep.port : "")
    : ep.address;
  return { label, address: secondary, title: label + "\n" + ep.address };
}

function mwPoolHTML(p) {
  return '<div class="mw-pool" title="' + esc(p.title) + '">' +
    '<span>Pool</span><b>' + esc(p.label) + '</b>' +
    (p.address ? '<span class="mw-pool-address">' + esc(p.address) + '</span>' : '') +
    '</div>';
}

// Fit KPI values to the actual tile width. Units stay at least 12px.
function mwFitKPIs() {
  document.querySelectorAll(".app .vitals .tile").forEach(tile => {
    const val = tile.querySelector(".val");
    if (!val || !tile.getClientRects().length) return;
    val.style.removeProperty("--mw-fit");
    val.removeAttribute("data-fit");
    const phone = tile.closest('.app[data-d="iphone"]');
    const base = parseFloat(getComputedStyle(val).fontSize);
    const width = () => {
      const kids = [...val.children].filter(k => k.getClientRects().length);
      let w = 0;
      kids.forEach(k => {
        const r = document.createRange(); r.selectNodeContents(k);
        w += r.getBoundingClientRect().width;
        w += parseFloat(getComputedStyle(k).marginLeft) || 0;
      });
      return w;
    };
    const unit = val.querySelector(".unit");
    // Preserve the normal KPI appearance unless the value actually needs more room.
    if (width() > val.clientWidth + 0.5) {
      let size = base;
      val.setAttribute("data-fit", "");
      const min = phone ? 22 : 20;
      while (size > min && width() > val.clientWidth + 0.5) {
        size = Math.max(min, size - 1);
        val.style.setProperty("--mw-fit", size + "px");
      }
    }
    const sub = tile.querySelector(".sub");
    if (sub) {
      const full = sub.querySelector(".mw-full"), short = sub.querySelector(".mw-short");
      if (full && short) sub.title = (getComputedStyle(short).display !== "none" ? short : full).textContent.trim();
      else sub.title = sub.textContent.trim();
    }
    val.title = val.textContent.trim() + (unit ? "" : "");
  });
  const hero = document.querySelector(".app .hero .hv");
  if (hero) {
    hero.style.removeProperty("font-size");
    // Only lower the hero size in exceptional cases.
    const parent = hero.parentElement;
    const top = hero.closest(".hero-top");
    if (parent && top) {
      let size = parseFloat(getComputedStyle(hero).fontSize);
      const side = top.querySelector(".hero-side");
      const sideW = side && getComputedStyle(side).display !== "none" ? side.getBoundingClientRect().width + 16 : 0;
      const available = top.clientWidth - sideW;
      const measure = () => [...hero.children].filter(k => !k.hidden && k.getClientRects().length).reduce((n,k) => {
        const r=document.createRange(); r.selectNodeContents(k);
        return n + r.getBoundingClientRect().width + (parseFloat(getComputedStyle(k).marginLeft)||0) +
          (k.classList.contains("delta") ? 16 : 0);
      },0);
      while (size > 36 && measure() > available + 0.5) {
        size -= 1;
        hero.style.fontSize = size + "px";
      }
    }
  }
}

// Pool & shares rows render each pool independently, including standby pools.
function mwPoolRowHTML(p, worker) {
  const info = mwPool({ pools: [Object.assign({}, p, { stratum_active: true })] }, null);
  let address = info.title ? (info.title.split("\n")[1] || "") : "";
  if (p.relay) {
    const ep = mwEndpoint(p.relay.endpoint);
    if (ep) address = ep.address;
  }
  if (address === info.label) address = "";
  // Narrow screens hide only the port; the tooltip always keeps the full host:port.
  const endpoint = mwEndpoint(address);
  const shown = endpoint && endpoint.port
    ? esc(endpoint.host) + '<span class="mw-row-port">:' + esc(endpoint.port) + '</span>'
    : esc(address);
  const title = address && (info.title || "").indexOf(address) < 0 ? info.title + " | " + address : info.title;
  return '<div class="pu mw-pool-row" title="' + esc(title) + '">' +
    '<div class="url mw-row-label">' + esc(info.label) + '</div>' +
    '<div class="mw-row-sub">' +
    (address ? '<span class="mw-row-address" title="' + esc(address) + '">' + shown + '</span>' : '') +
    '<div class="wk">' + esc(worker) + '</div></div></div>';
}

function mwLegendCount(color, name, n) {
  return '<span title="' + esc(name + " " + fmt(n)) + '"><i style="background:' + color + '"></i>' +
    '<span class="mw-count">' + esc(name) + ' <span class="mw-count-full">' + fmt(n) + '</span><span class="mw-count-short">' + mwCompact(n) + '</span></span></span>';
}

/* ---------- lottery/mining cleanup: formatting and data access ---------- */
function lcTrim(s) {
  return s.indexOf(".") >= 0 ? s.replace(/0+$/, "").replace(/\.$/, "") : s;
}
function lcUnit(v, d) {
  // Compact units K, M, G, T, P. Up to d decimals below 10. Never rounds up into the next unit (999.99K stays 999.99K).
  if (!isNum(v) || v <= 0) return "—";
  v = +v;
  let i = 0;
  while (v >= 1000 && i < SFX.length - 1) { v /= 1000; i++; }
  if (!i) return fmt(Math.round(v));
  let dg = v < 10 ? d : v < 100 ? Math.min(d, 1) : 0;
  let s = v.toFixed(dg);
  if (parseFloat(s) >= 1000) s = v.toFixed(2);
  return lcTrim(s) + SFX[i];
}
function lcHashes(v) {
  // Same compact units as Tickets today (K, M, B, T, Q, Qi). Keeps 999.99Q instead of rounding to 1Qi.
  if (!isNum(v) || v <= 0) return "—";
  v = +v;
  const units = ["", "K", "M", "B", "T", "Q", "Qi", "Sx", "Sp"];
  if (v < 1000) return fmt(Math.round(v));
  let i = 0;
  while (v >= 1000 && i < units.length - 1) { v /= 1000; i++; }
  let dg = v < 100 ? 1 : 0;
  let t = v.toFixed(dg);
  if (parseFloat(t) >= 1000) t = v.toFixed(2);
  if (parseFloat(t) >= 1000 && i < units.length - 1) { i++; t = "1"; }
  return lcTrim(t) + units[i];
}
function lcOneIn(x) { return isNum(x) && x > 0 ? "~1 in " + mwCompact(x) : "—"; }
function lcDown(sec) {
  // "42m", "1h", "1h 05m", "23h"
  sec = Math.max(0, Math.round(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60);
  if (h && m) return h + "h " + String(m).padStart(2, "0") + "m";
  if (h) return h + "h";
  return Math.max(1, m) + "m";
}
function lcTick(v) {
  // Axis ticks: "127K", "1M", "12.7M", "1.27G", "127T". 3 significant digits.
  if (!isNum(v) || v <= 0) return "";
  v = +v;
  let i = 0;
  while (v >= 999.5 && i < SFX.length - 1) { v /= 1000; i++; }
  if (!i) return fmt(Math.round(v));
  const dg = v < 9.995 ? 2 : v < 99.95 ? 1 : 0;
  return lcTrim(v.toFixed(dg)) + SFX[i];
}

// Data access: phase 1 backend fields, with the earlier proposed names as fallbacks.
function lcToday() { return (S.lot && S.lot.stats && S.lot.stats.today) || null; }
function lcHashesToday() {
  const st = S.lot && S.lot.stats;
  if (!st) return 0;
  if (isNum(st.tickets_today) && st.tickets_today > 0) return +st.tickets_today;
  const td = st.today;
  return td && isNum(td.hashes) ? +td.hashes : 0;
}
function lcHashesPerBlock() {
  const o = (S.lot && S.lot.odds) || {};
  if (isNum(o.hashes_per_block) && o.hashes_per_block > 0) return +o.hashes_per_block;
  const bd = (S.lot && S.lot.difficulty) || o.difficulty || 0;
  return bd > 0 ? bd * 4294967296 : 0;
}
function lcDowntime() {
  // {sec, missed} or null when unknown. sec 0 = no downtime today.
  const td = lcToday();
  if (!td) return null;
  let sec = null;
  const dt = S.lot && S.lot.stats && S.lot.stats.downtime_today; // a41ee29 backend
  if (dt && isNum(dt.offline_sec)) sec = Math.max(0, +dt.offline_sec);
  else if (isNum(td.down_sec)) sec = +td.down_sec;
  else if (isNum(td.seen_sec) && isNum(td.online_sec)) sec = Math.max(0, td.seen_sec - td.online_sec);
  if (sec == null) return null;
  if (sec < 60) return { sec: 0, missed: 0 };
  let missed = dt && isNum(dt.missed_hashes) && dt.missed_hashes > 0 ? +dt.missed_hashes : (isNum(td.missed_hashes) ? +td.missed_hashes : 0);
  if (!missed) {
    const st = S.lot.stats;
    const rate = st.today_avg_ths > 0 ? st.today_avg_ths * 1e12 : ((S.lot.odds && S.lot.odds.hashrate_hs) || 0);
    missed = sec * rate;
  }
  return { sec, missed };
}
function lcPoolDifficulty() {
  const ap = activePool();
  if (!ap) return 0;
  if (isNum(ap.work_difficulty) && ap.work_difficulty > 0) return +ap.work_difficulty;
  if (isNum(ap.difficulty) && ap.difficulty > 0) return +ap.difficulty;
  if (isNum(ap.last_share_diff) && ap.last_share_diff > 0) return +ap.last_share_diff;
  return 0;
}
function lcShareHealth() {
  // New field: lottery.stats.share_health (delivered with /api/lottery and live.lottery) = { credited_pct, window_sec, warn }
  const h = S.lot && S.lot.stats && S.lot.stats.share_health;
  if (!h) return null;
  if (isNum(h.credited_pct)) return h.credited_pct > 0 ? h : null;
  // Backend: { available, h1{ratio, samples, span_sec}, since_boot{ratio}, h24, status: ok|warn|unknown }
  if (!h.available) return null;
  const w = h.h1 && h.h1.samples > 0 && isNum(h.h1.ratio) && (h.h1.ratio > 0 || h.status === "warn") ? h.h1 : h.since_boot;
  if (!w || !isNum(w.ratio) || (w.ratio <= 0 && !(h.status === "warn" && w.ratio === 0))) return null;
  return { credited_pct: w.ratio * 100, window_sec: Math.round(w.span_sec || 0), warn: h.status === "warn", status: h.status,
    source: w === h.h1 ? "h1" : "since_boot", h1: h.h1 || null };
}

function lcHealthDuration(sec) {
  sec = Math.max(0, Math.floor(isNum(sec) ? +sec : 0));
  if (sec < 60) return "less than 1 min";
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60);
  if (h && m) return h + "h " + m + " min";
  if (h) return h + "h";
  return m + " min";
}

// "last 8 min · full hour at 9:23 PM" until the rolling window is full.
function lcHealthWindow(w, fullSec = 3600) {
  const span = w && isNum(w.span_sec) ? Math.max(0, +w.span_sec) : 0;
  const complete = w && typeof w.complete === "boolean" ? w.complete : span >= fullSec;
  const day = fullSec >= 86400;
  if (complete) return { complete: true, text: day ? "last 24h" : "last 1h" };
  let text = span < 60 ? "under a minute of data" : "last " + lcHealthDuration(span);
  if (w && isNum(w.full_at) && +w.full_at > 0) {
    const d = new Date(+w.full_at * 1000);
    const time = d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
    const when = day ? d.toLocaleDateString("en-US", { month: "short", day: "numeric" }) + ", " + time : time;
    text += " · " + (day ? "full 24h at " : "full hour at ") + when;
  }
  return { complete: false, text };
}


const LC_POOL_DIFF_TIP = "Pool difficulty is the minimum difficulty the pool accepts for one share. It is not the difficulty of your last share.";

// Lottery: third line under Chance today, "Earned 335Q hashes so far · ~1 in 1.6M".
function lcEarnedLine() {
  const grid = $("#lotGrid");
  if (!grid || grid.querySelector(":scope > .v3-empty")) return;
  const first = grid.firstElementChild;
  if (!first) return;
  let line = first.querySelector(".lc-earned");
  if (!line) {
    line = document.createElement("div");
    line.className = "lc-earned";
    (first.querySelector(".sub") || first).after(line);
  }
  const h = lcHashesToday(), hpb = lcHashesPerBlock();
  if (h > 0 && hpb > 0) {
    const oneIn = hpb / h;
    const ph = v3BP() === "iphone";
    line.innerHTML = '<span class="lc-earned-k">Earned</span> ' + (ph ? '<b>' + esc(lcHashes(h)) + '</b> so far' : '<b>' + esc(lcHashes(h)) + '</b> hashes so far · ') + '<b class="lc-e2">' + esc(lcOneIn(oneIn)) + '</b>';
    line.title = fmt(Math.round(h)) + " hashes today · about 1 in " + fmt(Math.round(oneIn)) + " chance earned so far today";
  } else {
    line.innerHTML = '<span class="lc-earned-k">Earned</span>—';
    line.title = "No hashes counted yet today";
  }
}

// Pool & shares: share health line under the accepted/stale/rejected strip.
function lcHealthLine(off) {
  const line = $("#lcHealth");
  if (!line) return;
  const h = lcShareHealth();
  let cls = "", txt = "", tip = "";
  if (off) {
    cls = "off"; txt = "Share health unavailable while the miner is offline";
  } else if (!h) {
    cls = "off"; txt = "Share health · waiting for pool data";
  } else {
    const p = (+h.credited_pct).toFixed(2) + "%";
    let win;
    if (h.source) win = lcHealthWindow(h.h1, 3600);
    else if (isNum(h.window_sec) && +h.window_sec > 0) win = lcHealthWindow({ span_sec: +h.window_sec }, 3600);
    else win = { complete: false, text: "" };
    if (h.warn) {
      cls = "warn";
      const dur = lcDown(h.source === "h1" && win.complete ? 3600 : (h.window_sec || 3600));
      txt = 'Pool credited <b>' + p + '</b> of the work the miner reports · rejected or stale shares above 2% for ' + dur;
      tip = "Rejected and stale shares were above 2% of submitted work over the last hour. Check the pool connection and the relay.";
    } else {
      cls = "ok";
      txt = 'Pool credited <b>' + p + '</b> of the work the miner reports';
      if (h.source === "since_boot") {
        tip = "Credited ÷ the work the miner reports, since the miner started.";
        if (win.text) tip += " Rolling window: " + win.text + ".";
        if (!win.complete) tip += " Warnings wait for a full hour of data.";
      } else if (win.complete) {
        tip = "Last hour: credited ÷ the work the miner reports.";
      } else {
        const w = h.source ? h.h1 : { span_sec: h.window_sec };
        const span = w && isNum(w.span_sec) ? Math.max(0, +w.span_sec) : 0;
        const minutes = Math.floor(span / 60);
        const fullAt = w && isNum(w.full_at) && +w.full_at > 0 ? +w.full_at * 1000 : Date.now() + Math.max(0, 3600 - span) * 1000;
        const time = new Date(fullAt).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", hour12: true }).replace(/[\u00a0\u202f]/g, " ");
        tip = "Credited ÷ the work the miner reports. Showing the last " + minutes + " min; a full 1-hour window is ready at " + time + ". Warnings wait for a full hour of data.";
      }
    }
    const hw = h.h1;
    if (h.source && hw && hw.samples > 0 && isNum(hw.ratio) && hw.ratio > 0 && hw.ratio < 0.98) {
      const note = "Miner reports about " + Math.round((1 / hw.ratio - 1) * 100) + "% more than its shares prove (firmware estimate)";
      txt += '<br>' + esc(note);
      tip += " " + note + ".";
    }
    tip += " A warning needs rejected and stale shares above 2% of submitted work for a full hour, with both halves above 2%.";
  }
  line.className = "lc-health " + cls;
  line.innerHTML = '<i></i><span>' + txt + '</span>';
  line.removeAttribute("title");
  line.dataset.tip = tip;
  if (tip) line.setAttribute("aria-describedby", "lcHealthTip");
  else line.removeAttribute("aria-describedby");
  lcSyncHealthTip(line);
}

// Closest-call meter scale (lottery/mining cleanup). The bar is a log scale of
// closeness from 1e-9 (left) to 1 (a block, right), so a tick for share
// difficulty v sits at (log10(v / D) + 9) / 9. The left edge is D × 1e-9, which
// moves with the network difficulty. Only decade ticks (1×10ⁿ) strictly inside
// the axis are candidates; a tick is dropped when it is closer than 6% of the
// axis to either end (12% on iPhone) or its label would come within 12px of the
// start label, the end label or a tick already placed. A small "log" tag sits
// before the start label. Recomputed on render, on resize and after fonts load.
const LC_LOG_TIP = "Log scale: each equal step multiplies difficulty by 10. The axis starts at one billionth of the block difficulty.";
function lcMeterPos(shareDiff, blockDiff) {
  return Math.max(0, Math.min(100, (Math.log10(shareDiff / blockDiff) + 9) / 9 * 100));
}
// lotScaleTicks(blockDiff, {width, fontSize, phone}) → {start, end, ticks:[{v, pos, txt}]}
function lotScaleTicks(bd, o = {}) {
  const out = { start: 0, startTxt: "", endTxt: "block", ticks: [] };
  if (!isNum(bd) || bd <= 0) return out;
  bd = +bd;
  const W = o.width || 600;
  const fs = o.fontSize || 12;
  const cw = fs * 0.6;
  const width = (s) => s.length * cw;
  const start = bd / 1e9;
  out.start = start;
  out.startTxt = lcTick(start);
  out.endTxt = "block · " + lcTick(bd);
  const cands = [];
  for (let e = 3; e <= 30; e++) {
    const v = Math.pow(10, e);
    if (v <= start * 1.0001 || v >= bd * 0.9999) continue;
    cands.push({ v, pos: lcMeterPos(v, bd), txt: lcTick(v) });
  }
  const GAP = 12;
  const logW = width("log") + 6;
  const leftBound = logW + width(out.startTxt) + GAP;
  const rightBound = W - width(out.endTxt) - GAP;
  const placed = [];
  const fits = (c) => {
    const x = c.pos / 100 * W, hw = width(c.txt) / 2;
    if (x - hw < leftBound || x + hw > rightBound) return false;
    return placed.every(p => Math.abs(p.pos / 100 * W - x) >= width(p.txt) / 2 + hw + GAP);
  };
  const minPct = o.phone ? 12 : 6;
  for (const c of cands) {
    if (c.pos < minPct || c.pos > 100 - minPct) continue;
    if (fits(c)) placed.push(c);
  }
  placed.sort((a, b) => a.pos - b.pos);
  out.ticks = placed;
  out.logW = logW;
  return out;
}
function lcMeter() {
  const meter = $("#lotMeter"), scale = meter && meter.querySelector(".scale"), track = meter && meter.querySelector(".track");
  if (!scale || !track) return;
  const bd = +(S.lot && S.lot.difficulty) || 0;
  scale.classList.add("lc-scale");
  track.querySelectorAll(".mk").forEach(m => m.remove());
  const logTag = '<span class="lc-log" title="' + esc(LC_LOG_TIP) + '">log</span>';
  if (!(bd > 0)) {
    scale.innerHTML = logTag + '<span class="lc-tick lc-end">block</span>';
    return;
  }
  const m = lotScaleTicks(bd, {
    width: scale.clientWidth || 600,
    fontSize: parseFloat(getComputedStyle(scale).fontSize) || 12,
    phone: v3BP() === "iphone",
  });
  scale.innerHTML = logTag +
    '<span class="lc-tick lc-start" style="left:' + m.logW.toFixed(1) + 'px" title="' + esc(fmt(Math.round(m.start))) + '">' + esc(m.startTxt) + '</span>' +
    m.ticks.map(c => '<span class="lc-tick" style="left:' + c.pos.toFixed(2) + '%" title="' + esc(fmt(Math.round(c.v))) + '">' + esc(c.txt) + '</span>').join("") +
    '<span class="lc-tick lc-end" title="' + esc(fmt(Math.round(bd))) + '">' + esc(m.endTxt) + '</span>';
  m.ticks.forEach(c => { const i = document.createElement("i"); i.className = "mk"; i.style.left = c.pos.toFixed(2) + "%"; track.appendChild(i); });
}
let lcMeterT = 0;
if (typeof window !== "undefined" && window.addEventListener) {
  window.addEventListener("resize", () => { clearTimeout(lcMeterT); lcMeterT = setTimeout(lcMeter, 80); });
}
if (typeof document !== "undefined" && document.fonts) document.fonts.ready.then(lcMeter);

/* ---------------- lottery: odds, tickets, best shares, blocks feed, badges ---------------- */
const SFX = ["", "K", "M", "G", "T", "P", "E", "Z", "Y"];
function big(v, d = 1) { if (!isNum(v)) return "—"; v = +v; let i = 0; while (Math.abs(v) >= 1000 && i < SFX.length - 1) { v /= 1000; i++; } return (i ? v.toFixed(v < 10 ? d : 0) : fmt(v)) + SFX[i]; }
const WORDS = ["", " thousand", " million", " billion", " trillion", " quadrillion", " quintillion", " sextillion", " septillion"];
function words(v) { if (!isNum(v)) return "—"; v = +v; let i = 0; while (v >= 1000 && i < WORDS.length - 1) { v /= 1000; i++; } return (v < 10 ? v.toFixed(1) : Math.round(v)) + WORDS[i]; }
function oneIn(x) { return isNum(x) && x > 0 ? "1 in " + words(x) : "—"; }
function pct(p) { if (!isNum(p) || p <= 0) return "0%"; p *= 100; if (p >= 1) return p.toFixed(1) + "%"; if (p < 1e-8) return "<0.00000001%"; return p.toFixed(Math.min(8, 1 - Math.floor(Math.log10(p)))) + "%"; }
function yrs(y) { if (!isNum(y) || y <= 0) return "—"; if (y < 1 / 12) return Math.round(y * 365) + " days"; if (y < 2) return (y * 12).toFixed(0) + " months"; return words(y) + " years"; }
const usd = (v) => isNum(v) && v > 0 ? "$" + Math.round(v).toLocaleString() : "—";
const btc = (sat) => isNum(sat) ? (sat / 1e8).toFixed(3) + " BTC" : "—";
// PLACEHOLDER UI (per-user v2): Designer's v3.1 spec for the signed-in indicator, view-only
// tile state, Users card and login screen was not in /workspace/design/hashwatch/spec/ yet.
// These are the Dec 15 pieces wired into the v3.1 header only so the feature can be tested.
function showMinerAddress(el, hidden) {
  el.textContent = hidden ? "Owner's miner" : ((S.miner && S.miner.host) || (S.data && S.data.miner_host) || "—");
  el.classList.toggle("mono", !hidden);
  el.classList.toggle("owner-miner", hidden);
}
function minerIP(m) {
  if (m.kind === "remote") return "Preview";
  if (isUser() && !m.mine) return "Owner's miner";
  return esc(m.host || "");
}
function signedInPill() {
  if (isUser()) {
    const name = esc((S.state.user || {}).name || "");
    return isView() ? `<span class="pill view" data-pu="placeholder">View only · ${name}</span>` : `<span class="pill user-pill" data-pu="placeholder">${name}</span>`;
  }
  return isView() ? `<span class="pill view">View only</span>` : "";
}
// A user account (owner-made sign-in) is view-only on miners that aren't assigned to it.
const isUser = () => !!(S.state && S.state.role === "user");
const isView = () => !!(S.state && (S.state.view_only || (isUser() && !(S.miner && S.miner.mine))));
// Undecided features: one server switch each in internal/app/optional.go; their UI is tagged OPTIONAL:<name>.
const opt = (k) => !(S.state && S.state.optional && S.state.optional[k] === false);

async function loadLotto() {
  if (!S.miner || !$("#secLotto")) return;
  try { S.lot = await api("/api/lottery?miner=" + encodeURIComponent(S.miner.id)); LOTTO.update(); if (typeof MINING !== "undefined") MINING.update(); window.dispatchEvent(new CustomEvent("hw:lotto", { detail: { lottery: S.lot, minerId: S.miner && S.miner.id } })); } catch (e) {}
}
async function loadFeatures() {
  clearTimeout(S.featT);
  if (!S.miner) return;
  try { S.feat = await api("/api/features?miner=" + encodeURIComponent(S.miner.id)); } catch (e) { S.featT = setTimeout(loadFeatures, 30000); return; }
  autoCard(); if ($("#autoFeat")) autoSetUI(); if ($("#funSet")) funSetUI();
  S.featT = setTimeout(loadFeatures, 30000);
}
const LOTTO = {
  build: () => "",
  update: () => {
    const L = S.lot; if (!L || !$("#secLotto")) return;
    const o = L.odds || {}, st = L.stats || {}, net = L.net || {}, rw = L.reward;
    const netAge = isNum(net.network_age) ? (S.netFetchedAt ? Date.now() / 1000 - S.netFetchedAt : net.network_age) : null;
    const stale = net.network_stale || (isNum(netAge) && netAge > 15 * 60);
    if ($("#lotMeta")) {
      $("#lotMeta").innerHTML = !net.network_on ? "Network data off"
        : L.difficulty ? `difficulty ${big(L.difficulty, 0)}${stale ? ' · <span style="color:var(--warn)">stale</span>' : isNum(netAge) ? " · " + (netAge < 60 ? Math.max(0, Math.floor(netAge)) + "s ago" : rel(Date.now() / 1000 - netAge)) : ""}`
        : "waiting…";
    }
    if ($("#lotLive")) $("#lotLive").innerHTML = net.ws_live ? v3pill("Live", "live") : "";

    // Progress meter using v0.9.11 log scale: (log10(closeness) + 9) / 9 * 100
    const best = MINING.best() || o.best_share || 0;
    const cl = isNum(o.best_share_closeness) ? +o.best_share_closeness : (best > 0 && L.difficulty > 0 ? best / L.difficulty : 0);
    const w = cl > 0 ? Math.max(1.5, Math.min(100, (Math.log10(cl) + 9) / 9 * 100)) : 0;
    if ($("#lotMeter")) {
      $("#lotMeter").innerHTML = `<div class="mh"><div><div class="lab">${v3ic("target")}Best share vs. a winning ticket</div><div class="mv"><b>${cl > 0 ? pct(cl) : "—"}</b><span>of a winning ticket</span></div></div><div class="mr"><span>Best share</span><b>${best > 0 ? big(best, 2) : "—"}</b><span>Block needs</span><b>${L.difficulty ? big(L.difficulty, 0) : "—"}</b></div></div>
        <div class="track"><div class="fl" style="width:${w.toFixed(2)}%"></div><em class="knob" style="left:${w.toFixed(2)}%"></em></div>
        <div class="scale lc-scale"></div>`;
      lcMeter();
    }

    const minerOn = !(S.data && S.data.ok === false) && o.hashrate_hs > 0;
    const has = o.difficulty > 0 && minerOn;
    if ($("#lotGrid")) {
      if (!net.network_on) {
        $("#lotGrid").innerHTML = `<div class="v3-empty" style="grid-column:1/-1"><b>Network data is off</b><span>Turn it on in <a href="#/settings">Settings › Privacy</a> for live odds.</span></div>`;
      } else {
        $("#lotGrid").innerHTML = `
          <div><div class="lab">${v3ic("ticket")}Chance today</div><div class="lv a" title="${esc(has ? oneIn(o.one_in_per_day) : "—")}">${has ? "1 in " + mwCompact(o.one_in_per_day) : "—"}</div><div class="sub">${has ? `${pct(o.per_day)}/day · ${pct(o.per_year)}/year` : "waiting for data"}</div></div>
          <div><div class="lab">${v3ic("clock")}Time to block</div><div class="lv" title="${esc(has ? yrs(o.years_per_block) : "—")}">${has ? mwTime(o.years_per_block) : "—"}</div><div class="sub">${has ? `average at ${fmt(o.hashrate_hs / 1e12, 2)} TH/s` : "—"}</div></div>
          <div><div class="lab">${v3ic("zap")}Tickets today</div><div class="lv" title="${esc(words(st.tickets_today))}">${lcHashes(st.tickets_today)}</div><div class="sub">1 hash = 1 ticket</div></div>
          <div><div class="lab">${v3ic("box")}Block reward</div><div class="lv" title="${esc(rw ? (rw.usd ? usd(rw.usd) : btc(rw.total_sat)) : "—")}">${rw ? (rw.usd ? mwUSD(rw.usd) : btc(rw.total_sat)) : "—"}</div><div class="sub">${rw ? `${btc(rw.subsidy_sat)} + fees${rw.usd ? " · " + usd(rw.price_usd) + "/BTC" : ""}` : "—"}</div></div>`;
      }
    }

    lcEarnedLine();

    const lb = (st.leaderboard || []).filter(s => isNum(s.diff) && +s.diff > 0).slice(0, 3);
    const bestHTML = lb.length
      ? lb.map((s, i) => `<div class="bs"><i>${i + 1}</i><b>${big(s.diff, 2)}</b><span class="t" title="${esc(absTime(s.t))}"><span class="mw-day-full">${esc(dayLabel(s.t))}</span><span class="mw-day-short">${esc(mwDay(s.t))}</span></span></div>`).join("")
      : `<div class="v3-empty">No best shares yet</div>`;
    if ($("#lotBestDesk")) $("#lotBestDesk").innerHTML = bestHTML;
    if ($("#feedBest")) $("#feedBest").innerHTML = bestHTML;
    if ($("#feedMiles")) $("#feedMiles").innerHTML = v3MilestonesHTML(best);


    DASH.updateVitals();
    if (S.route === "badges") updateBadgesSheet();
  },
};

/* ---------------- automations chips in Controls ---------------- */
const AUTO_ROWS = [["schedule", "calendar-clock", "Schedule"], ["failover", "network", "Failover"], ["light", "lightbulb", "Light effects"]];
function autoOn(o, k) { if (!o) return false; if (k === "light") return !!(o.light && ((opt("status_lamp") && o.light.lamp) || o.light.celebrate || (opt("best_flash") && o.light.best_flash))); return !!(o[k] && o[k].on); }
function autoCard() {
  const el = $("#ctlAutos"); if (!el) return;
  const o = (S.feat && S.feat.opts) || {};
  const chip = (k, label) => {
    const on = autoOn(o, k);
    return `<span class="au${on ? " on" : ""}"><i></i>${label} <b>${on ? "On" : "Off"}</b></span>`;
  };
  el.innerHTML = `<span class="al">Automations</span>${chip("schedule", "Schedule")}${chip("failover", "Failover")}${chip("light", "Light effects")}`;
}

/* ---------------- block celebration: falling gold Bitcoins ----------------
   Sprites are the 3D gold glyph from the Camaro wallpaper video (same three.js geometry, material, lights and studio HDR),
   pre-rendered at 24 tumble angles (one end-over-end flip) into a 6x4 sheet of 128px cells. Drawn on a canvas with rAF. */
const COIN = { url: "/assets/icons/btc-coin-sprites.webp", cell: 128, cols: 6, n: 24, img: null, soft: null, glint: null, ready: false, wait: [] };
function coinSheet(cb) {
  if (COIN.ready) return cb();
  COIN.wait.push(cb); if (COIN.img) return;
  const im = new Image(); COIN.img = im; im.decoding = "async";
  im.onload = () => {
    // soft copy for the near, out-of-focus coins: downscale then upscale (a cheap blur that works in every browser)
    const w = im.naturalWidth, h = im.naturalHeight, k = 0.3, a = document.createElement("canvas"), b = document.createElement("canvas");
    a.width = Math.round(w * k); a.height = Math.round(h * k); a.getContext("2d").drawImage(im, 0, 0, a.width, a.height);
    b.width = w; b.height = h; const bx = b.getContext("2d"); bx.imageSmoothingQuality = "high"; bx.drawImage(a, 0, 0, w, h); COIN.soft = b;
    const g = document.createElement("canvas"); g.width = g.height = 64; const gx = g.getContext("2d"), rg = gx.createRadialGradient(32, 32, 0, 32, 32, 32);
    rg.addColorStop(0, "rgba(255,255,240,1)"); rg.addColorStop(.18, "rgba(255,236,170,.7)"); rg.addColorStop(1, "rgba(255,200,90,0)");
    gx.fillStyle = rg; gx.fillRect(0, 0, 64, 64); gx.fillStyle = "rgba(255,255,245,.9)"; gx.fillRect(30.5, 2, 3, 60); gx.fillRect(2, 30.5, 60, 3); COIN.glint = g;
    COIN.ready = true; COIN.wait.splice(0).forEach(f => f());
  };
  im.onerror = () => { COIN.wait.length = 0; COIN.img = null; };
  im.src = COIN.url;
}
// host: positioned element to fill. layers: [back canvas, front canvas or null]. origin(): burst point in host px.
function coinShower(back, front, o) {
  const host = back.parentElement, cx = [back, front].filter(Boolean).map(c => c.getContext("2d"));
  const P = [], R = (a, b) => a + Math.random() * (b - a);
  let W = 0, H = 0, dpr = 1, t = 0, last = 0, spawnAcc = 0, raf = 0, dead = false;
  const size = () => { dpr = Math.min(2, window.devicePixelRatio || 1); W = host.clientWidth; H = host.clientHeight;
    [back, front].forEach(c => { if (!c) return; c.width = Math.round(W * dpr); c.height = Math.round(H * dpr); }); };
  size(); const onR = () => size(); window.addEventListener("resize", onR);
  const sc = () => Math.max(.55, Math.min(1.25, H / 900));               // physics scale so phones and big screens feel the same
  const coin = (x, y, vx, vy, burst) => {
    const z = Math.random() ** 1.15, near = !burst && front && Math.random() < o.near;   // most coins far/mid, a few big blurred ones up front
    const zz = near ? R(.9, 1) : z, sz = near ? R(o.max * .95, o.max * 1.25) : o.min + (o.max - o.min) * zz;
    P.push({ x, y, vx, vy, sz, near, burst, age: 0,
      vt: (o.vt * (.62 + .55 * zz)) * sc(),                                // terminal fall speed: small/far coins drift, near ones drop faster (parallax)
      fl: Math.random() * o.frames, fs: (burst ? R(2.2, 3.6) : R(.7, 1.9)) * (Math.random() < .5 ? -1 : 1),   // end-over-end flips per second
      rot: R(-.6, .6), vr: R(-1.4, 1.4), sw: R(.6, 1.6), swA: R(18, 46) * (.5 + zz), ph: R(0, 6.28),
      a: near ? .62 : .72 + .28 * zz });
  };
  const burst = () => { const [ox, oy] = o.origin(), s = sc();
    for (let i = 0; i < o.burst; i++) { const ang = -Math.PI / 2 + R(-1.05, 1.05), sp = R(.55, 1) * o.burstV * s;
      coin(ox + R(-30, 30), oy + R(-14, 14), Math.cos(ang) * sp * 1.15, Math.sin(ang) * sp, true); } };
  const tick = (now) => {
    if (dead) return;
    if (!back.isConnected) return stop();
    const dt = last ? Math.min(.033, (now - last) / 1000) : 1 / 60; last = now; t += dt;
    const g = o.g * sc(), fade = t < o.rain ? 1 : Math.max(0, 1 - (t - o.rain) / o.fadeOut);
    if (t < o.rain && P.length < o.cap) { spawnAcc += dt * o.rate * (t < .5 ? .4 : 1);
      while (spawnAcc >= 1 && P.length < o.cap) { spawnAcc--; coin(R(-20, W + 20), -o.max * 1.4, R(-40, 40), R(40, 140) * sc(), false); } }
    cx.forEach(c => { c.setTransform(1, 0, 0, 1, 0, 0); c.clearRect(0, 0, c.canvas.width, c.canvas.height); });
    for (let i = P.length - 1; i >= 0; i--) {
      const p = P[i]; p.age += dt;
      // drag ramps in: burst coins fly free like they were fired, then open up and flutter down like confetti
      const settle = p.burst ? Math.min(1, (p.age / 1.1) ** 2) : 1, k = .35 + (g / p.vt - .35) * settle;
      p.vy += (g - k * p.vy) * dt; p.vx += (-k * p.vx) * dt;
      const flut = Math.sin(p.age * p.sw * 2.4 + p.ph) * p.swA * settle;
      p.x += (p.vx + flut * p.sw) * dt; p.y += p.vy * dt;
      p.fl += p.fs * o.frames * dt * (p.burst ? 1 - .45 * settle : 1); p.rot += p.vr * dt * (p.burst ? 2.2 - 1.2 * settle : 1);
      if (p.y > H + p.sz * 1.5 || (p.age > 1 && (p.x < -200 || p.x > W + 200))) { P.splice(i, 1); continue; }
      const c = cx[p.near && cx[1] ? 1 : 0], f = ((Math.floor(p.fl) % o.frames) + o.frames) % o.frames;
      const sx = (f % COIN.cols) * COIN.cell, sy = Math.floor(f / COIN.cols) * COIN.cell;
      c.setTransform(dpr, 0, 0, dpr, 0, 0); c.translate(p.x, p.y); c.rotate(p.rot);
      c.globalAlpha = p.a * fade * Math.min(1, p.age * 6);
      c.drawImage(p.near ? COIN.soft : COIN.img, sx, sy, COIN.cell, COIN.cell, -p.sz / 2, -p.sz / 2, p.sz, p.sz);
      // glint: a quick star flash as the face swings toward the light (frames 0 and 12 are face-on)
      if (!p.near && p.sz > o.min + 8) { const fr = ((p.fl % 12) + 12) % 12, gl = Math.max(0, 1 - Math.min(fr, 12 - fr) / 1.1);
        if (gl > 0) { c.globalCompositeOperation = "lighter"; c.globalAlpha = gl * .75 * fade; const gs = p.sz * .9;
          c.rotate(-p.rot + .4); c.drawImage(COIN.glint, -p.sz * .22 - gs / 2, -p.sz * .26 - gs / 2, gs, gs); c.globalCompositeOperation = "source-over"; } }
    }
    if (t > o.rain + o.fadeOut || (t > o.rain && !P.length)) return stop();
    raf = requestAnimationFrame(tick);
  };
  const stop = () => { dead = true; cancelAnimationFrame(raf); window.removeEventListener("resize", onR);
    cx.forEach(c => { c.setTransform(1, 0, 0, 1, 0, 0); c.clearRect(0, 0, c.canvas.width, c.canvas.height); }); o.done && o.done(); };
  burst(); raf = requestAnimationFrame(tick);
  return { stop };
}
const COIN_BIG = { frames: 24, burst: 72, burstV: 1550, cap: 170, rate: 24, rain: 7, fadeOut: 1.2, min: 20, max: 56, near: .09, vt: 330, g: 1900 };
const COIN_BANNER = { frames: 24, burst: 22, burstV: 620, cap: 46, rate: 7, rain: 4.5, fadeOut: 1, min: 14, max: 30, near: 0, vt: 120, g: 900 };
const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

/* ---------------- block celebration: confetti + sound + flash ---------------- */
function chime() {
  if (S.feat && S.feat.fun && S.feat.fun.sound_off) return;
  try { const A = window.AudioContext || window.webkitAudioContext; const c = new A(); const t0 = c.currentTime;
    [523.25, 659.25, 783.99, 1046.5].forEach((f, i) => { const o = c.createOscillator(), g = c.createGain(); o.type = "triangle"; o.frequency.value = f;
      g.gain.setValueAtTime(0, t0 + i * .12); g.gain.linearRampToValueAtTime(.18, t0 + i * .12 + .02); g.gain.exponentialRampToValueAtTime(.001, t0 + i * .12 + .9);
      o.connect(g).connect(c.destination); o.start(t0 + i * .12); o.stop(t0 + i * .12 + 1); });
  } catch (e) {}
}
function bigCelebrate(b) {
  if ($("#bigCel")) return;
  const d = document.createElement("div"); d.id = "bigCel"; d.className = "big-cel"; d.setAttribute("role", "dialog"); d.setAttribute("aria-label", "Block found");
  const rw = S.lot && S.lot.reward;
  const still = reducedMotion();
  d.innerHTML = `<div class="bc-flash"></div><div class="bc-glow" aria-hidden="true"></div><canvas class="coins" aria-hidden="true"></canvas>
    <div class="bc-card"><div class="bc-ic"><img class="bc-coin" src="/assets/icons/btc-coin.webp" alt="" width="512" height="512"></div><div class="cel-k">Block found · <span data-rel="${b.t}">${rel(b.t)}</span></div>
      <h1>${esc(b.miner_name || "Your miner")} found a block!</h1>
      <p>${rw ? `About <b>${rw.usd ? usd(rw.usd) : btc(rw.total_sat)}</b> (${btc(rw.total_sat)}) is heading to your payout address.` : esc(b.body)}</p>
      <p class="fine">Odds were ${S.lot && S.lot.odds && S.lot.odds.one_in_per_block ? oneIn(S.lot.odds.one_in_per_block) + " per block" : "astronomical"}. Check your pool or wallet; the reward unlocks after 100 confirmations.</p>
      <div class="acts"><button class="btn accent lg" id="bcOk">Woohoo!</button></div></div>
    <canvas class="coins front" aria-hidden="true"></canvas>`;
  document.body.append(d); requestAnimationFrame(() => d.classList.add("on"));
  chime();
  let show = null;
  if (!still) coinSheet(() => { if (!d.isConnected) return; const card = $(".bc-card", d);
    show = coinShower($(".coins", d), $(".coins.front", d), Object.assign({}, COIN_BIG, { origin: () => { const r = card.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height * .32]; } })); });
  $("#bcOk").onclick = () => { LS.set("hw_block_ack", b.id); d.classList.remove("on"); setTimeout(() => { if (show) show.stop(); d.remove(); renderCelebrate(); }, 300); };
}

/* ---------------- settings: security ---------------- */
async function secLoad() { try { S.sec = await api("/api/security"); } catch (e) { return; } secUI(); }
function sessLoad() { sessUI(); }
function secUI() {
  const el = $("#secSet"); if (!el || !S.sec) return;
  const X = S.sec, locked = S.state.locked, need = !X.password_set;
  el.innerHTML = setH("shield-check", "Security", `Sign-in protection for ${esc(APP)} on your home network and Tailscale.`) +
    `<div class="toggles">
      <div class="tg-row"><div class="tg-ic">${ic("timer", "sm")}</div><div class="tg-t"><b>Lockout after wrong passwords</b><span>Always on. ${X.lockout.free_tries} tries, then a growing wait (up to ${X.lockout.max_lock_min} min). Wrong share links are also capped at ${X.lockout.remote_max} per ${X.lockout.remote_window_min} min in total.</span></div><span class="pill good">${ic("check", "sm")}On</span></div>
      <div class="tg-row"><div class="tg-ic">${ic("eye", "sm")}</div><div class="tg-t"><b>View-only password</b><span>${X.view_password_set ? "On · people who sign in with it can see everything but change nothing." : "A second password for family or friends at home or on your Tailscale: they can watch, but can't change the miner or settings."}</span></div><button class="btn ghost sm" id="vpBtn"${locked || need ? " disabled" : ""}>${X.view_password_set ? "Change" : "Set"}</button></div>
      <div class="tg-row"><div class="tg-ic">${ic("info", "sm")}</div><div class="tg-t"><b>App signing</b><span>${esc(X.signing_note)}</span></div></div>
    </div>`;
  const on = (id, f) => { const b = $("#" + id); if (b) b.onclick = f; };
  on("vpBtn", async () => { const pw = await promptDialog("View-only password", "Anyone who signs in with this can see the dashboard but can't change anything. Leave empty to remove it.", "View-only password", "password", "Save", true); if (pw == null) return;
    try { S.sec = await api("/api/security/view", { method: "POST", body: { password: pw } }); toast(pw ? "View-only password saved" : "View-only password removed"); secUI(); } catch (e) { toast(e.message, "bad"); } });
}
/* ---------------- settings: Users card (owner, admin only) ---------------- */
async function usersLoad() { if (!$("#usersSet")) return; try { S.users = (await api("/api/users")).users || []; } catch (e) { S.users = null; } usersUI(); }
const US = { open: null, menu: null, addOpen: null, addErr: null, addName: "", addMiners: [], saved: null };
function usersUI() {
  const el = $("#usersSet"); if (!el) return;
  const st = S.state, need = !st.auth_required, locked = st.locked || need, dis = locked ? " disabled" : "";
  const ms = (st.miners || []).filter(m => m.kind !== "remote"), U = S.users || [];
  const phone = isPhone();
  const nameOf = (id) => (ms.find(m => m.id === id) || {}).name || "a removed miner";
  const picks = (sel, attr) => ms.map(m => `<label class="pick"><input type="checkbox" ${attr}="${esc(m.id)}"${sel.includes(m.id) ? " checked" : ""}${dis}><span class="bx">${ic("check")}</span><span>${esc(m.name)}</span></label>`).join("");
  const minerChips = (u) => {
    if (u.disabled) return `<span class="k">Controls</span>` + (u.miners.length ? u.miners.map(id => `<span class="mchip">${esc(nameOf(id))}</span>`).join("") : `<span class="mchip none">No miners</span>`);
    if (!u.miners.length) return `<span class="mchip none">${ic("eye")}Watch only · no miners assigned</span>`;
    return `<span class="k">Controls</span>` + u.miners.map(id => `<span class="mchip"><i class="dot"></i>${esc(nameOf(id))}</span>`).join("");
  };
  const statusHTML = (u) => {
    if (u.disabled) return `<span class="st off"><i></i>Turned off</span>`;
    if (u.sessions) return `<span class="st sess"><i></i>${u.sessions}<span class="sx">&nbsp;signed in</span></span>`;
    return `<span class="st on"><i></i>Active</span>`;
  };
  const userRow = (u) => {
    const expanded = US.open === u.id;
    return `<div class="us-row${u.disabled ? " off" : ""}${expanded ? " open" : ""}${US.menu === u.id ? " menu" : ""}" data-u="${esc(u.id)}">
      <div class="us-main"><span class="av lg${u.disabled ? " off" : ""}">${esc(initials(u.name))}</span>
      <div class="us-t"><div class="us-n"><b>${esc(u.name)}</b><span class="us-role">User</span></div><div class="us-m">${minerChips(u)}</div></div>
      <div class="us-side">${statusHTML(u)}<button class="us-more" aria-label="Actions for ${esc(u.name)}" aria-expanded="${expanded || US.menu === u.id ? "true" : "false"}" data-menu="${esc(u.id)}"${dis}>${ic("ellipsis")}</button></div></div>
      ${expanded ? `<div class="us-edit"><span class="lbl">Can control</span><div class="us-picks">${picks(u.miners || [], "data-m")}</div>
        <div class="us-acts">${phone ? "" : `<button class="btn ghost sm" data-a="pw">${ic("key-round", "sm")}Reset password</button><button class="btn ghost sm" data-a="toggle">${ic(u.disabled ? "circle-check" : "lock", "sm")}${u.disabled ? "Turn on" : "Turn off"}</button><span class="grow"></span><button class="btn danger sm" data-a="del">Delete</button>`}${US.saved === u.id ? `<span class="saved">${ic("check")}Saved</span>` : ""}</div></div>` : ""}
    </div>`;
  };
  const ownerRow = `<div class="us-row owner"><div class="us-main"><span class="av lg owner">O</span><div class="us-t"><div class="us-n"><b>Owner</b><span class="us-role">Admin</span></div><div class="us-m"><span class="k">Controls</span><span class="mchip">All miners</span></div></div><div class="us-side"><span class="st on"><i></i>You</span><span style="width:32px"></span></div></div></div>`;
  const n = U.length;
  const addOpen = US.addOpen == null ? n === 0 : US.addOpen;
  const ae = US.addErr;
  const addForm = locked ? "" : `<details class="us-add"${addOpen ? " open" : ""}><summary><span class="pi">${ic("plus")}</span><span class="us-add-t">Add a user</span><span class="hint">Username, password and miners</span></summary>
    <form class="us-form" id="uaF" autocomplete="off"><div class="us-grid">
    <div><label class="f" for="uaN">Username</label><input class="input${ae && ae.field === "name" ? " bad" : ""}" id="uaN" maxlength="32" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="e.g. maria" value="${esc(US.addName)}">
    ${ae && ae.field === "name" ? `<div class="fld-msg">${ic("circle-alert")}${esc(ae.msg)}</div>` : `<div class="fld-msg hint">1–32 letters, numbers, spaces, dots, dashes or underscores.</div>`}</div>
    <div><label class="f" for="uaP">Password</label><div class="pw-wrap"><input class="input${ae && ae.field === "pw" ? " bad" : ""}" id="uaP" aria-describedby="uaPH" type="password" autocomplete="new-password">
    <button type="button" class="eye" aria-label="Show password">${ic("eye")}</button></div>
    ${ae && ae.field === "pw" ? `<div class="fld-msg" id="uaPH" role="alert">${ic("circle-alert")}${esc(ae.msg)}</div>` : `<div class="fld-msg hint" id="uaPH">At least 10 characters</div><div class="fld-msg hint">Must be different from the admin and view-only passwords.</div>`}</div></div>
    ${ae && ae.field === "form" ? `<div class="form-err" role="alert">${ic("circle-alert")}<span>${esc(ae.msg)}</span></div>` : ""}
    <span class="lbl">Can control <span class="opt">· optional. Without a tick they can watch every miner but change nothing.</span></span><div class="us-picks">${picks(US.addMiners, "data-nm")}</div>
    <div class="us-foot"><button type="button" class="btn ghost" id="uaCancel">Cancel</button><button class="btn accent">${ic("plus", "sm")}Add user</button></div></form></details>`;
  el.innerHTML = `<div class="set-h"><div class="set-ic">${ic("users")}</div><div class="set-t"><h2>Users</h2><p>Give someone their own sign-in. They can watch every miner and control only the miners you tick.</p></div>${n ? `<span class="us-count">${n} user${n === 1 ? "" : "s"}</span>` : ""}</div>
    ${need ? `<div class="notice-s">${ic("lock", "sm")}<span>Set your admin password first.</span></div>` : ""}
    <div class="us-list">${ownerRow}${n ? U.map(userRow).join("") : `<div class="us-empty"><span class="ei">${ic("users")}</span><div><b>No users yet</b><span>Everyone else signs in with your admin or view-only password.</span></div></div>`}</div>
    ${addForm}
    <p class="us-note">Users sign in with their username from your home network or Tailscale. Every change they make asks for their password and is logged in Alerts with their name. Turning an account off, deleting it or resetting its password signs them out at once.</p>`;

  const put = async (id, body) => {
    try { S.users = (await api("/api/users/" + encodeURIComponent(id), { method: "POST", body })).users; US.saved = id; usersUI(); setTimeout(() => { if (US.saved === id) { US.saved = null; const s = $("#usersSet .saved"); if (s) s.remove(); } }, 2500); return true; }
    catch (e) { toast(e.message, "bad"); usersUI(); return false; }
  };
  const closeMenu = () => { $$("#usMenu, #menuScrim").forEach(x => x.remove()); if (US.menu) { US.menu = null; $$(".us-row.menu").forEach(x => x.classList.remove("menu")); } };
  const resetPw = (u) => userPwDialog(u);
  const turnOff = async (u) => {
    if (!u.disabled && !await usConfirm(`Turn off ${u.name}?`, "They're signed out right away and can't sign in until you turn the account back on.", "Turn off", false)) return;
    if (await put(u.id, { disabled: !u.disabled })) toast(u.disabled ? u.name + " can sign in again" : u.name + " is turned off");
  };
  const del = async (u) => {
    if (!await usDeleteDialog(u, nameOf)) return;
    try { S.users = (await api("/api/users/" + encodeURIComponent(u.id), { method: "DELETE", body: {} })).users; toast(u.name + " deleted"); if (US.open === u.id) US.open = null; } catch (er) { toast(er.message, "bad"); }
    usersUI();
  };
  $$(".us-row[data-u]", el).forEach(row => {
    const id = row.dataset.u, u = U.find(x => x.id === id) || { miners: [] };
    $$("[data-m]", row).forEach(cb => cb.onchange = () => put(id, { miners: $$("[data-m]", row).filter(x => x.checked).map(x => x.dataset.m) }));
    const more = $(".us-more", row);
    if (more) more.onclick = (e) => {
      e.stopPropagation();
      if (!phone) { US.open = US.open === id ? null : id; usersUI(); return; }
      if (US.menu === id) { closeMenu(); return; }
      closeMenu(); US.menu = id; row.classList.add("menu");
      document.body.insertAdjacentHTML("beforeend", `<div class="scrim on" id="menuScrim" style="z-index:65"></div><div class="us-menu" role="menu" id="usMenu"><div class="mh"><span class="av lg">${esc(initials(u.name))}</span><div class="am-t"><b>${esc(u.name)}</b><span>User · ${(u.miners || []).length ? "controls " + esc(u.miners.map(nameOf).join(", ")) : "watch only"}</span></div></div>
        <button role="menuitem" data-a="edit">${ic("sliders-horizontal")}Edit miners</button>
        <button role="menuitem" data-a="pw">${ic("key-round")}Reset password</button>
        <button role="menuitem" data-a="toggle">${ic(u.disabled ? "circle-check" : "lock")}${u.disabled ? "Turn on" : "Turn off"}</button>
        <div class="sep"></div><button role="menuitem" class="danger" data-a="del">${ic("trash-2")}Delete user</button></div>`);
      $("#menuScrim").onclick = () => { closeMenu(); };
      $("#usMenu").onclick = (ev) => { const b = ev.target.closest("[data-a]"); if (!b) return; closeMenu();
        if (b.dataset.a === "edit") { US.open = id; usersUI(); setTimeout(() => { const r = $(`.us-row[data-u="${CSS.escape(id)}"] .us-edit`); if (r) r.scrollIntoView({ block: "center" }); }, 50); }
        if (b.dataset.a === "pw") resetPw(u);
        if (b.dataset.a === "toggle") turnOff(u);
        if (b.dataset.a === "del") del(u);
      };
    };
    row.onclick = (e) => { const b = e.target.closest("[data-a]"); if (!b || !row.contains(b)) return;
      if (b.dataset.a === "pw") resetPw(u);
      if (b.dataset.a === "toggle") turnOff(u);
      if (b.dataset.a === "del") del(u);
    };
  });
  const det = $(".us-add", el);
  if (det) det.ontoggle = () => { US.addOpen = det.open; };
  $$(".eye", el).forEach(b => b.onclick = () => { const i = b.parentElement.querySelector("input"); const show = i.type === "password"; i.type = show ? "text" : "password"; b.setAttribute("aria-label", show ? "Hide password" : "Show password"); });
  const f = $("#uaF");
  if (f) {
    $("#uaCancel").onclick = () => { US.addOpen = false; US.addErr = null; US.addName = ""; US.addMiners = []; usersUI(); };
    f.onsubmit = async (e) => { e.preventDefault();
      const body = { name: $("#uaN").value.trim(), password: $("#uaP").value, miners: $$("[data-nm]", f).filter(x => x.checked).map(x => x.dataset.nm) };
      US.addName = body.name; US.addMiners = body.miners; US.addErr = null;
      try { S.users = (await api("/api/users", { method: "POST", body })).users; toast("Added " + body.name); US.addName = ""; US.addMiners = []; US.addOpen = false; usersUI(); }
      catch (er) { const m = er.message || "Couldn't add the user.";
        US.addErr = { msg: m, field: /username|name/i.test(m) ? "name" : /password|characters/i.test(m) ? "pw" : "form" };
        usersUI(); const inp = US.addErr.field === "pw" ? $("#uaP") : $("#uaN"); if (inp) inp.focus(); }
    };
  }
}
function usConfirm(title, text, okLabel, danger) {
  return new Promise((resolve) => {
    const sc = document.createElement("div"); sc.className = "scrim"; sc.style.zIndex = 63;
    const d = document.createElement("div"); d.className = "dialog us-dlg"; d.style.zIndex = 64; d.setAttribute("role", "alertdialog"); d.setAttribute("aria-modal", "true");
    d.innerHTML = `<h2>${esc(title)}</h2><p>${esc(text)}</p><div class="acts"><button class="btn ghost" data-a="0">Cancel</button><button class="btn ${danger ? "danger solid" : "accent"}" data-a="1">${esc(okLabel)}</button></div>`;
    document.body.append(sc, d); requestAnimationFrame(() => { sc.classList.add("on"); d.classList.add("on"); });
    const done = (v) => { sc.classList.remove("on"); d.classList.remove("on"); setTimeout(() => { sc.remove(); d.remove(); }, 220); document.removeEventListener("keydown", key); resolve(v); };
    const key = (e) => { if (e.key === "Escape") done(false); };
    document.addEventListener("keydown", key); sc.onclick = () => done(false);
    $("[data-a='0']", d).onclick = () => done(false); $("[data-a='1']", d).onclick = () => done(true);
  });
}
function usDeleteDialog(u, nameOf) {
  return new Promise((resolve) => {
    const sc = document.createElement("div"); sc.className = "scrim"; sc.style.zIndex = 63;
    const d = document.createElement("div"); d.className = "dialog us-dlg"; d.style.zIndex = 64; d.setAttribute("role", "alertdialog"); d.setAttribute("aria-modal", "true");
    const ctl = (u.miners || []).length ? "controls " + u.miners.map(nameOf).join(", ") : "watch only";
    const sess = u.sessions && !u.disabled ? ` · ${u.sessions} signed in` : u.disabled ? " · turned off" : "";
    d.innerHTML = `<h2>Delete ${esc(u.name)}?</h2><p>They're signed out right away and can't sign in again. Their miners stay in ${esc(APP)}.</p>
      <div class="dlg-user"><span class="av">${esc(initials(u.name))}</span><div><b>${esc(u.name)}</b><span>User · ${esc(ctl)}${esc(sess)}</span></div></div>
      <div class="err" id="udE" role="alert"></div>
      <div class="acts"><button class="btn ghost" data-a="0">Cancel</button><button class="btn danger solid" data-a="1">Delete user</button></div>`;
    document.body.append(sc, d); requestAnimationFrame(() => { sc.classList.add("on"); d.classList.add("on"); });
    const done = (v) => { sc.classList.remove("on"); d.classList.remove("on"); setTimeout(() => { sc.remove(); d.remove(); }, 220); document.removeEventListener("keydown", key); resolve(v); };
    const key = (e) => { if (e.key === "Escape") done(false); };
    document.addEventListener("keydown", key); sc.onclick = () => done(false);
    $("[data-a='0']", d).onclick = () => done(false); $("[data-a='1']", d).onclick = () => done(true);
  });
}
function userPwDialog(u) {
  const sc = document.createElement("div"); sc.className = "scrim"; sc.style.zIndex = 63;
  const d = document.createElement("div"); d.className = "dialog us-dlg"; d.style.zIndex = 64; d.setAttribute("role", "dialog"); d.setAttribute("aria-modal", "true");
  d.innerHTML = `<h2>Reset password for ${esc(u.name)}</h2><p>They'll be signed out everywhere and use this password from now on.</p>
    <form id="rpF"><label class="f" for="rp">New password</label><div class="pw-wrap"><input class="input" id="rp" aria-describedby="rpH" type="password" autocomplete="new-password"></div>
    <div class="fld-msg hint" id="rpH">At least 10 characters</div>
    <div class="fld-msg" id="rpM" role="alert" hidden></div>
    <div class="acts"><button type="button" class="btn ghost" data-a="0">Cancel</button><button class="btn accent">Save password</button></div></form>`;
  document.body.append(sc, d); requestAnimationFrame(() => { sc.classList.add("on"); d.classList.add("on"); $("#rp", d).focus(); });
  const done = () => { sc.classList.remove("on"); d.classList.remove("on"); setTimeout(() => { sc.remove(); d.remove(); }, 220); document.removeEventListener("keydown", key); };
  const key = (e) => { if (e.key === "Escape") done(); };
  document.addEventListener("keydown", key); sc.onclick = () => done();
  $("[data-a='0']", d).onclick = () => done();
  $("#rpF", d).onsubmit = async (e) => { e.preventDefault();
    const pw = $("#rp", d).value;
    try { S.users = (await api("/api/users/" + encodeURIComponent(u.id), { method: "POST", body: { password: pw } })).users; done(); toast("Password reset for " + u.name); usersUI(); }
    catch (er) { $("#rp", d).classList.add("bad"); $("#rpH", d).hidden = true; $("#rp", d).setAttribute("aria-describedby", "rpM"); const m = $("#rpM", d); m.hidden = false; m.className = "fld-msg"; m.innerHTML = `${ic("circle-alert")}${esc(er.message)}`; }
  };
}
/* ---------------- settings: a user account's own page ---------------- */
function userSettingsHTML() {
  const st = S.state, me = (st.user || {}).name || "", ms = (st.miners || []);
  return `<div class="banner">${ic("users", "sm")}<div><b>Signed in as ${esc(me)}.</b> You can watch every miner here and control the ones assigned to you. The owner's settings, passwords and sharing stay with the owner.</div></div>
    <div class="cols set-cols"><div class="span-7 set-col">
      <section class="panel panel-pad">${setH("server", "Miners", "")}
        <div class="list me-list">${ms.map(m => `<div class="row-kv"><span style="flex-direction:column;align-items:flex-start;gap:0"><b style="color:var(--t1);font-weight:550">${esc(m.name)}</b><span class="${m.mine && m.host ? "mono t3" : "owner-miner"}">${m.mine && m.host ? esc(m.host + ":" + (m.port || 4028)) : "Owner's miner"}</span></span>${m.mine ? `<span class="pill good">${ic("sliders-horizontal", "sm")}You control</span>` : `<span class="vo-pill">${ic("eye")}View only</span>`}</div>`).join("")}</div>
        <p class="fine">Only the owner can add, remove or reassign miners.</p></section>
      <section class="panel panel-pad" id="autoFeat">${skList(200)}</section></div>
    <div class="span-5 set-col">
      <section class="panel panel-pad">${setH("lock", "My password", "Changing it signs you out on your other devices.")}
        <form id="mpF" novalidate><input type="text" autocomplete="username" value="${esc(me)}" class="sr" tabindex="-1" aria-hidden="true">
          <label class="f" style="margin-top:0" for="mpC">Current password</label><input class="input" id="mpC" type="password" autocomplete="current-password" required>
          <label class="f" for="mpN">New password</label><input class="input" id="mpN" type="password" autocomplete="new-password" aria-describedby="mpH">
          <div class="fld-msg hint" id="mpH">At least 10 characters</div>
          <div class="fld-msg" id="mpE" role="alert" hidden></div><button class="btn ghost block" style="margin-top:12px">Update password</button></form></section>
      <section class="panel panel-pad" id="displaySet"></section>
      <section class="panel panel-pad">${setH("info", "About", TAG ? esc(TAG) : "")}<p class="t2" style="margin:0;font-size:13.5px;line-height:1.55">${esc(APP)} ${esc(st.version || "")} · signed in as ${esc(me)}.</p>
        <button class="btn ghost block" id="so" style="margin-top:16px">${ic("log-out", "sm")}Sign out</button></section></div></div>`;
}
function userSettingsWire() {
  displaySetUI();
  $("#so").onclick = async () => { await api("/api/logout", { method: "POST", body: {} }); boot(); };
  $("#mpF").onsubmit = async (e) => {
    e.preventDefault();
    const cur = $("#mpC"), nw = $("#mpN"), err = $("#mpE");
    [cur, nw].forEach(i => i.classList.remove("bad"));
    err.hidden = true; err.textContent = "";
    $("#mpH").hidden = false; nw.setAttribute("aria-describedby", "mpH");
    const fail = (text) => {
      const i = text === "Current password is incorrect." || text === "Enter your current password." ? cur : nw;
      i.classList.add("bad"); err.hidden = false;
      if (i === nw) { $("#mpH").hidden = true; nw.setAttribute("aria-describedby", "mpE"); }
      err.innerHTML = ic("circle-alert") + esc(text);
      if (i === cur) cur.after(err); else $("#mpH").after(err);
    };
    if (!cur.value) { fail("Enter your current password."); return; }
    if (!nw.value) { fail("Use at least 10 characters."); return; }
    try {
      await api("/api/me/password", { method: "POST", body: { current: cur.value, new: nw.value } });
      toast("Password updated", "good", "Your other devices were signed out."); cur.value = nw.value = "";
    } catch (er) { fail(er.message); }
  };
  S.rules = null; autoSetUI(); loadFeatures();
}
function sessUI() {
  const el = $("#sessSet"); if (!el) return;
  const locked = S.state.locked, remoteOn = !!(S.rem && S.rem.enabled);
  el.innerHTML = setH("log-out", "Sign out everywhere", "Lost a phone, or shared your password or link by mistake?") +
    `<div class="set-foot sec-acts"><button class="btn ghost" id="soAll"${locked || !S.state.auth_required ? " disabled" : ""}>${ic("log-out", "sm")}Sign out everywhere else</button>
      <button class="btn ghost" id="newLink"${locked || !remoteOn ? " disabled" : ""} title="${remoteOn ? "" : "Needs Share turned on"}">${ic("refresh-cw", "sm")}New share link</button></div>
    <p class="fine">Sign out everywhere else: every other phone, tablet and browser has to sign in again; this one stays. New share link: the old link stops working at once and everyone watching through it is disconnected.${S.state.auth_required ? "" : " Set a password first: without one there are no sign-ins to end."}</p>`;
  $("#soAll").onclick = async () => { if (!await confirmDialog("Sign out everywhere else?", "Every other phone, tablet and browser has to sign in again. This device stays signed in.", "Sign out others")) return;
    try { const r = await api("/api/sessions/revoke", { method: "POST", body: {} }); toast(`Signed out ${r.signed_out} other session${r.signed_out === 1 ? "" : "s"}`); } catch (e) { toast(e.message, "bad"); } };
  $("#newLink").onclick = newShareLink;
}
function promptDialog(title, html, label, type, okLabel, allowEmpty) {
  return new Promise((resolve) => {
    const sc = document.createElement("div"); sc.className = "scrim";
    const d = document.createElement("div"); d.className = "dialog"; d.setAttribute("role", "dialog"); d.setAttribute("aria-modal", "true");
    d.innerHTML = `<h2>${esc(title)}</h2><p>${html}</p><form id="pdF"><input type="text" autocomplete="username" value="${esc(APP)}" class="sr" tabindex="-1" aria-hidden="true"><label class="f" for="pdI" style="margin-top:0">${esc(label)}</label><input class="input" id="pdI" type="${type || "text"}" autocomplete="${type === "password" ? "new-password" : "off"}">
      <div class="acts"><button type="button" class="btn ghost" data-a="0">Cancel</button><button class="btn accent">${esc(okLabel)}</button></div></form>`;
    document.body.append(sc, d); requestAnimationFrame(() => { sc.classList.add("on"); d.classList.add("on"); $("#pdI", d).focus(); });
    const done = (v) => { sc.classList.remove("on"); d.classList.remove("on"); setTimeout(() => { sc.remove(); d.remove(); }, 220); document.removeEventListener("keydown", key); resolve(v); };
    const key = (e) => { if (e.key === "Escape") done(null); };
    document.addEventListener("keydown", key); sc.onclick = () => done(null); $('[data-a="0"]', d).onclick = () => done(null);
    $("#pdF", d).onsubmit = (e) => { e.preventDefault(); const v = $("#pdI", d).value; if (!v && !allowEmpty) return; done(v); };
  });
}

/* ---------------- settings: automations ---------------- */
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
function autoSetUI() {
  const el = $("#autoFeat"); if (!el) return; const F = S.feat; if (!F) { el.innerHTML = skList(200); return; }
  const o = F.opts || {}, can = F.can_control && !S.state.locked, dis = can ? "" : " disabled";
  const sc = o.schedule || {}, fo = o.failover || {}, li = o.light || {};
  const rule = (r, i) => `<div class="rule" data-i="${i}"><div class="days">${DAYS.map((d, k) => `<button type="button" class="${(r.days || []).includes(k) ? "on" : ""}" data-d="${k}"${dis}>${d[0]}</button>`).join("")}</div>
      <input class="input mono" type="time" value="${esc(r.start)}" data-k="start"${dis}><span class="t3">to</span><input class="input mono" type="time" value="${esc(r.end)}" data-k="end"${dis}>
      <div class="seg sm" data-k="mode">${["low", "medium", "high"].map(m => `<button type="button" class="${r.mode === m ? "on" : ""}" data-m="${m}"${dis}>${cap(m)}</button>`).join("")}</div>
      <button type="button" class="icon-btn rm" aria-label="Remove rule"${dis}>${ic("trash-2", "sm")}</button></div>`;
  S.rules = S.rules || (sc.rules || []).map(r => ({ ...r, days: [...(r.days || [])] }));
  el.innerHTML = setH("sliders-horizontal", "Automations", `Let ${esc(APP)} look after the miner while you're away. <b>All off by default</b>: installing ${esc(APP)} never changes your miner until you turn one on here.`) +
    (can ? "" : `<div class="notice-s">${ic("lock", "sm")}<span>${S.state.locked ? "Locked in the preview." : isView() ? (isUser() ? "View only: " + esc(S.miner.name) + " isn't assigned to you. Pick your own miner at the top to set its automations." : "View-only access.") : "Only from your own copy on your home network."}</span></div>`) +
    `<div class="toggles">
    <div class="tg-row"><div class="tg-ic">${ic("calendar-clock", "sm")}</div><div class="tg-t"><b>Work speed schedule</b><span>${sc.on && F.schedule_now ? `On · ${F.schedule_now.mode ? "now " + cap(F.schedule_now.mode) : "no rule matches right now"}` : "Run quieter at night or while you're home, faster when you're out."}</span></div>${sw("auSched", sc.on, !can, "Schedule")}</div>
    <div class="au-body${sc.on ? " open" : ""}" id="schedBody"><div id="rules">${S.rules.map(rule).join("")}</div>
      <div class="au-row"><button type="button" class="btn ghost sm" id="addRule"${dis}>${ic("plus", "sm")}Add rule</button><span class="grow"></span><span class="t3">Outside rules</span>
        <select class="input sm" id="schedDef"${dis}><option value="">Leave as is</option>${["low", "medium", "high"].map(m => `<option value="${m}"${sc.default === m ? " selected" : ""}>${cap(m)}</option>`).join("")}</select></div>
      <div class="au-row"><span class="fine" style="margin:0">Times are this computer's local time. An end before the start runs past midnight.</span><span class="grow"></span><button type="button" class="btn accent sm" id="saveSched"${dis}>Save schedule</button></div></div>
    <div class="tg-row tg-sep"><div class="tg-ic">${ic("network", "sm")}</div><div class="tg-t"><b>Backup pool failover</b><span>${fo.on ? `On · switch after ${fo.dead_min || 5} min down, back after ${fo.return_min || 15} min, ${fo.cool_min || 5} min cooldown` : "If the pool you're on stays dead or rejecting, switch to the next pool already set on the miner. It never changes addresses or passwords, and switches back when the main pool recovers."}</span></div>${sw("auFail", fo.on, !can, "Backup pool failover")}</div>
    <div class="au-body${fo.on ? " open" : ""}" id="failBody">
      <div class="au-row"><span class="t3">Wait before switching</span><input class="input sm mono" type="number" min="1" max="120" id="foDead" value="${fo.dead_min || 5}"${dis}><span class="t3">min</span></div>
      <div class="au-row"><span class="t3">Wait before switching back</span><input class="input sm mono" type="number" min="1" max="1440" id="foReturn" value="${fo.return_min || 15}"${dis}><span class="t3">min</span></div>
      <div class="au-row"><span class="t3">Cooldown between switches</span><input class="input sm mono" type="number" min="1" max="120" id="foCool" value="${fo.cool_min || 5}"${dis}><span class="t3">min</span></div>
      <p class="fine" style="margin:10px 0 0">Only among pools already configured on the miner. This sends cgminer's <span class="mono">switchpool</span> command, which hasn't been tried on a real Nano 3 yet — some firmware may ignore it. Every switch is logged and shown as an alert.</p>
      <div class="au-row"><span class="grow"></span><button type="button" class="btn accent sm" id="saveFail"${dis}>Save failover</button></div></div>
    <div class="tg-row tg-sep"><div class="tg-ic">${ic("party-popper", "sm")}</div><div class="tg-t"><b>Flash gold on a block</b><span>The light flashes gold for an hour when you find a block, then your own colour comes back.</span></div>${sw("liCel", li.celebrate, !can, "Block flash")}</div>
    ${opt("status_lamp") ? /* OPTIONAL:lamp */ `<div class="tg-row"><div class="tg-ic">${ic("lightbulb", "sm")}</div><div class="tg-t"><b>Light as a status lamp</b><span>Steady green while hashing, red when something's wrong (not hashing, no pool, too hot).</span></div>${sw("liLamp", li.lamp, !can, "Status lamp")}</div>` : ""}
    ${opt("best_flash") ? /* OPTIONAL:bestflash */ `<div class="tg-row"><div class="tg-ic">${ic("sparkles", "sm")}</div><div class="tg-t"><b>Flash on a new best share</b><span>A short purple flash when the miner beats its own best share. Your own light comes back after.</span></div>${sw("liBest", li.best_flash, !can, "Best-share flash")}</div>` : ""}
    </div>`;
  $$(".rule .seg", el).forEach(seg);
  const put = async (body, msg, action) => {
    if (!can || isView() || !S.miner) return;
    const miner = S.miner.id, name = S.miner.name || "this miner";
    let title = "", text = "";
    const verb = (on, what) => action === "save" ? "Change " + what + "?" : (on ? "Turn on " : "Turn off ") + what + "?";
    if (body.failover) {
      const on = !!body.failover.on;
      title = verb(on, "Failover");
      text = !on ? "Failover will stop switching " + name + " to the backup pool if the main pool drops."
        : action === "save" ? "Failover switches " + name + " to the backup pool after " + body.failover.dead_min + " min if the main pool drops, and back after " + body.failover.return_min + " min."
        : "Failover switches " + name + " to the backup pool if the main pool drops.";
    } else if (body.schedule) {
      const on = !!body.schedule.on;
      title = verb(on, "Schedule");
      text = on ? "The schedule sets the work speed of " + name + " at the times you choose" + (action === "save" ? ", using the rules and times you just saved." : ".")
        : action === "save" ? "This saves the schedule for " + name + ". The schedule stays off, so it won't change the work speed."
        : "The schedule will stop changing the work speed of " + name + ".";
    } else if (body.light) {
      const k = Object.keys(body.light)[0], on = !!body.light[k];
      const fx = {
        Celebrate: ["Gold flash on a block", APP + " flashes the light on " + name + " gold when you find a block, then puts your own colour back."],
        Lamp: ["Status lamp", "The light on " + name + " stays green while hashing and turns red when something's wrong."],
        BestFlash: ["Flash on a new best share", APP + " flashes the light on " + name + " purple when it beats its own best share."]
      }[k];
      title = verb(on, fx[0]);
      text = on ? fx[1] : APP + " stops using " + fx[0].charAt(0).toLowerCase() + fx[0].slice(1) + " on " + name + ".";
    }
    // Freeze what was confirmed, so later edits or a miner switch can't change the request.
    const payload = JSON.parse(JSON.stringify({ miner, ...body }));
    const res = await confirmDialog(title, esc(text), "Confirm", {
      needsPassword: !!(S.state && S.state.auth_required),
      submit: (pw) => api("/api/features", { method: "POST", body: { ...payload, password: pw } })
    });
    if (!res) { autoSetUI(); return; }
    if (res.error) { toast(res.error.message, "bad"); autoSetUI(); return; }
    S.feat = res.result; toast(msg); S.rules = null; autoSetUI(); autoCard();
  };
  const sched = (on) => ({ on, default: $("#schedDef").value, rules: S.rules });
  const tog = (id, f) => { const b = $("#" + id); if (b) b.onclick = f; };
  tog("auSched", () => {
    if (!can || isView()) return;
    if (!sc.on && !S.rules.length) S.rules.push({ days: [0, 1, 2, 3, 4, 5, 6], start: "22:00", end: "07:00", mode: "low" });
    put({ schedule: sched(!sc.on) }, sc.on ? "Schedule off" : "Schedule on");
  });
  const fail = (on) => ({ on, dead_min: +$("#foDead").value || 5, cool_min: +$("#foCool").value || 5, return_min: +$("#foReturn").value || 15 });
  tog("auFail", () => put({ failover: fail(!fo.on) }, fo.on ? "Failover off" : "Failover on"));
  tog("saveFail", () => put({ failover: fail(true) }, "Failover saved", "save"));
  [["liLamp", "Lamp"], ["liCel", "Celebrate"], ["liBest", "BestFlash"]].forEach(([id, k]) => tog(id, () => {
    const cur = { Lamp: li.lamp, Celebrate: li.celebrate, BestFlash: li.best_flash }[k], want = !cur;
    put({ light: { [k]: want } }, want ? "Light effect on" : "Light effect off");
  }));
  // schedule editor
  const rulesEl = $("#rules");
  rulesEl.onclick = (e) => { const r = e.target.closest(".rule"); if (!r) return; const i = +r.dataset.i, R = S.rules[i];
    const d = e.target.closest("[data-d]"); if (d) { const k = +d.dataset.d; R.days = R.days.includes(k) ? R.days.filter(x => x !== k) : [...R.days, k].sort(); d.classList.toggle("on"); }
    const m = e.target.closest("[data-m]"); if (m) { R.mode = m.dataset.m; $$("[data-m]", r).forEach(x => x.classList.toggle("on", x === m)); seg(m.parentElement); }
    if (e.target.closest(".rm")) { S.rules.splice(i, 1); autoSetUI(); } };
  rulesEl.oninput = (e) => { const r = e.target.closest(".rule"); if (r && e.target.dataset.k) S.rules[+r.dataset.i][e.target.dataset.k] = e.target.value; };
  tog("addRule", () => { S.rules.push({ days: [1, 2, 3, 4, 5], start: "09:00", end: "17:00", mode: "high" }); autoSetUI(); });
  tog("saveSched", () => put({ schedule: sched(sc.on) }, "Schedule saved", "save"));
}

/* ---------------- settings: Display (°C / °F) ---------------- */
function hwTempUnit() {
  const local = LS.get("hw_temp_unit", "");
  if (local === "f" || local === "c") return local;
  const srv = S.state && S.state.temp_unit;
  return srv === "f" ? "f" : "c";
}
window.hwTempUnit = hwTempUnit;
function displaySetUI() {
  const el = $("#displaySet"); if (!el) return;
  const cur = hwTempUnit();
  const canSaveServer = !!(S.state && !S.state.locked && !isView() && !isUser());
  el.innerHTML = setH("thermometer", "Display", "Temperature units shown across the dashboard.") +
    `<div class="toggles"><div class="tg-row"><div class="tg-ic">${ic("thermometer", "sm")}</div><div class="tg-t"><b>Temperature unit</b><span>Miner reports Celsius; °F converts everywhere on screen.</span></div><div class="seg sm" id="tempUnitSeg" role="radiogroup" aria-label="Temperature unit"><button type="button" data-u="c" class="${cur === "c" ? "on" : ""}" aria-pressed="${cur === "c"}">°C</button><button type="button" data-u="f" class="${cur === "f" ? "on" : ""}" aria-pressed="${cur === "f"}">°F</button></div></div></div>`;
  const segEl = $("#tempUnitSeg");
  if (segEl) {
    seg(segEl);
    segEl.onclick = async (e) => {
      const b = e.target.closest("[data-u]"); if (!b) return;
      const u = b.dataset.u === "f" ? "f" : "c";
      LS.set("hw_temp_unit", u);
      if (S.state) S.state.temp_unit = u;
      window.dispatchEvent(new CustomEvent("hw:tempunit", { detail: u }));
      if (canSaveServer) {
        try {
          const r = await api("/api/prefs", { method: "POST", body: { temp_unit: u } });
          if (r && r.temp_unit && S.state) S.state.temp_unit = r.temp_unit;
          toast("Temperatures set to " + (u === "f" ? "°F" : "°C"));
        } catch (err) { toast(err.message, "bad"); }
      } else {
        toast("Temperatures set to " + (u === "f" ? "°F" : "°C"));
      }
      displaySetUI();
    };
  }
}

/* ---------------- settings: Wi-Fi access + gentle polling ---------------- */
function accessUI() {
  const el = $("#accessSet"); if (!el) return;
  const st = S.state, locked = st.locked || isView();
  const wifi = !!st.allow_wifi, gentle = !!st.gentle, poll = st.poll_seconds || (gentle ? 30 : 5);
  const urls = st.lan_urls || [];
  const openWifi = !!(st.wifi_no_password || (wifi && !st.auth_required));
  el.innerHTML = setH("smartphone", "This computer", "How phones reach this dashboard, and how often the miner is read.") +
    (openWifi ? `<div class="banner" style="margin:0 0 14px">${ic("triangle-alert")}<div><b>No password, and phones can reach this dashboard.</b> Anyone on your Wi-Fi can open ${esc(APP)}. Set a password in Settings. Until you do, changes and miner controls from other devices are blocked; only this computer can change anything.</div></div>` : "") +
    `<div class="toggles">
      <div class="tg-row"><div class="tg-ic">${ic("smartphone", "sm")}</div><div class="tg-t"><b>Allow phones on Wi-Fi</b><span>Let phones on your Wi-Fi open ${esc(APP)}. Off, only this computer can. Your share link still works.</span></div>${sw("wifiSw", wifi, locked, "Allow phones on Wi-Fi")}</div>
    </div>
    ${wifi && urls.length ? urls.map(u => `<div class="mono" style="font-size:14px;padding:3px 0">${esc(u)}</div>`).join("") + `<p class="fine" style="margin-top:6px">Then Share → Add to Home Screen.</p>` : ""}
    <div class="toggles" style="margin-top:8px">
      <div class="tg-row"><div class="tg-ic">${ic("timer", "sm")}</div><div class="tg-t"><b>Gentle mode</b><span>Poll the miner every 30 seconds instead of 5, so it stays friendly if another dashboard (like a Pi) is also reading it.</span></div>${sw("gentleSw", gentle, locked, "Gentle mode")}</div>
    </div>
    <div class="toggles" style="margin-top:8px">
      <div class="tg-row"><div class="tg-ic">${ic("sliders-horizontal", "sm")}</div><div class="tg-t"><b>Advanced miner controls</b><span>Off by default. Lets you change a pool's URL, worker and password, and reboot the miner. Those commands are from Canaan's Nano 3S / Avalon Q docs and have not been tested on a real Nano 3. Each action asks you to confirm and re-enter your admin password.</span></div>${sw("advSw", !!st.advanced_controls, locked, "Advanced miner controls")}</div>
    </div>
    <div class="set-meta">${ic("info", "sm")}<span>Currently reading the miner every ${poll}s${gentle ? " · gentle mode is on" : ""}.</span></div>`;
  const tog = async (body, okMsg) => {
    try {
      const r = await api("/api/prefs", { method: "POST", body });
      if (r.rebinding) {
        await new Promise(ok => setTimeout(ok, 400));
        try { S.state = await api("/api/state"); if (S.state && S.state.csrf) S.csrf = S.state.csrf; } catch (e) {
          await new Promise(ok => setTimeout(ok, 800));
          S.state = await api("/api/state");
        }
      } else {
        S.state = Object.assign(S.state, { allow_wifi: r.allow_wifi, gentle: r.gentle, advanced_controls: r.advanced_controls, lan_urls: r.lan_urls, poll_seconds: r.poll_seconds });
      }
      toast(okMsg);
    } catch (e) { toast(e.message, "bad"); }
    accessUI();
  };
  const ws = $("#wifiSw"); if (ws) ws.onclick = () => tog({ allow_wifi: !wifi }, wifi ? "Phones on Wi-Fi can no longer connect" : "Phones on your Wi-Fi can open " + APP);
  const gs = $("#gentleSw"); if (gs) gs.onclick = () => tog({ gentle: !gentle }, gentle ? "Polling every 5 seconds again" : "Gentle mode on · polling every 30 seconds");
  const asw = $("#advSw"); if (asw) asw.onclick = async () => {
    const on = !!st.advanced_controls;
    if (!on) {
      if (!st.auth_required) { toast("Set an admin password in Settings first.", "bad"); return; }
      if (!await confirmDialog("Turn on advanced miner controls?", "This unlocks changing a pool's URL, worker and password, and rebooting the miner. Those commands can take the miner offline or point it at a different pool. They come from Canaan's published Nano 3S / Avalon Q API and have not been tested on a real Nano 3. Each action will ask you to confirm and re-enter your admin password.", "Turn on")) return;
      await tog({ advanced_controls: true }, "Advanced miner controls are on");
    } else {
      if (!await confirmDialog("Turn off advanced miner controls?", "Pool edits and reboot will be refused until you turn this back on.", "Turn off")) return;
      await tog({ advanced_controls: false }, "Advanced miner controls are off");
    }
  };
}


/* ---------------- settings: OTA updates (Pi service) ---------------- */
function updateSetUI() {
  const el = $("#updateSet"); if (!el) return;
  const st = S.state, u = st.update, locked = st.locked || isView();
  const show = !!(st.service || (u && u.service)); // only the Pi service installs updates
  el.hidden = !show;
  if (!show) { el.innerHTML = ""; return; }
  const ch = (u && u.channel) || "stable";
  const cur = (u && u.current) || st.version || "";
  const latest = (u && u.latest) || "";
  const avail = !!(u && u.available);
  const can = !!(u && u.can_apply) && !locked;
  const err = (u && u.error) || "";
  let status;
  if (!u || !u.url_set) status = "No release URL is configured yet. The installer sets this when a host is chosen.";
  else if (!u.has_key) status = "This build has no update signing key, so it will not install a download.";
  else if (avail && latest) status = "Version " + latest + " is available.";
  else if (latest && latest === cur) status = "You're up to date.";
  else if (latest) status = "Latest on this channel: " + latest + ".";
  else status = "No update check yet.";
  if (u && u.rolled_back) status += " The last update failed its health check and was rolled back.";
  el.innerHTML = setH("refresh-cw", "Updates", "The always-on dashboard can update itself from a signed release. This never talks to the miner.") +
    `<p class="t2" style="margin:0 0 10px;font-size:13.5px;line-height:1.55">${esc(status)}</p>
    <div class="au-row"><span class="t3">Channel</span>
      <div class="seg sm" id="updCh">${["stable", "dev"].map(k => `<button class="${ch === k ? "on" : ""}" data-k="${k}"${locked || !can && !u ? " disabled" : ""}>${k === "dev" ? "Dev" : "Stable"}</button>`).join("")}</div></div>
    <div class="set-meta">${ic("info", "sm")}<span>This copy is ${esc(cur || "dev")}${latest && latest !== cur ? " · latest " + esc(latest) : ""}${u && u.last_check ? " · last checked " + esc(u.last_check) : ""}.</span></div>
    ${err ? `<p class="fine" style="margin-top:8px">${esc(err)}</p>` : ""}
    ${u && u.notes ? `<p class="fine" style="margin-top:8px">${esc(u.notes)}</p>` : ""}
    <div class="apply-bar" style="margin-top:12px">
      <button class="btn ghost" id="updCheck"${locked ? " disabled" : ""}>Check now</button>
      <button class="btn accent" id="updNow"${!can ? " disabled" : ""}>Update now</button>
    </div>`;
  const segEl = $("#updCh"); if (segEl) { seg(segEl); segEl.onclick = async (e) => {
    const b = e.target.closest("button"); if (!b || locked) return;
    try {
      const r = await api("/api/update", { method: "POST", body: { channel: b.dataset.k, check: true } });
      if (r.update) S.state.update = r.update;
      toast(b.dataset.k === "dev" ? "Dev channel" : "Stable channel");
    } catch (err) { toast(err.message, "bad"); }
    updateSetUI();
  }; }
  const chk = $("#updCheck"); if (chk) chk.onclick = async () => {
    chk.disabled = true;
    try {
      const r = await api("/api/update", { method: "POST", body: { check: true } });
      if (r.update) S.state.update = r.update;
      toast(r.update && r.update.available ? "An update is available" : "You're up to date");
    } catch (err) { toast(err.message, "bad"); }
    updateSetUI();
  };
  const now = $("#updNow"); if (now) now.onclick = async () => {
    if (!await confirmDialog("Update HashWatch now?", "The dashboard will download a signed build, replace its own binary, and restart. Your miner is not contacted or changed. If the new version does not come back healthy, it rolls back automatically.", "Update now")) return;
    now.disabled = true;
    try {
      const r = await api("/api/update", { method: "POST", body: { apply: true } });
      if (r.update) S.state.update = r.update;
      toast("Update installed · restarting");
    } catch (err) { toast(err.message, "bad"); now.disabled = false; }
  };
}

/* ---------------- settings: lottery extras + privacy ---------------- */
function funSetUI() {
  const el = $("#funSet"); if (!el || !S.feat) return;
  const f = S.feat.fun || {}, p = S.feat.privacy || {}, locked = S.state.locked || isView();
  el.innerHTML = setH("sparkles", "Lottery extras", "The fun part of solo mining.") +
    `<div class="toggles">
      <div class="tg-row"><div class="tg-ic">${ic(f.sound_off ? "volume-x" : "volume-2", "sm")}</div><div class="tg-t"><b>Block celebration sound</b><span>Confetti always; a short fanfare too, if this is on.</span></div>${sw("fnSound", !f.sound_off, locked, "Sound")}</div>
      <div class="tg-row"><div class="tg-ic">${ic("crosshair", "sm")}</div><div class="tg-t"><b>Near-miss alerts</b><span>Alert on every new personal best${f.near_miss_diff ? `, and any share above ${big(f.near_miss_diff, 1)}` : ""}.</span></div>
        <select class="input sm" id="fnNear"${locked ? " disabled" : ""}>${[[0, "Personal bests"], [1e9, "Above 1G"], [1e10, "Above 10G"], [1e11, "Above 100G"], [1e12, "Above 1T"]].map(([v, l]) => `<option value="${v}"${(f.near_miss_diff || 0) === v ? " selected" : ""}>${l}</option>`).join("")}</select></div>
      <div class="tg-row wrap"><div class="tg-ic">${ic("calendar-clock", "sm")}</div><div class="tg-t"><b>Summary</b><span>Average hashrate, time online, best share and tickets, as an alert.</span></div>
        <div class="seg sm" id="fnSum">${["daily", "weekly", "off"].map(k => `<button class="${(f.summary || "daily") === k ? "on" : ""}" data-k="${k}"${locked ? " disabled" : ""}>${cap(k)}</button>`).join("")}</div></div>
      ${(S.state.shell || "").includes("native") && opt("menu_sparkline") ? /* OPTIONAL:sparkline */ `<div class="tg-row"><div class="tg-ic">${ic("chart-spline", "sm")}</div><div class="tg-t"><b>Menu bar sparkline</b><span>A tiny hashrate graph next to the menu bar icon.</span></div>${sw("fnSpark", !f.menu_sparkline_off, locked, "Menu bar sparkline")}</div>` : ""}
    </div>
    <div class="set-h" style="margin-top:22px">${""}<div class="set-ic">${ic("eye-off")}</div><div class="set-t"><h2>Privacy</h2><p>Only public network data is fetched, from mempool.space. Nothing about you or your miner is sent.</p></div></div>
    <div class="toggles">
      <div class="tg-row"><div class="tg-ic">${ic("blocks", "sm")}</div><div class="tg-t"><b>Network data</b><span>Difficulty, newest blocks and who found them, every 2 minutes. Needed for live odds.</span></div>${sw("pvNet", !p.network_off, S.state.locked || isView(), "Network data")}</div>
      <div class="tg-row"><div class="tg-ic">${ic("bitcoin", "sm")}</div><div class="tg-t"><b>Bitcoin price</b><span>For the block reward in dollars, every 60 seconds.</span></div>${sw("pvPrice", !p.price_off, S.state.locked || isView(), "Bitcoin price")}</div>
    </div>`;
  seg($("#fnSum"));
  const putFun = async (patch) => { try { S.feat = await api("/api/features", { method: "POST", body: { miner: S.miner.id, fun: { ...f, ...patch } } }); funSetUI(); } catch (e) { toast(e.message, "bad"); } };
  const b = (id, fn) => { const x = $("#" + id); if (x) x.onclick = fn; };
  b("fnSound", () => putFun({ sound_off: !f.sound_off }));
  b("fnSpark", () => putFun({ menu_sparkline_off: !f.menu_sparkline_off }));
  const nr = $("#fnNear"); if (nr) nr.onchange = () => putFun({ near_miss_diff: +nr.value });
  $("#fnSum").onclick = (e) => { const x = e.target.closest("button"); if (x) putFun({ summary: x.dataset.k }); };
  const pv = async (body) => { try { await api("/api/privacy", { method: "POST", body }); await loadFeatures(); loadLotto(); } catch (e) { toast(e.message, "bad"); } };
  b("pvNet", () => pv({ NetworkOff: !p.network_off }));
  b("pvPrice", () => pv({ PriceOff: !p.price_off }));
}

document.addEventListener("visibilitychange", () => { if (!document.hidden && S.miner && $("#view")) refresh(false); });
boot();
/* ---------------- per-user accounts: v3.1 design (Designer's USERS-SPEC) ---------------- */
const initials = (n) => String(n || "?").trim().split(/\s+/).map(w => w[0]).slice(0, 2).join("").toUpperCase() || "?";
const isPhone = () => v3BP() === "iphone";
// A miner this sign-in can only watch: a user account on a miner not assigned to it,
// or a view-only sign-in / share link (label treatment).
const minerVO = (m) => !!(S.state && m && ((isUser() && !m.mine) || S.state.role === "view" || S.state.view_only));
const acctVO = () => !!(S.state && (S.state.role === "view" || S.state.view_only));
const userVO = () => isUser() && !(S.miner && S.miner.mine);

function acctInfo() {
  const st = S.state || {};
  if (isUser()) {
    const name = (st.user || {}).name || "User";
    const mine = (st.miners || []).filter(m => m.mine).map(m => m.name);
    const role = mine.length ? "User · controls " + (mine.length > 1 ? mine.slice(0, -1).join(", ") + " and " + mine[mine.length - 1] : mine[0]) : "User · watch only";
    return { name, role, owner: false, initial: initials(name) };
  }
  if (acctVO()) return { name: "Guest", role: "View only", owner: false, initial: "G" };
  return { name: "Owner", role: "Admin · controls every miner", owner: true, initial: "O" };
}
function acctHTML() {
  const a = acctInfo();
  return `<div class="acct" id="acct"><button class="acct-btn" id="acctBtn" aria-haspopup="menu" aria-expanded="false" aria-label="Account: ${esc(a.name)}" title="${esc(a.name)}"><span class="av${a.owner ? " owner" : ""}">${esc(a.initial)}</span></button>
    <div class="acct-menu" role="menu"><div class="am-h"><span class="av lg${a.owner ? " owner" : ""}">${esc(a.initial)}</span><div class="am-t"><small>Signed in as</small><b>${esc(a.name)}</b><span>${esc(a.role)}</span></div></div>
    <div class="am-sep"></div>
    ${a.owner ? `<button class="am-i" role="menuitem" data-go="users">${ic("users")}Manage users<span class="r">Settings</span></button>` : ""}
    ${isUser() ? `<button class="am-i" role="menuitem" data-go="mesettings">${ic("key-round")}My password<span class="r">Settings</span></button>` : ""}
    ${S.state && S.state.auth_required ? `<button class="am-i" role="menuitem" data-go="signout">${ic("log-out")}Sign out</button>` : ""}</div></div>`;
}
function closeAcct() {
  const a = $("#acct"); if (a) { a.classList.remove("open"); $("#acctBtn", a).setAttribute("aria-expanded", "false"); }
  $$(".acct-menu.portal").forEach(m => m.classList.remove("open"));
  const s = $("#acctScrim"); if (s) s.classList.remove("on");
}
function mountAccount() {
  const acts = $(".top .acts"); if (!acts) return;
  $$(".acct-menu.portal, #acctScrim").forEach(x => x.remove());
  const old = $("#acct"); if (old) old.remove();
  acts.insertAdjacentHTML("beforeend", acctHTML());
  const a = $("#acct");
  if (isPhone()) {
    document.body.insertAdjacentHTML("beforeend", '<div class="acct-scrim" id="acctScrim"></div>');
    const m = $(".acct-menu", a); m.classList.add("portal"); document.body.appendChild(m);
  }
  const menu = () => $(".acct-menu.portal") || $(".acct-menu", a);
  const set = (on) => { a.classList.toggle("open", on); if (isPhone()) menu().classList.toggle("open", on); $("#acctBtn").setAttribute("aria-expanded", on ? "true" : "false"); const s = $("#acctScrim"); if (s) s.classList.toggle("on", on); };
  $("#acctBtn").onclick = (e) => { e.stopPropagation(); set(!a.classList.contains("open")); };
  const s = $("#acctScrim"); if (s) s.onclick = () => set(false);
  menu().onclick = async (e) => {
    const b = e.target.closest("[data-go]"); if (!b) return;
    set(false);
    if (b.dataset.go === "signout") { try { await api("/api/logout", { method: "POST", body: {} }); } catch (er) {} boot(); return; }
    location.hash = "#/settings";
    if (b.dataset.go === "users") setTimeout(() => { const c = $("#usersSet"); if (c) c.scrollIntoView({ block: "start" }); }, 350);
    if (b.dataset.go === "mesettings") setTimeout(() => { const c = $("#mpC"); if (c) c.focus(); }, 350);
  };
}
document.addEventListener("click", (e) => { if (!e.target.closest(".acct-menu") && !e.target.closest(".acct-btn")) closeAcct(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && $("#acct.open")) closeAcct(); });

// Miner chips, Controls tile, Device card: view-only labels and states.
function decorateVO() {
  if (!$("#app") || !S.state) return;
  const ms = S.state.miners || [];
  $$("#minerBar .mc").forEach(b => {
    const m = ms.find(x => x.id === b.dataset.m);
    const vo = minerVO(m), tag = b.querySelector(".vo");
    b.classList.toggle("is-vo", vo);
    const where = isPhone() ? "beforebegin" : "afterend";
    if (vo && !tag) b.querySelector(".hr").insertAdjacentHTML(where, `<span class="vo" title="View only">${ic("eye")}<span>View only</span></span>`);
    else if (vo && tag) { const hr = b.querySelector(".hr"); if (isPhone()) { if (tag.nextElementSibling !== hr) hr.before(tag); } else if (tag.previousElementSibling !== hr) hr.after(tag); }
    if (!vo && tag) tag.remove();
  });
  const card = $("#secControls");
  const vo = isView();
  if (card) {
    const wasVO = card.classList.contains("vo");
    if (vo) {
      card.classList.add("vo"); card.classList.remove("ctl-locked");
      const r = $(".ch .r", card), phone = isPhone();
      if (r && (!r.querySelector(".vo-pill") || !!r.querySelector(".only-phone") !== phone)) {
        r.innerHTML = `<span class="vo-pill" title="${userVO() ? "This miner isn't assigned to you" : "View only"}">${ic("eye")}View only</span>` + (phone ? `<button class="lnk only-phone" data-sheet="controls">Details ${ic("chevron-right")}</button>` : `<button class="lnk hide-phone" data-sheet="raw">All miner fields ${ic("chevron-right")}</button>`);
      }
      $$("button, input, select", card).forEach(b => { if (!b.closest(".ch")) { b.disabled = true; b.tabIndex = -1; } });
      const fan = $("#ctlFanRow", card); if (fan) fan.hidden = false;
      const eb = $(".light-btn", card); if (eb) eb.remove();
      const why = userVO() ? "This miner isn't assigned to you." : "You can watch this miner, but not change it.";
      const note = phone ? `<div class="vo-note">${ic("lock")}<span><b>View only.</b> ${why}${userVO() ? " Ask the owner if you need to control it." : ""}</span></div>`
        : `<div class="vo-note foot">${ic("lock")}<span><b>View only.</b> ${why}</span></div>`;
      const have = card.querySelector(".vo-note");
      if (!have || have.classList.contains("foot") === phone) {
        if (have) have.remove();
        if (phone) card.insertAdjacentHTML("beforeend", note);
        else { const dm = $("#ctlDev", card); if (dm) dm.outerHTML = note; else { const au = $("#ctlAutos", card); if (au) au.insertAdjacentHTML("afterend", note); } }
      }
      const led = $("#ctlLedNow", card);
      if (led && phone) {
        const hex = ((D().control || {}).led_hex || "#ff6a00").toLowerCase();
        let dot = led.querySelector(".vo-dot");
        if (!dot) { led.insertAdjacentHTML("afterbegin", '<i class="vo-dot" aria-hidden="true"></i>'); dot = led.querySelector(".vo-dot"); }
        dot.style.setProperty("--lc", hex);
      }
    } else if (wasVO) {
      // Switched from a view-only miner to one this sign-in controls: rebuild the dashboard shell.
      shell();
      return;
    }
  }
  const dev = $("#devIp");
  if (dev) showMinerAddress(dev, isUser() && S.miner && !S.miner.mine);
  $$("#minerBar .mc").forEach(b => {
    const m = ms.find(x => x.id === b.dataset.m), ip = b.querySelector(".ip");
    if (m && ip) ip.classList.toggle("owner-miner", isUser() && !m.mine);
  });
}
function decorateSheetVO() {
  const sh = $("#sheet"); if (!sh || !$("#ctlCols") || !isView()) return;
  sh.classList.add("sheet-vo");
  const bn = $("#ctlBanner");
  if (bn) bn.innerHTML = `<div class="vo-banner">${ic("eye")}<span><b>View only.</b> ${userVO() ? "This miner isn't assigned to you, so its light and other controls can't be changed." : "Controls can't be changed from this view-only sign-in."}</span></div>`;
  $$("button, input, select", sh).forEach(b => { if (b.id !== "shX") { b.disabled = true; b.tabIndex = -1; } });
}


function mwDay(t) {
  const full = dayLabel(t);
  if (full === "Today" || full === "Yesterday") return full;
  return new Date(t * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}
let mwFitFrame = 0;
function mwScheduleFit() {
  cancelAnimationFrame(mwFitFrame);
  mwFitFrame = requestAnimationFrame(mwFitKPIs);
}
window.addEventListener("resize", mwScheduleFit);
if (document.fonts) document.fonts.ready.then(mwScheduleFit);
const mwOriginalVitals = DASH.updateVitals;
DASH.updateVitals = function () {
  const result = mwOriginalVitals.apply(this, arguments);
  mwScheduleFit();
  return result;
};

const mwOriginalPaintGuess = MINING.paintGuess;
MINING.paintGuess = function () {
  const result = mwOriginalPaintGuess.apply(this, arguments);
  const el = $("#guessSub");
  if (el) {
    const text = el.textContent;
    const at = text.indexOf(" · ");
    if (at >= 0) {
      const rest = text.slice(at + 3).replace(/ /g, "\u00a0");
      el.textContent = text.slice(0, at) + " · " + rest;
    }
    el.title = text;
  }
  return result;
};

const mwOriginalLotto = LOTTO.update;
LOTTO.update = function () {
  const result = mwOriginalLotto.apply(this, arguments);
  document.querySelectorAll("#lotGrid .lv[title]").forEach(el => el.setAttribute("aria-label", el.title));
  return result;
};
// Share health uses the app's dark .tip panel instead of a native browser tooltip.
function lcSyncHealthTip(line) {
  let box = document.getElementById("lcHealthTip");
  const text = line && line.dataset.tip || "";
  if (!box) {
    box = document.createElement("div");
    box.id = "lcHealthTip";
    box.className = "tip lc-health-tip";
    box.setAttribute("role", "tooltip");
    box.hidden = true;
    document.body.appendChild(box);
  }
  if (box.textContent !== text) box.textContent = text;
  if (!text || !line || !line.isConnected || !line.getClientRects().length) {
    box.hidden = true;
    return;
  }
  if (!box.hidden) {
    const r = line.getBoundingClientRect();
    if (r.bottom < 0 || r.top > innerHeight) { box.hidden = true; return; }
    const b = box.getBoundingClientRect();
    const left = Math.max(8, Math.min(innerWidth - b.width - 8, r.left));
    let top = r.top - b.height - 8;
    if (top < 8) top = r.bottom + 8;
    box.style.left = left + "px";
    box.style.top = Math.max(8, Math.min(innerHeight - b.height - 8, top)) + "px";
  }
}
function lcHealthTipTarget(target) {
  return target && target.closest ? target.closest("#lcHealth") : null;
}
function lcCloseHealthTip() {
  const box = document.getElementById("lcHealthTip");
  if (box) box.hidden = true;
}
function lcOpenHealthTip(line) {
  if (!line || !line.dataset.tip) return;
  lcSyncHealthTip(line);
  document.getElementById("lcHealthTip").hidden = false;
  lcSyncHealthTip(line);
}
document.addEventListener("pointerover", e => {
  if (e.pointerType === "touch") return;
  const line = lcHealthTipTarget(e.target);
  if (line) lcOpenHealthTip(line);
});
document.addEventListener("pointermove", e => {
  if (e.pointerType === "touch") return;
  const line = lcHealthTipTarget(e.target);
  const box = document.getElementById("lcHealthTip");
  if (line && (!box || box.hidden) && !line.dataset.tipDismissed) lcOpenHealthTip(line);
});
document.addEventListener("pointerout", e => {
  if (e.pointerType === "touch") return;
  const line = lcHealthTipTarget(e.target);
  if (line && lcHealthTipTarget(e.relatedTarget) !== line) {
    delete line.dataset.tipDismissed;
    if (document.activeElement !== line) lcCloseHealthTip();
  }
});
document.addEventListener("focusin", e => {
  const line = lcHealthTipTarget(e.target);
  if (line) lcOpenHealthTip(line);
});
document.addEventListener("focusout", e => {
  if (lcHealthTipTarget(e.target)) lcCloseHealthTip();
});
document.addEventListener("pointerdown", e => {
  const line = lcHealthTipTarget(e.target);
  if (e.pointerType === "touch" && line) {
    const box = document.getElementById("lcHealthTip");
    if (box && !box.hidden) lcCloseHealthTip(); else lcOpenHealthTip(line);
  } else if (!line) lcCloseHealthTip();
});
document.addEventListener("keydown", e => {
  if (e.key !== "Escape") return;
  const box = document.getElementById("lcHealthTip");
  if (box && !box.hidden) {
    const line = document.getElementById("lcHealth");
    if (line) line.dataset.tipDismissed = "1";
    lcCloseHealthTip();
  }
});
window.addEventListener("scroll", () => {
  const box = document.getElementById("lcHealthTip");
  if (box && !box.hidden) lcSyncHealthTip(document.getElementById("lcHealth"));
}, true);
window.hwDrawHeroChart = () => {
  const el = $("#heroChart");
  if (!el) return;
  const svg = el.querySelector("svg");
  if (!svg) { v3HeroChart(el); return; }
  const vb = svg.viewBox.baseVal;
  const cut = Date.now() / 1000 - (S.range || 3600);
  let n = 0;
  for (const h of S.hist) {
    if (h.t >= cut && isNum(h.hhero || h.h5m || h.h1m) && ++n >= 2) break;
  }
  const hasLines = !!svg.querySelector("path");
  if (Math.abs(vb.width - el.clientWidth) <= 0.5 && Math.abs(vb.height - el.clientHeight) <= 0.5 && !(n >= 2 && !hasLines)) return;
  v3HeroChart(el);
};
window.addEventListener("resize", lcCloseHealthTip);
window.addEventListener("hashchange", lcCloseHealthTip);

})();
