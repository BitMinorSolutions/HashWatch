/* HashWatch v0.9.20 — inline fan control.
   Load before app.js. app.js calls HWFanControl.attach(adapter); see fan-control-integration.md. */
(() => {
  "use strict";
  const MIN = 40, MAX = 100, DEFAULT = 70;
  const NOTE = "Fixed speed. The miner won't speed the fan up on its own if the room gets hotter. The 95°C safety alarm still watches the hottest chip.";
  const num = v => v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v));
  const valid = v => num(v) && Number(v) >= MIN && Number(v) <= MAX;
  const clamp = v => Math.max(MIN, Math.min(MAX, Math.round(Number(v))));
  const n0 = v => Math.round(Number(v)).toLocaleString("en-US");
  const LOCK = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>';
  const SPIN = '<i class="fc-spin" aria-hidden="true"></i>';

  const markup = {
    row: '<div class="crow" id="ctlFanRow"><div class="cl"><b>Fan</b><span class="fc-lock" id="fanLock" hidden>' + LOCK + '<span>View only</span></span><span id="ctlFanNow">—</span></div><div class="seg full" id="fanSeg" role="group" aria-label="Fan mode"><button type="button" data-m="auto">Auto</button><button type="button" data-m="cooler" aria-controls="fanCooler">Cooler</button></div></div>',
    panel: '<div id="fanCooler" class="fan-cooler fc" hidden>' +
      '<div class="fc-top">' +
        '<span class="fc-temp" id="fanTemp" title="Live reading. Higher fixed fan speed increases airflow and noise."><i aria-hidden="true"></i><span>Hottest chip</span><b id="fanTempVal">—</b></span>' +
        '<span class="fc-status" id="fanStatus" role="status" aria-live="polite" hidden></span>' +
        '<span class="fc-readout" id="fanReadout"><span class="fc-read-label" id="fanReadLabel">Fixed speed</span><output id="fanPctVal" for="fanPct">70%</output></span>' +
      '</div>' +
      '<div class="fc-bottom">' +
        '<div class="slider fc-slider"><span class="fc-end" aria-hidden="true">40%</span><input type="range" id="fanPct" min="40" max="100" step="1" value="70" aria-label="Fixed fan speed" aria-describedby="fanTemp"><span class="fc-end" aria-hidden="true">100%</span></div>' +
        '<div class="apply-bar fc-actions"><button type="button" id="fanBack" class="fc-back">Back to Auto</button><button type="button" id="fanApply" class="fc-apply">Apply</button></div>' +
      '</div>' +
    '</div>',
    auto: '<div id="fanAutoInfo" class="fc-auto" hidden><span class="fc-temp" title="Live reading"><i aria-hidden="true"></i><span>Hottest chip</span><b>—</b></span><span class="fc-auto-msg" id="fanAutoMsg">The miner adjusts the fan automatically</span></div>'
  };

  function attach(A) {
    let miner = null, draft = null, open = false, busy = null, busyAction = null;
    let error = null, successTimer = null, success = false, frozen = null;
    const remembered = new Map();

    const $ = id => {
      const card = document.getElementById("secControls");
      return card ? card.querySelector("#" + id) : null;
    };
    const setText = (el, value) => { if (el && el.textContent !== value) el.textContent = value; };
    const setHTML = (el, value) => { if (el && el.__fcHTML !== value) { el.innerHTML = value; el.__fcHTML = value; } };
    const hide = (el, value) => { if (el && el.hidden !== !!value) el.hidden = !!value; };

    function context() {
      const c = A.get();
      if (c.minerId !== miner) {
        miner = c.minerId;
        draft = null; open = false; busy = null; busyAction = null;
        error = null; success = false; frozen = null;
        clearTimeout(successTimer);
      }
      const raw = frozen || c.fan;
      if (raw && raw.mode === "cooler" && !frozen) {
        remembered.set(miner, valid(raw.percent) ? Math.round(Number(raw.percent)) : null);
      }
      return Object.assign({}, c, { fan: raw || null });
    }

    function configured(f) {
      if (!f) return null;
      // Existing server uses 50 for a Cooler setting whose stored percent is 0.
      return valid(f.percent) ? Math.round(Number(f.percent)) : 50;
    }
    function prefill(f) {
      if (f && Object.prototype.hasOwnProperty.call(f, "last_percent")) {
        return valid(f.last_percent) ? Math.round(Number(f.last_percent)) : DEFAULT;
      }
      const m = remembered.get(miner);
      return valid(m) ? m : DEFAULT;
    }
    function temperature(c) {
      const d = c.data;
      if (!d || c.offline) return { text: "—", color: "#646b75", bar: "#646b75" };
      const chips = d.chips && Array.isArray(d.chips.temps) ? d.chips.temps.filter(num).map(Number) : [];
      const t = d.temps || {};
      const max = chips.length ? Math.max(...chips) : (num(t.max) ? Number(t.max) : null);
      if (max === null) return { text: "—", color: "#646b75", bar: "#646b75" };
      const f = typeof window.hwTempUnit === "function" && window.hwTempUnit() === "f";
      const limit = num(t.target) && Number(t.target) > 0 ? Number(t.target) : null;
      const colors = window.__chipHeat && limit !== null ? window.__chipHeat.color(max, limit) : null;
      return {
        text: Math.round(f ? max * 9 / 5 + 32 : max) + "\u2009°" + (f ? "F" : "C"),
        color: colors ? colors.text : "#f3f4f6",
        bar: colors ? colors.bar : "#646b75"
      };
    }

    function render() {
      const card = document.getElementById("secControls");
      const row = $("ctlFanRow"), box = $("fanCooler"), seg = $("fanSeg");
      if (!card || !row || !box || !seg) return;
      const c = context(), f = c.fan;
      const loading = !f && !c.offline;
      const mode = f && f.mode === "cooler" ? "cooler" : "auto";
      const cooler = mode === "cooler";
      const current = cooler ? configured(f) : null;
      const ro = !loading && !!(c.viewOnly || (!c.can && !c.initial));
      const unsupported = !!f && !f.supported && !c.offline;
      const blocked = loading || ro || unsupported || c.offline || !!busy || !!c.initial;

      if (ro || unsupported) { draft = null; open = false; }
      const value = draft !== null ? draft : (cooler ? current : prefill(f));
      const dirty = draft !== null && (cooler ? draft !== current : false);
      const expanded = !ro && !unsupported && (cooler || open);

      let state = cooler ? "cooler" : "auto";
      if (open && !cooler) state = "draft";
      if (dirty) state = "dirty";
      if (error) state = "error";
      if (busy === "applying") state = "applying";
      if (c.offline) state = "offline";
      if (unsupported) state = "unsupported";
      if (ro) state = "readonly";
      if (loading || c.initial) state = "loading";

      card.classList.add("fc-on");
      card.dataset.fanState = state;
      hide(row, false);
      row.classList.toggle("fan-ro", unsupported);
      row.classList.toggle("fc-readonly", ro);

      // The header always reports the applied setting, never the pending slider value.
      const rpm = !c.offline && c.data && c.data.fan && num(c.data.fan.rpm) ? n0(c.data.fan.rpm) + " RPM" : "— RPM";
      const now = $("ctlFanNow");
      let header;
      if (state === "loading") header = '<span class="fc-skel fc-skel-text" aria-label="Loading fan settings"></span>';
      else if (unsupported) header = c.offline ? "— RPM · Not supported" : rpm + " · Not supported";
      else if (!f) header = "— RPM · Offline";
      else {
        const tele = c.data && c.data.fan ? c.data.fan.percent : null;
        const p = cooler ? current : (!c.offline && num(tele) ? Math.round(Number(tele)) : null);
        header = '<span class="fc-rpm">' + rpm + '</span><span class="fc-dot"> · </span><span class="fc-mode">' +
          (cooler ? "Cooler" : "Auto") + ' · ' + (p === null ? "—" : p + "%") + '</span>';
      }
      setHTML(now, header);

      hide($("fanLock"), !ro);
      hide(seg, ro);
      [...seg.querySelectorAll("button")].forEach(b => {
        const m = b.dataset.m;
        const draftTarget = open && !cooler;
        const selected = draftTarget ? m === "cooler" : m === mode;
        b.classList.toggle("on", selected && !draftTarget);
        b.classList.toggle("fc-draft", selected && draftTarget);
        b.setAttribute("aria-pressed", String(m === mode));
        b.disabled = blocked;
        if (m === "cooler") b.setAttribute("aria-expanded", String(expanded));
      });

      hide(box, !expanded);
      box.setAttribute("aria-busy", String(busy === "applying"));
      const auto = $("fanAutoInfo");
      const showAuto = !expanded && (state === "auto" || state === "readonly" || state === "offline" || state === "error" || state === "applying");
      hide(auto, !showAuto || (ro && cooler));
      // Keep the temperature visible for view-only Cooler users in the same compact row.
      if (ro && cooler) hide(auto, false);

      const skeleton = $("fanSkeleton");
      if (state === "loading") {
        if (!skeleton) {
          const sk = document.createElement("div");
          sk.id = "fanSkeleton"; sk.className = "fc-skeleton";
          sk.setAttribute("aria-hidden", "true");
          sk.innerHTML = '<span class="fc-skel"></span><span class="fc-skel"></span>';
          box.after(sk);
        }
      } else if (skeleton) skeleton.remove();

      const t = temperature(c);
      card.querySelectorAll(".fc-temp").forEach(el => {
        const b = el.querySelector("b");
        setText(b, t.text);
        if (b) b.style.color = t.color;
        const i = el.querySelector("i");
        if (i) i.style.background = t.bar;
      });

      // Use the existing top line for messages so desktop states keep the same height.
      let status = "", statusClass = "", detail = "";
      if (c.offline) { status = "Miner offline · last saved setting"; statusClass = "offline"; }
      else if (busy === "applying") { status = busyAction === "auto" ? "Switching to Auto…" : "Applying " + value + "%…"; statusClass = "applying"; }
      else if (error) { status = error.short; statusClass = "error"; detail = error.detail; }
      else if (success) { status = "Fan set to " + current + "%"; statusClass = "success"; }

      const temp = $("fanTemp"), st = $("fanStatus");
      // Success keeps the live temperature; the existing toast also confirms the change.
      const showStatus = !!status && statusClass !== "success";
      hide(temp, showStatus);
      hide(st, !showStatus);
      setHTML(st, (statusClass === "applying" ? SPIN : "") + '<span></span>');
      setText(st && st.querySelector("span"), status);
      if (st) {
        st.className = "fc-status " + statusClass;
        if (detail) st.title = detail; else st.removeAttribute("title");
      }
      const autoMsg = $("fanAutoMsg");
      if (autoMsg) {
        autoMsg.className = "fc-auto-msg " + statusClass;
        setText(autoMsg, status && statusClass !== "success" ? status : (ro ? "" : "Automatic fan speed"));
        if (detail) autoMsg.title = detail; else autoMsg.removeAttribute("title");
      }

      let label, readout;
      if (c.offline) { label = "Saved"; readout = (cooler ? current + "%" : value + "%"); }
      else if (cooler) {
        if (draft !== null && draft !== current) {
          label = '<span class="fc-prev">' + current + '% →</span>';
          readout = draft + "%";
        } else { label = success ? "Applied" : "Fixed speed"; readout = current + "%"; }
      } else { label = "Not applied"; readout = value + "%"; }

      // label contains only generated numeric markup above.
      const lab = $("fanReadLabel");
      setHTML(lab, label);
      let outText = readout;
      setText($("fanPctVal"), outText);
      const roEl = $("fanReadout");
      roEl.classList.toggle("pending", !c.offline && (dirty || (open && !cooler)));
      roEl.title = dirty ? "Pending " + draft + "%. Currently " + current + "%." :
        (!cooler && open ? "Still on Auto until you apply." : "");

      const sl = $("fanPct");
      if (Number(sl.value) !== value) sl.value = String(value);
      sl.disabled = blocked;
      sl.style.setProperty("--p", ((value - MIN) / (MAX - MIN) * 100) + "%");
      sl.setAttribute("aria-valuetext", value + "%" + (dirty || (!cooler && open) ? ", not applied" : ""));

      const back = $("fanBack"), apply = $("fanApply");
      setText(back, !cooler && open ? "Cancel" : "Back to Auto");
      back.disabled = blocked;

      const canApply = !blocked && ((cooler && dirty) || (!cooler && open) || (!!error && error.action === "cooler" && cooler && draft !== null));
      if (busy === "applying" && busyAction === "cooler") {
        setHTML(apply, SPIN + "<span>Applying…</span>");
      } else {
        setTextOnlyButton(apply, error && error.action === "cooler" ? "Retry" : "Apply");
      }
      apply.disabled = !canApply;
      apply.classList.toggle("active", canApply || (busy === "applying" && busyAction === "cooler"));

      // Legacy separate message must not add another row.
      const legacy = $("fanMsg");
      if (legacy) { legacy.hidden = true; }
    }
    function setTextOnlyButton(el, text) {
      setHTML(el, "<span></span>");
      setText(el.querySelector("span"), text);
    }

    function editable() {
      const c = context();
      return c.fan && c.can && !c.viewOnly && !c.offline && !c.initial && c.fan.supported && !busy;
    }
    function clearMessages() {
      error = null; frozen = null; success = false; clearTimeout(successTimer);
    }
    function discard() {
      draft = null;
      const c = context();
      if (!c.fan || c.fan.mode !== "cooler") open = false;
      if (frozen && c.fan && c.fan.mode === "cooler") draft = null;
      clearMessages();
      render();
    }

    async function commit(action) {
      if (!editable()) return;
      const c = context(), id = c.minerId;
      const cooler = c.fan.mode === "cooler";
      const before = Object.assign({}, c.fan);
      const target = draft !== null ? draft : (cooler ? configured(c.fan) : prefill(c.fan));
      if (action === "cooler" && cooler && target === configured(c.fan) && !(error && error.action === "cooler")) return;
      if (action === "auto" && !cooler) return;

      busy = "confirm"; busyAction = action;
      render();
      let pw;
      try {
        const retryError = !!error;
        const confirmed = action === "auto"
          ? await A.confirm("Return the fan to automatic speed?", "The miner will choose the fan speed again.", "Back to Auto")
          : await A.confirm("Set a fixed fan speed of " + target + "%?", NOTE, "Set " + target + "%");
        if (!confirmed) { finishLocal(id); return; }
        let now = context();
        if (now.minerId !== id || now.viewOnly || !now.can || now.offline) { finishLocal(id); return; }
        pw = await A.password();
        if (pw == null) { finishLocal(id); return; }
        now = context();
        if (now.minerId !== id || now.viewOnly || !now.can || now.offline || now.viewOnly) { finishLocal(id); return; }
        void retryError;
      } catch (e) {
        finishLocal(id);
        return;
      }

      busy = "applying";
      frozen = before;
      error = null; success = false; clearTimeout(successTimer);
      render();
      try {
        const body = { miner: id, mode: action, password: pw };
        if (action === "cooler") body.percent = target;
        const result = await A.post("/api/control/fan", body);
        if (result && result.ok === false) throw new Error(result.error || result.message || "The miner refused the change.");
        if (A.get().minerId !== id) return;
        const next = {
          supported: before.supported,
          mode: action,
          percent: action === "cooler" ? target : (cooler ? configured(before) : before.percent)
        };
        next.last_percent = action === "cooler" ? target :
          (valid(before.last_percent) ? before.last_percent : (valid(remembered.get(id)) ? remembered.get(id) : null));
        frozen = null; busy = null; busyAction = null;
        draft = null; open = false; error = null;
        if (action === "cooler") {
          remembered.set(id, target);
          success = true;
          successTimer = setTimeout(() => { success = false; render(); }, 2200);
        }
        A.saved(next, result);
        if (A.toast) A.toast(action === "auto" ? "Fan set to Auto" : "Fan set to " + target + "%");
        render();
      } catch (e) {
        if (A.get().minerId !== id) return;
        busy = null; busyAction = null;
        frozen = before;
        if (action === "cooler") draft = target;
        error = {
          action,
          short: action === "auto" ? "Couldn't switch to Auto" : "Couldn't apply " + target + "%",
          detail: (e && e.message) || "The miner did not respond."
        };
        render();
      }
    }
    function finishLocal(id) {
      if (miner !== id) return;
      busy = null; busyAction = null;
      render();
    }

    function openDraft() {
      const c = context();
      if (!open) {
        clearMessages();
        open = true;
        draft = prefill(c.fan);
      }
      render();
      const sl = $("fanPct");
      if (sl && !sl.disabled) sl.focus({ preventScroll: true });
      if (window.innerWidth < 1280) {
        const box = $("fanCooler");
        if (box) box.scrollIntoView({ block: "nearest", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
      }
    }

    document.addEventListener("click", e => {
      const card = document.getElementById("secControls");
      if (!card || !card.contains(e.target)) return;
      const modeBtn = e.target.closest("#fanSeg button");
      const apply = e.target.closest("#fanApply");
      const back = e.target.closest("#fanBack");
      if (!modeBtn && !apply && !back) return;
      e.preventDefault();
      e.stopPropagation();
      if (!editable()) return;
      const c = context(), cooler = c.fan.mode === "cooler";
      if (modeBtn) {
        if (modeBtn.dataset.m === "cooler") {
          if (cooler) { const sl = $("fanPct"); if (sl) sl.focus({ preventScroll: true }); }
          else openDraft();
        } else if (cooler) commit("auto");
        else if (open) discard();
        else if (error) discard();
      } else if (apply) {
        if (!apply.disabled) commit("cooler");
      } else if (back) {
        if (cooler) commit("auto"); else discard();
      }
    }, true);

    document.addEventListener("input", e => {
      if (!e.target || e.target.id !== "fanPct" || !$("fanPct") || e.target !== $("fanPct")) return;
      if (!editable()) { render(); return; }
      const c = context(), v = clamp(e.target.value);
      if (c.fan.mode === "cooler") {
        // Moving the slider after an error keeps the new draft.
        draft = v === configured(c.fan) && !error ? null : v;
      } else if (open) draft = v;
      success = false;
      render();
    });

    document.addEventListener("keydown", e => {
      if (e.key !== "Escape" || document.querySelector(".dialog")) return;
      const card = document.getElementById("secControls");
      if (!card || !card.contains(e.target)) return;
      if (!e.target.closest("#fanCooler,#ctlFanRow") || !editable()) return;
      if (draft !== null || open || error) {
        const wasOpen = open;
        discard();
        e.preventDefault();
        e.stopPropagation();
        if (wasOpen) {
          const b = card.querySelector('#fanSeg [data-m="cooler"]');
          if (b) b.focus({ preventScroll: true });
        }
      }
    });
    window.addEventListener("hw:tempunit", () => render());
    window.addEventListener("hw:live", () => queueMicrotask(render));

    return { render };
  }

  // Upgrade existing markup in place; preserves all existing IDs.
  function ensureMarkup() {
    const card = document.getElementById("secControls");
    if (!card || card.querySelector("#fanCooler.fc")) return;
    const row = card.querySelector("#ctlFanRow"), box = card.querySelector("#fanCooler");
    if (!row || !box) return;
    row.outerHTML = markup.row;
    box.outerHTML = markup.panel + markup.auto;
  }

  window.HWFanControl = {
    markup,
    attach(adapter) {
      const ctl = attach(adapter);
      return {
        render() { ensureMarkup(); ctl.render(); },
        ownsCard() { return !!document.querySelector("#secControls #fanCooler.fc"); }
      };
    }
  };
})();
