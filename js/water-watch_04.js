/* Water Outages strip on the Outages tab. Renders what the hourly Water
   Utility Incident Watch task is tracking, from data/water_watch.json, which
   the task commits to this repository after each run (contract in
   data/README.md). Same origin as the page, so no proxy and no sign-in.
   Rechecks every five minutes while the page is visible. */
(function () {
  const W = window.WUEM;
  const { html, raw, safeUrl, fmtZoned, fmtDay } = W;
  const POLL_MS = 5 * 60 * 1000;
  /* 72-hour rule. The watch task tracks incidents until a source confirms
     they are resolved, and many sources never say so, so the file keeps
     growing. The strip therefore ages reports out on its own:
       - any report the watch has not re-confirmed (last_updated) in 72 hours
         is hidden, whatever its status;
       - a routine report (Ring 2-3, WashU impact none) is also hidden 72
         hours after it was first seen, even if the watch keeps touching it.
     Ring 1 and possible/likely/confirmed-impact reports stay as long as the
     watch keeps re-confirming them. Resolved reports never show. Hidden
     reports stay in the file; nothing is deleted. */
  const MAX_AGE_H = 72;
  const el = document.querySelector("[data-water]");
  if (!el) return;

  let data = null, lastChecked = null, lastError = null, noneYet = false, timer = null;

  const bust = u => u + (u.includes("?") ? "&" : "?") + "t=" + Date.now();
  const lower = v => String(v == null ? "" : v).toLowerCase();

  const chip = (cls, text) => html`<span class="bw-chip ${cls}">${text}</span>`;
  const levelChip = lvl => {
    const k = lower(lvl);
    return html`<span class="bw-chip ${k === "alert" ? "bw-chip--high" : k === "watch" ? "bw-chip--watch" : "bw-chip--normal"}"><span class="bw-chip-dot"></span>${lvl || "normal"}</span>`;
  };
  const statusChip = s => chip(lower(s) === "resolved" ? "bw-chip--quiet" : "bw-chip--watch", s || "open");
  const impactChip = v => { const k = lower(v); return chip(k === "likely" || k === "confirmed" ? "bw-chip--high" : k === "possible" ? "bw-chip--watch" : "bw-chip--quiet", "Impact " + (v || "none")); };
  const levelMeaning = { normal: "Nothing affecting WashU", watch: "Possible impact or Ring 1 item", alert: "Likely or confirmed impact, or a boil order touching an asset" };

  const firstSentence = s => { const m = String(s || "").match(/^.*?[.!?](\s|$)/); return m ? m[0].trim() : String(s || ""); };

  /* Boil orders. The watch task writes boil_order (true or false) on every
     report it creates or updates, and hasBoilOrder below uses that answer as
     given. Reports written before the field existed (Dec 21, 2026) carry no
     such field and are read from their text, as follows.

     The watch writes free text, and nearly every report says something like
     "no streets or boil advisory", so matching the phrase alone counts the
     denials. Each mention is read inside its own clause instead:
       none   denied: "no boil advisory", "no street, times or boil order"
       maybe  conditional: "escalate if ... a boil advisory is published"
       ref    a pointer, not a statement: "boil-order event", "boil-advisory
              page", "boil order still listed", another alert named by number
       off    lifted or cancelled in the same clause
       on     anything else, including "boil order once service is restored"
     A lift that is denied or still to come ("no lift shown", "resolve when the
     lift is posted") leaves the order on. The assessment is the latest reading,
     so it decides, and the title decides only when the assessment says nothing
     either way. Where a report can be read both ways it is counted, because an
     order shown after it has lifted costs less than one missed: any "on" counts,
     and a recorded lift does not clear a report that still awaits another one.
     Checked against every hourly sync from Nov 11 to Dec 21, 2026. */
  const BOIL_RE = /\bboil(?:[- ]water)?[- ](?:orders?|advisor(?:y|ies)|notices?)\b/gi;
  const LIFT_RE = /\b(?:lift(?:s|ed|ing)?|cancel(?:s|led|ed|lation)?|rescind(?:s|ed)?|expired|ended|withdrawn)\b/gi;
  const NOT_YET = /\b(?:no|not|without|until|when|once|if|awaiting|pending)\b/i;
  const NOT_YET_AFTER = /^\s*(?:(?:is|was|has)\s+)?(?:not|pending|expected|unconfirmed|to follow)\b/i;
  // "St. Louis", "N. Broadway" and "p.m." are not sentence ends.
  const plainStops = s => String(s == null ? "" : s)
    .replace(/\b(St|Ste|Ave|Blvd|Rd|Dr|Mt|Ft|Hwy|Pkwy|Ct|Ln|approx|est|Co|Inc|hr|hrs|mi)\./g, "$1")
    .replace(/\b([ap])\.m\./gi, "$1m")
    .replace(/\b([A-Z])\.(?=\s)/g, "$1");
  const clausesOf = s => plainStops(s).split(/[.!?]+(?:\s+|$)|[;:]\s+/);
  const BE = "(?:(?:is|was|were|has been|have been)\\s+)?";
  const R_NOT_LIFTED = new RegExp("^\\s*" + BE + "(?:not|never)\\s+(?:yet\\s+)?(?:been\\s+)?lift", "i");
  const R_LIFTED = new RegExp("^\\s*" + BE + "lift", "i");
  const R_DENIED = new RegExp("^\\s*" + BE + "(?:not|never)\\b", "i");
  const IF_CUE = /\b(?:if|unless|whether|in case|should|could|would|might|(?:watch|check|look|monitor)(?:ing)? for)\b/i;
  // A lift named in clause c at match k that is denied or still awaited.
  const liftPending = (c, k) => NOT_YET.test(c.slice(0, k.index).split(",").pop()) || NOT_YET_AFTER.test(c.slice(k.index + k[0].length));
  const boilMentions = (text, isTitle) => {
    const out = [];
    clausesOf(text).forEach(c => {
      BOIL_RE.lastIndex = 0;
      let m;
      while ((m = BOIL_RE.exec(c))) {
        const L = c.slice(0, m.index), R = c.slice(m.index + m[0].length);
        // A page or file name ("boil-advisory.php") is not a statement.
        if (c.charAt(m.index - 1) === "/" || /^[.\/]\w/.test(R)) continue;
        let kind = "on";
        if (R_NOT_LIFTED.test(R)) kind = "on";
        else if (R_LIFTED.test(R)) kind = NOT_YET.test(L.split(",").pop()) ? "on" : "off";
        else if (R_DENIED.test(R)) kind = "none";
        else if (IF_CUE.test(L)) kind = "maybe";
        else if (/\b(?:no|not|without|never|neither|nor)\s+(?:(?!(?:and|but|with|then|while|after)\b)[\w'’\/-]+\s+){0,3}$/i.test(L)) kind = "none";
        else if (/\b(?:no|not|without|never|neither)\b/i.test(L) && (/\b(?:or|nor)\s+(?:[\w'’\/-]+\s+){0,2}$/i.test(L) || /^\s+(?:or|nor)\b/i.test(R))) kind = "none";
        else if (/^\s+(?:events?|alerts?|text|pages?|lists?|datasets?|(?:still\s+)?(?:listed|tracked))\b/i.test(R)) kind = "ref";
        // In an assessment, "boil advisory 146581" names another alert; that alert's own report carries the order.
        else if (!isTitle && /^\s+#?\d{5,7}\b/.test(R)) kind = "ref";
        // "... (repair plus boil advisory), not St. Louis County": the clause itself places it somewhere else.
        else if (/\bnot (?:in |within )?St\.? Louis\b|\bout[- ]of[- ](?:region|state|area)\b/i.test(R)) kind = "ref";
        else {
          LIFT_RE.lastIndex = 0;
          let k;
          while ((k = LIFT_RE.exec(c))) {
            if (!liftPending(c, k)) { kind = "off"; break; }
          }
        }
        out.push(kind);
      }
    });
    return out;
  };
  // True when any clause, with or without the word "boil", speaks of a lift that
  // has not happened: "advisory 146585 has no lift notice", "keep open until the
  // lift is posted". It keeps a report counted through a partial lift.
  const awaitsLift = text => clausesOf(text).some(c => {
    LIFT_RE.lastIndex = 0;
    let k, found = false;
    while ((k = LIFT_RE.exec(c))) if (liftPending(c, k)) found = true;
    return found;
  });
  const readsAsBoilOrder = r => {
    const a = boilMentions(r.assessment);
    if (a.includes("on")) return true;
    if (a.includes("off")) return awaitsLift(r.assessment);
    if (a.includes("none")) return false;
    const t = boilMentions(r.title, true);
    return t.includes("on") && !t.includes("off");
  };
  // The task's own answer: true, false, or null when the report has none. The
  // contract is a JSON boolean; "yes"/"no" and "true"/"false" strings are
  // accepted, and anything else is treated as missing.
  const boilFlag = r => {
    const v = r.boil_order;
    if (v === true || v === false) return v;
    const s = lower(v).trim();
    return s === "true" || s === "yes" ? true : s === "false" || s === "no" ? false : null;
  };
  const hasBoilOrder = r => {
    const flag = boilFlag(r);
    return flag === null ? readsAsBoilOrder(r) : flag;
  };
  // Rings 1 and 2 are St. Louis City and County; ring 3 is everything beyond. A
  // report with no usable ring is treated as local, so it is not lost.
  const isLocal = r => !(Number(r.ring) >= 3);
  // The run note carries an "Unreachable: a, b, c." clause; surface it on its own.
  const unreachableOf = note => { const m = String(note || "").match(/Unreachable:\s*([^.]+)\./i); return m ? m[1].split(/,\s*/).map(s => s.trim()).filter(Boolean) : []; };
  const hostOf = u => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch (e) { return ""; } };

  const hoursSince = iso => { const t = Date.parse(iso || ""); return isNaN(t) ? NaN : (Date.now() - t) / 36e5; };
  const isPriority = r => Number(r.ring) === 1 || /^(possible|likely|confirmed)$/.test(lower(r.washu_impact));
  const isOpen = r => lower(r.status) !== "resolved";
  // A report with no parseable timestamp cannot be aged, so it stays visible.
  const isExpired = r => hoursSince(r.last_updated || r.first_seen) > MAX_AGE_H
    || (!isPriority(r) && hoursSince(r.first_seen) > MAX_AGE_H);
  const visibleIncidents = rows => rows.filter(r => isOpen(r) && !isExpired(r));

  async function fetchJson(path) {
    const r = await fetch(bust(path), { cache: "no-store" });
    if (!r.ok) { const e = new Error(path + " answered HTTP " + r.status); e.status = r.status; throw e; }
    return r.json();
  }

  async function check() {
    try {
      const d = await fetchJson("data/water_watch.json");
      if (!d || !d.latest) throw new Error("data/water_watch.json has no latest run");
      data = { latest: d.latest, incidents: Array.isArray(d.incidents) ? d.incidents : [] };
      lastError = null; noneYet = false;
    } catch (e) {
      if (e && e.status === 404 && !data) { noneYet = true; lastError = null; }
      else lastError = e && e.message ? e.message : String(e);
    }
    lastChecked = new Date();
    render();
    publish();
  }

  function render() {
    const latest = data && data.latest;
    const rows = data ? data.incidents.slice() : [];
    const active = visibleIncidents(rows)
      .sort((a, b) => String(b.last_updated || "").localeCompare(String(a.last_updated || "")) || String(b.id || "").localeCompare(String(a.id || "")));
    const aged = rows.filter(r => isOpen(r) && isExpired(r)).length;
    const ring1 = active.filter(r => Number(r.ring) === 1 || /^(possible|likely|confirmed)$/.test(lower(r.washu_impact))).length;
    const boilRows = active.filter(hasBoilOrder);
    const boil = boilRows.filter(isLocal).length;
    const boilFar = boilRows.length - boil;
    const unreachable = latest ? unreachableOf(latest.note) : [];
    const checked = lastChecked ? fmtZoned(lastChecked.toISOString()) : "";

    const subline = !data
      ? (lastError ? "Water watch unavailable. " + lastError : noneYet ? "No water watch run yet. It runs hourly." : "Reading the water watch…")
      : "Hourly water incident watch · generated " + fmtZoned(latest.run_at) + " · alert level " + lower(latest.alert_level || "normal");

    el.innerHTML = String(html`
      <div class="eyebrow mb-4">Water · Missouri American Water and City of St. Louis Water Division</div>
      <div class="sub mb-18">${subline}</div>
      ${data ? html`
      <div class="metric-strip">
        <div class="metric">
          <span class="meta-caps">Alert level</span>
          <span class="metric-value ww-tile-chip">${levelChip(latest.alert_level)}</span>
          <span class="sub">${levelMeaning[lower(latest.alert_level)] || "From the latest run"}</span>
        </div>
        <div class="metric">
          <span class="meta-caps">Open incidents</span>
          <span class="metric-value">${String(active.length)}</span>
          <span class="sub">${aged ? "Open or monitoring · " + aged + " older than " + MAX_AGE_H + " h hidden" : "Open or monitoring"}</span>
        </div>
        <div class="metric">
          <span class="meta-caps">Ring 1 / possible+</span>
          <span class="metric-value">${String(ring1)}</span>
          <span class="sub">Could touch a WashU asset</span>
        </div>
        <div class="metric">
          <span class="meta-caps">Boil orders</span>
          <span class="metric-value" style="color: ${boil ? "#ec3013" : "#201e1d"};">${String(boil)}</span>
          <span class="sub">${"St. Louis City and County" + (boilFar ? " · " + boilFar + " more elsewhere" : "")}</span>
        </div>
      </div>
      <div class="two-col two-col--power">
        <div class="col">
          <div class="list-head">Tracked incidents</div>
          ${aged ? html`<div class="sub" style="padding-bottom: 8px;">Reports not re-confirmed by the watch in ${String(MAX_AGE_H)} hours are dropped from this list (${String(aged)} today). They stay in the archive file.</div>` : ""}
          ${active.length ? active.map(r => html`
          <div class="item">
            <span class="item-title">${r.title || r.id}</span>
            <span class="sub">${[r.location, r.ring ? "Ring " + r.ring : "", r.first_seen ? "first seen " + fmtDay(r.first_seen) : ""].filter(Boolean).join(" · ")}</span>
            <span class="ww-meta">${statusChip(r.status)}${impactChip(r.washu_impact)}<span class="caps-sm">${[r.confidence ? "Confidence " + r.confidence : "", r.single_source ? "single-source" : ""].filter(Boolean).join(" · ")}</span></span>
            ${r.assessment ? html`<span class="item-desc">${firstSentence(r.assessment)}</span>` : ""}
            ${Array.isArray(r.affected_assets) && r.affected_assets.length ? html`<span class="caps-sm">Assets: ${r.affected_assets.join(", ")}</span>` : ""}
            ${Array.isArray(r.sources) && safeUrl(r.sources[0]) !== "#" ? html`<a class="sec-link" href="${safeUrl(r.sources[0])}" target="_blank" rel="noopener noreferrer">${hostOf(r.sources[0]) || "Source"} ↗</a>` : ""}
          </div>`) : html`<div class="quiet" style="padding-top: 12px;">No water utility incidents being tracked. Last run ${fmtZoned(latest.run_at)}.</div>`}
        </div>
        <div class="col">
          <div class="list-head">Run note</div>
          ${latest.top_incident ? html`<div class="item"><span class="item-title">${latest.top_incident}</span></div>` : ""}
          ${latest.note ? html`<div class="item"><span class="ww-note">${latest.note}</span></div>` : ""}
          ${unreachable.length ? html`<div class="item"><span class="caps-sm">Unreachable this run</span><span class="sub">${unreachable.join(" · ")}</span></div>` : ""}
        </div>
      </div>` : ""}
      <div class="bw-source" style="padding-left: 0; padding-right: 0;">
        <span>${checked ? "Checked " + checked + " · rechecks every 5 minutes" : ""}${lastError && data ? raw(' · <span style="color: #ae1800;">Last check failed. Showing the run from ' + W.html`${fmtZoned(latest.run_at)}` + ".</span>") : ""}</span>
        <span class="sub">Missouri American Water's advisory map is below</span>
      </div>`);
  }

  // The All-Hazards situation summary reads this, like the other tabs' context.
  function publish() {
    window.__omContext = window.__omContext || {};
    window.__omContext.water = data ? {
      latest: data.latest,
      tracked: visibleIncidents(data.incidents).length,
      updated: new Date().toISOString()
    } : null;
    window.dispatchEvent(new CustomEvent("om-context"));
  }

  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(() => { if (document.visibilityState !== "hidden") check(); schedule(); }, POLL_MS);
  }
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && lastChecked && Date.now() - lastChecked.getTime() > POLL_MS) check();
  });

  render();
  check();
  schedule();
})();
