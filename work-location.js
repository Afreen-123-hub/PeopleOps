// "Work location" card on the Attendance page.
//
// Self-contained: it loads its own per-month data from /api/work-location (GreytHR swipes + day status)
// and never touches the dashboard's main dataset. It only reads two things from app.js:
// dataset (to show each person's team) and apiFetch (authenticated requests).
//
// Rules, per working day:
//   biometric swipe at an office door (with or without a sign-in) -> Work from office
//   explicit GreytHR WFH status                                   -> Work from home
//   web or mobile sign-in without location evidence                -> Location unconfirmed
//   no swipe, GreytHR shows a leave code (CL, SL, ...)             -> On leave
//   no swipe otherwise                                             -> Absent
// People on a holiday or weekly off that day are left out of the counts.
//
// Times: check-in is the first swipe. Today, the latest swipe is shown as "Last swipe · still in office",
// because a mid-day swipe is usually a break; on past days it is the check-out, with hours worked.
// Search at the top: picking someone shows only that employee's day. Clicking a row in the list opens
// the same day detail under that row: every swipe of the day on a timeline, check-in, last swipe and hours.
(function () {
  "use strict";

  var CATS = [
    { key: "office", label: "Work from office" },
    { key: "wfh",    label: "Work from home" },
    { key: "unknown", label: "Location unconfirmed" },
    { key: "absent", label: "Absent", todayLabel: "Not signed in yet" },
    { key: "leave",  label: "On leave" }
  ];
  var CAT_BY = {};
  CATS.forEach(function (c) { CAT_BY[c.key] = c; });
  var NON_LEAVE = { P: 1, A: 1, H: 1, OFF: 1, WFH: 1 };
  var PAGE = 25;
  var POLL_MS = 8000;

  var ICON = {
    bio: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M7 15h4M7 11h10"/></svg>',
    web: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></svg>',
    mob: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><rect x="7" y="2" width="10" height="20" rx="2"/><path d="M11 18h2"/></svg>'
  };

  // ---------- dates (ISO strings, UTC arithmetic so timezones never shift a day) ----------
  function pad(n) { return (n < 10 ? "0" : "") + n; }
  function localToday() { var d = new Date(); return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()); }
  function D(s) { return new Date(s + "T00:00:00Z"); }
  function iso(d) { return d.toISOString().slice(0, 10); }
  function add(s, n) { var d = D(s); d.setUTCDate(d.getUTCDate() + n); return iso(d); }
  function isWeekend(s) { var w = D(s).getUTCDay(); return w === 0 || w === 6; }
  function fmt(s) { return D(s).toLocaleDateString("en-GB", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short", year: "numeric" }); }
  function esc(v) { return String(v == null ? "" : v).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function toMin(t) { var p = String(t).split(":"); return (+p[0]) * 60 + (+p[1]); }
  function hm(m) { return pad(Math.floor(m / 60)) + ":" + pad(m % 60); }
  function dur(m) { return Math.floor(m / 60) + "h " + pad(m % 60) + "m"; }
  function nowMin() { var d = new Date(); return d.getHours() * 60 + d.getMinutes(); }
  function people(n) { return n + (n === 1 ? " person" : " people"); }
  function normKey(v) { return String(v == null ? "" : v).trim().toLowerCase().replace(/[^a-z0-9]+/g, ""); }

  var TODAY = localToday();
  var MIN = add(TODAY, -366);

  // person: row whose detail is open in the list. focus: employee picked from the search (shown alone).
  var state = { day: TODAY, filter: null, query: "", showAll: false, person: null, focus: null, dropOpen: false, active: -1 };
  var pendingFocus = null;
  var months = {};   // "YYYY-MM" -> { status: "loading" | "ready" | "building" | "error", payload, message }
  var pollTimer = null;
  var bound = false;

  function root() { return document.getElementById("workLocationCard"); }
  function isVisible() { var v = document.getElementById("attendance"); return !!(v && v.classList.contains("active-view")); }

  // ---------- data ----------
  function loadMonth(m, force) {
    var cur = months[m];
    if (cur && cur.status === "loading") return;
    if (cur && !force) return; // only polling or an explicit Retry fetches again
    months[m] = { status: "loading", payload: cur && cur.payload, prev: cur && cur.status === "building" ? cur : null };
    apiFetch("/api/work-location?month=" + encodeURIComponent(m))
      .then(function (res) {
        if (!res) return null; // apiFetch already redirected to login
        return res.json().then(function (body) { return { ok: res.ok, body: body }; });
      })
      .then(function (r) {
        if (!r) return;
        var b = r.body || {};
        if (r.ok && b.days) months[m] = { status: "ready", payload: b };
        else if (r.ok && b.building && b.error) {
          // The last background fetch failed. It is retried on every poll, but say so instead of waiting silently.
          console.warn("Work location: GreytHR fetch failed:", b.error);
          months[m] = { status: "error", message: "Could not fetch swipes from GreytHR. Check the GreytHR settings on the server, then retry." };
        }
        else if (r.ok && b.building) months[m] = { status: "building", done: b.done || 0, total: b.total || 0 };
        else months[m] = { status: "error", message: b.error || "Work location data could not be loaded." };
      })
      .catch(function () { months[m] = { status: "error", message: "Could not reach the server. Check your connection and retry." }; })
      .then(function () { schedulePoll(m); safeRender(); });
  }

  // While the server is still fetching from GreytHR, check back every few seconds.
  function schedulePoll(m) {
    var cur = months[m];
    var waiting = cur && (cur.status === "building" || (cur.status === "ready" && cur.payload.refreshing));
    if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
    if (!waiting) return;
    pollTimer = setTimeout(function () {
      pollTimer = null;
      if (isVisible() && state.day.slice(0, 7) === m) loadMonth(m, true);
    }, POLL_MS);
  }

  // Team names come from the dashboard's own employee list, matched by GreytHR id, employee number or name.
  var teamIndex = null, teamIndexFor = null;
  function teamOf(p) {
    var list = (typeof dataset !== "undefined" && dataset && dataset.employees) || [];
    if (teamIndexFor !== list) {
      teamIndexFor = list;
      teamIndex = {};
      list.forEach(function (e) {
        var sk = e.sourceKeys || {};
        [String(e.id || ""), String(sk.greythr || ""), String(sk.biometric || ""), "name:" + normKey(e.name)].forEach(function (k) {
          if (k && k !== "name:" && e.team && !teamIndex[k]) teamIndex[k] = e.team;
        });
      });
    }
    return teamIndex[p.no] || teamIndex[p.id] || teamIndex["name:" + normKey(p.name)] || "";
  }

  // The name opens the person's dashboard profile (app.js) when they have one; the rest of the
  // row still opens the day's swipe detail.
  function nameCell(r) {
    var found = window.findEmployeeByAnyKey && window.findEmployeeByAnyKey(r.no, r.id, r.name);
    if (!found) return "<b>" + esc(r.name) + "</b>";
    return '<button type="button" class="emp-link" data-wl-profile="' + esc(found.id) + '" title="Open profile">' + esc(r.name) + "</button>";
  }

  function classify(rec) {
    if (rec.bi) return "office";
    var parts = String(rec.s || "").toUpperCase().split("/").filter(Boolean);
    if (parts.some(function (p) { return !NON_LEAVE[p]; })) return "leave";
    if (parts.indexOf("WFH") >= 0) return "wfh";
    if (rec.wi) return "unknown";
    if (parts.length && parts.every(function (p) { return p === "H" || p === "OFF"; })) return "off";
    return "absent";
  }

  function rowLocation(r) {
    var door = String(r.rec.door || "").trim();
    if (r.cat === "office" && door) {
      return /^(codework[- ]beta|beta)$/i.test(door) ? "Beta Office" : door;
    }
    return catLabel(r.cat);
  }

  function rowsFor(payload, day) {
    var recs = (payload.days && payload.days[day]) || {};
    // inScope (app.js) also leaves out a manager's own record, which only their manager may see.
    var visible = (payload.people || []).filter(function (p) { return typeof inScope !== "function" || inScope(p.no); });
    return visible.map(function (p) {
      var rec = recs[p.id] || {};
      return { id: p.id, no: p.no, name: p.name, team: teamOf(p), rec: rec, cat: classify(rec) };
    });
  }

  // ---------- cells ----------
  function howCell(r) {
    var rec = r.rec, parts = [];
    if (rec.bi) parts.push('<span class="wl-src">' + ICON.bio + "Biometric</span>");
    if (rec.wi) parts.push('<span class="wl-src">' + (rec.mob ? ICON.mob + "Mobile sign-in" : ICON.web + "Web sign-in") + "</span>");
    if (parts.length) return parts.join(" + ");
    var showStatus = rec.s && !(state.day === TODAY && r.cat === "absent");
    return '<span class="wl-dim">No swipe' + (showStatus ? " · GreytHR: " + esc(rec.s) : "") + "</span>";
  }

  function inCell(r) {
    var rec = r.rec;
    if (r.cat === "office") return '<div class="wl-io"><b>' + esc(rec.bi) + "</b><small>Biometric" + (rec.door ? " · " + esc(rec.door) : "") + "</small></div>";
    if (rec.wi) return '<div class="wl-io"><b>' + esc(rec.wi) + "</b><small>" + (rec.mob ? "Mobile" : "Web") + " sign-in</small></div>";
    return '<span class="wl-dim">—</span>';
  }

  // Today the latest swipe is not a check-out yet; on past days it is, and hours are added.
  function outCell(r) {
    var rec = r.rec, today = state.day === TODAY;
    if (r.cat === "office") {
      if (!rec.bo) return today
        ? '<div class="wl-io"><b class="wl-dim">No swipe yet</b><small>since check-in</small></div>'
        : '<div class="wl-io"><b class="wl-dim">—</b><small>No check-out recorded</small></div>';
      if (today) return '<div class="wl-io"><b>' + esc(rec.bo) + '</b><small><span class="wl-live">Last swipe · still in office</span></small></div>';
      return '<div class="wl-io"><b>' + esc(rec.bo) + '<span class="wl-hrs">' + dur(toMin(rec.bo) - toMin(rec.bi)) + "</span></b>" +
        "<small>Check-out · Biometric" + (rec.door ? " · " + esc(rec.door) : "") + "</small></div>";
    }
    if (rec.wi) {
      if (!rec.wo) return today
        ? '<div class="wl-io"><b class="wl-dim">Not yet</b><small><span class="wl-live">still signed in</span></small></div>'
        : '<div class="wl-io"><b class="wl-dim">—</b><small>No sign-out recorded</small></div>';
      return '<div class="wl-io"><b>' + esc(rec.wo) + (today ? "" : '<span class="wl-hrs">' + dur(toMin(rec.wo) - toMin(rec.wi)) + "</span>") +
        "</b><small>Signed out · " + (rec.mob ? "Mobile" : "Web") + " sign-in</small></div>";
    }
    return '<span class="wl-dim">—</span>';
  }

  // ---------- how it works ----------
  // Every swipe of the day, as minutes since midnight. Older cached data only has first/last.
  function swipesOf(r) {
    var rec = r.rec;
    if (r.cat === "office") return (rec.bs || [rec.bi, rec.bo].filter(Boolean)).map(function (t) { return { t: toMin(t) }; });
    if (rec.wi) {
      var rs = rec.rs || [rec.wi + "i"].concat(rec.wo ? [rec.wo + "o"] : []);
      return rs.map(function (x) { return { t: toMin(x.slice(0, 5)), out: x.slice(5) === "o" }; });
    }
    return [];
  }

  function timelineSvg(r, s, today) {
    var office = r.cat === "office", col = office ? "#0d9488" : "#1d4ed8";
    var first = s[0].t, last = s[s.length - 1].t, now = nowMin();
    var hasOut = !office && s.some(function (q) { return q.out; });
    var running = today && (office || !hasOut) && now > last;
    var endT = running ? now : last;
    var start = Math.min(8 * 60, Math.floor(first / 60) * 60), stop = Math.max(20 * 60, Math.ceil(endT / 60) * 60);
    var W = 1040, H = 120, L = 20, R = 20, y0 = 62;
    var x = function (t) { return L + (t - start) / (stop - start) * (W - L - R); };
    var svg = '<svg class="wl-tl" viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="Swipes for ' + esc(r.name) + '">' +
      '<defs><pattern id="wlHatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">' +
      '<rect width="3" height="6" fill="' + col + '" opacity=".35"/></pattern></defs>';
    for (var h = start; h <= stop; h += 120) {
      svg += '<line class="wl-tl-grid" x1="' + x(h) + '" x2="' + x(h) + '" y1="30" y2="' + (y0 + 18) + '"/>' +
        '<text class="wl-tl-axis" x="' + x(h) + '" y="' + (H - 8) + '" text-anchor="middle">' + hm(h) + "</text>";
    }
    svg += '<rect x="' + x(first) + '" y="' + (y0 - 7) + '" width="' + Math.max(2, x(endT) - x(first)) + '" height="14" rx="4" fill="' + col + '" opacity=".18"/>';
    if (running) {
      svg += '<rect x="' + x(last) + '" y="' + (y0 - 7) + '" width="' + Math.max(0, x(now) - x(last)) + '" height="14" fill="url(#wlHatch)"/>' +
        '<line x1="' + x(now) + '" x2="' + x(now) + '" y1="24" y2="' + (y0 + 18) + '" stroke="#0f1c2e" stroke-width="1.5" stroke-dasharray="3 3"/>' +
        '<text x="' + (x(now) + 6) + '" y="30" font-size="11" font-weight="700" fill="#0f1c2e">now ' + hm(now) + "</text>";
    }
    s.forEach(function (q, i) {
      var edge = i === 0 || i === s.length - 1;
      var role = i === 0 ? (office ? "Check-in" : "Signed in")
        : office ? (i === s.length - 1 ? (today ? "Last swipe" : "Check-out") : "Swipe in between")
        : (q.out ? "Signed out" : "Signed in");
      svg += '<circle cx="' + x(q.t) + '" cy="' + y0 + '" r="' + (edge ? 7 : 5) + '" fill="' + (edge ? col : "#fff") + '" stroke="' + col + '" stroke-width="2.5">' +
        "<title>" + role + " · " + hm(q.t) + "</title></circle>";
      if (edge) svg += '<text x="' + x(q.t) + '" y="' + (y0 - 16) + '" font-size="11.5" font-weight="700" text-anchor="middle" fill="#0f1c2e">' + hm(q.t) + "</text>";
    });
    return { svg: svg + "</svg>", running: running, hasOut: hasOut, now: now };
  }

  // One person's day: header, then the swipe timeline and four boxes (or a sentence when there are no swipes).
  // big = the one-employee view opened from the search; otherwise it opens under the person's row.
  function detailHtml(r, big) {
    var today = state.day === TODAY, dayText = fmt(state.day);
    var head = '<div class="wl-d-head"><div><p class="eyebrow">Day detail</p>' +
      "<h3>" + esc(r.name) + ' <span class="wl-chip wl-' + r.cat + '">' + esc(rowLocation(r)) + "</span>" +
      "<small>" + esc(r.no) + (r.team ? " · " + esc(r.team) : "") + " · " + esc(dayText) + "</small></h3></div>" +
      '<button type="button" class="wl-d-close" ' + (big ? 'data-wl-back="1" aria-label="Back to everyone"' : 'data-wl-close="1" aria-label="Close detail"') + ">×</button></div>";

    var body, s = swipesOf(r);
    if (!s.length) {
      var why = r.cat === "leave" ? "GreytHR shows <b>" + esc(r.rec.s) + "</b> (leave) for " + esc(dayText) + ", so " + esc(r.name) + " is counted as <b>On leave</b>."
        : r.cat === "wfh" ? "GreytHR reports work from home for this day. No sign-in times were recorded."
        : r.cat === "off" ? esc(dayText) + " is a holiday or weekly off for " + esc(r.name) + ", so they are not counted."
        : today ? esc(r.name) + " hasn’t swiped or signed in yet today, so they show as <b>Not signed in yet</b>. They move to a tile as soon as they swipe."
        : "No biometric swipe and no sign-in on " + esc(dayText) + ", and no leave in GreytHR, so " + esc(r.name) + " is counted as <b>Absent</b>.";
      body = '<p class="wl-nodata">' + why + "</p>";
    } else {
      var office = r.cat === "office", tl = timelineSvg(r, s, today);
      var first = s[0].t, last = s[s.length - 1].t;
      var between = office ? Math.max(0, s.length - 2) : 0;
      var lastLabel = office ? (today ? "Last swipe (so far)" : "Check-out") : "Sign-out";
      var lastVal = office ? (s.length > 1 ? hm(last) : "—") : (r.rec.wo || (today ? "Not yet" : "—"));
      var lastNote = office
        ? (s.length === 1 ? (today ? "Only one swipe so far." : "Only one swipe, so no check-out was recorded.")
          : (today ? "The day isn’t over, so this is not a check-out." : "The last swipe of the day."))
        : (r.rec.wo ? "They signed out in GreytHR." : (today ? "Still signed in." : "No sign-out was recorded."));
      var endForHours = office ? last : (r.rec.wo ? toMin(r.rec.wo) : null);
      var hours = tl.running ? dur(tl.now - first) + " so far" : (endForHours != null && endForHours > first ? dur(endForHours - first) : "—");
      var steps = [
        ["Swipes found", String(s.length), office
          ? "Biometric swipes" + (r.rec.door ? " at " + esc(r.rec.door) : "") + (between ? ", " + between + " in between (breaks or moving between doors)" : "") + "."
          : (r.rec.mob ? "Mobile" : "Web") + " sign-in" + (tl.hasOut ? " and sign-out" : "") + ". " + esc(rowLocation(r)) + "."],
        [office ? "Check-in" : "Signed in", hm(first), "The first swipe of the day."],
        [lastLabel, lastVal, lastNote],
        ["Hours", hours, tl.running ? "Counted up to now while the day is running." : (office ? "Last swipe minus first swipe." : "Sign-out minus sign-in.")]
      ];
      body = '<div class="wl-tl-wrap">' + tl.svg + "</div>" +
        '<div class="wl-steps">' + steps.map(function (st) {
          return '<div class="wl-step"><h4>' + st[0] + "</h4><b>" + st[1] + "</b><p>" + st[2] + "</p></div>";
        }).join("") + "</div>";
    }
    return '<div class="wl-detail' + (big ? " wl-detail-big" : "") + '">' + head + body + "</div>";
  }

  // ---------- search at the top ----------
  // Everyone on the chosen day, or null while the month is still loading.
  function dayRows() {
    var cur = months[state.day.slice(0, 7)];
    var payload = cur && cur.payload;
    return payload && payload.days ? rowsFor(payload, state.day) : null;
  }

  function matches(r, q) {
    return normKey(r.name).indexOf(q) >= 0 || normKey(r.no).indexOf(q) >= 0 || normKey(r.team).indexOf(q) >= 0;
  }

  function suggestions() {
    var q = normKey(state.query), rows = dayRows();
    if (!q || !rows || isWeekend(state.day)) return [];
    return rows.filter(function (r) { return matches(r, q); })
      .sort(function (a, b) { return a.name.localeCompare(b.name); }).slice(0, 8);
  }

  function dropHtml() {
    if (!state.dropOpen || !normKey(state.query) || state.focus) return "";
    if (!dayRows()) return '<div class="wl-drop" id="wlDrop"><p class="wl-sres-empty">Loading employees…</p></div>';
    var list = suggestions();
    return '<div class="wl-drop" id="wlDrop" role="listbox">' + (list.length ? list.map(function (r, k) {
      return '<button type="button" class="wl-sres' + (k === state.active ? " wl-on" : "") + '" data-wl-pick="' + esc(r.id) + '" role="option">' +
        "<span><b>" + esc(r.name) + "</b><small>" + esc(r.no) + (r.team ? " · " + esc(r.team) : "") + "</small></span>" +
        '<span class="wl-chip wl-' + r.cat + '">' + catLabel(r.cat) + "</span></button>";
    }).join("") : '<p class="wl-sres-empty">No one matches “' + esc(state.query) + "”.</p>") + "</div>";
  }

  function findHtml() {
    return '<div class="wl-find">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/></svg>' +
      '<input id="wlFind" type="search" autocomplete="off" placeholder="Search employee, number or team…" aria-label="Search employee" value="' + esc(state.query) + '">' +
      dropHtml() + "</div>";
  }

  // Redraw just the dropdown, so opening it never re-renders (and re-focuses) the whole card.
  function refreshDrop() {
    var el = root(), box = el && el.querySelector(".wl-find");
    if (!box) return;
    var old = box.querySelector("#wlDrop");
    if (old) old.remove();
    box.insertAdjacentHTML("beforeend", dropHtml());
  }

  function choose(id) {
    var rows = dayRows() || [], r = null;
    rows.forEach(function (x) { if (x.id === id) r = x; });
    state.focus = id; state.query = r ? r.name : state.query;
    state.dropOpen = false; state.active = -1; state.person = null; state.filter = null;
    var input = root() && root().querySelector("#wlFind");
    if (input) input.blur();
    safeRender();
  }

  function backToEveryone() {
    state.focus = null; state.query = ""; state.dropOpen = false; state.active = -1;
    safeRender();
  }

  // ---------- render ----------
  function headHtml() {
    var yday = add(TODAY, -1);
    return '<div class="wl-head"><div>' +
        '<p class="eyebrow">Attendance intelligence</p>' +
        "<h2>Work location</h2>" +
        '<p class="wl-sub">Office locations come from GreytHR door swipes. Work from home uses the WFH status in GreytHR.</p>' +
      "</div>" +
      '<div class="wl-days">' +
        '<div class="wl-seg" role="group" aria-label="Quick day">' +
          '<button type="button" data-wl-day="' + TODAY + '" aria-pressed="' + (state.day === TODAY) + '">Today</button>' +
          '<button type="button" data-wl-day="' + yday + '" aria-pressed="' + (state.day === yday) + '">Yesterday</button>' +
        "</div>" +
        '<div class="wl-nav">' +
          '<button type="button" data-wl-step="-1" aria-label="Previous day"' + (state.day <= MIN ? " disabled" : "") + ">‹</button>" +
          '<span class="wl-period">' + esc(fmt(state.day)) + "</span>" +
          '<button type="button" data-wl-step="1" aria-label="Next day"' + (state.day >= TODAY ? " disabled" : "") + ">›</button>" +
        "</div>" +
        '<input class="wl-date" id="wlPick" type="date" aria-label="Pick a date" min="' + MIN + '" max="' + TODAY + '" value="' + state.day + '">' +
      "</div></div>";
  }

  function statusHtml(text, retry) {
    return '<p class="wl-status">' + esc(text) + (retry ? ' <button type="button" data-wl-retry="1">Retry</button>' : "") + "</p>";
  }

  function catLabel(key) {
    var c = CAT_BY[key];
    if (!c) return key === "off" ? "Holiday / week off" : key;
    return state.day === TODAY && c.todayLabel ? c.todayLabel : c.label;
  }

  function bodyHtml() {
    if (isWeekend(state.day)) return statusHtml(fmt(state.day) + " is a weekend. Pick a working day.");
    var m = state.day.slice(0, 7), cur = months[m];
    if (cur && cur.status === "loading" && cur.prev) cur = cur.prev; // keep showing progress while re-checking
    if (!cur || (cur.status === "loading" && !cur.payload)) return statusHtml("Loading work location…");
    if (cur.status === "building") {
      var progress = cur.total ? " Fetched " + cur.done + " of " + cur.total + " employees." : "";
      return statusHtml("Fetching swipes from GreytHR for this month. GreytHR is slow, so this takes about a minute the first time; the card updates by itself." + progress);
    }
    if (cur.status === "error") return statusHtml(cur.message, true);

    var payload = cur.payload;
    var rows = rowsFor(payload, state.day);

    if (pendingFocus) {
      var wanted = pendingFocus;
      var found = rows.filter(function (r) {
        return wanted.keys.indexOf(String(r.no || "")) >= 0 || wanted.keys.indexOf(String(r.id || "")) >= 0 || normKey(r.name) === wanted.name;
      })[0];
      if (found) { state.focus = found.id; state.query = found.name; pendingFocus = null; }
    }

    // One employee picked from the search: show only them.
    if (state.focus) {
      var picked = null;
      rows.forEach(function (x) { if (x.id === state.focus) picked = x; });
      if (picked) {
        return '<div class="wl-focus-bar"><span>Showing 1 employee</span>' +
          '<button type="button" class="wl-back" data-wl-back="1">← Back to everyone</button></div>' + detailHtml(picked, true);
      }
      state.focus = null; // not on this month's list; fall back to everyone
    }

    var counted = rows.filter(function (r) { return r.cat !== "off"; });
    var offCount = rows.length - counted.length;
    var hasAny = counted.some(function (r) { return r.rec.bi || r.rec.wi || r.rec.s; });
    if (!hasAny) {
      return statusHtml(state.day === TODAY
        ? "No one has swiped or signed in yet today."
        : "GreytHR has no attendance for " + fmt(state.day) + ". It may be a holiday.");
    }

    var isToday = state.day === TODAY;
    var n = {};
    CATS.forEach(function (c) { n[c.key] = counted.filter(function (r) { return r.cat === c.key; }).length; });
    var total = counted.length || 1;
    var asOf = "";
    if (isToday && payload.fetchedAt) {
      var f = new Date(payload.fetchedAt);
      if (!isNaN(f)) asOf = " · as of " + pad(f.getHours()) + ":" + pad(f.getMinutes());
    }

    var tiles = '<div class="wl-tiles">' + CATS.map(function (c) {
      return '<button type="button" class="wl-tile wl-' + c.key + '" data-wl-cat="' + c.key + '" aria-pressed="' + (state.filter === c.key) + '">' +
        "<strong>" + n[c.key] + "</strong><span>" + catLabel(c.key) + "</span><small>" + Math.round(n[c.key] / total * 100) + "% of " + counted.length + (c.key !== "leave" ? asOf : "") + "</small></button>";
    }).join("") + "</div>";
    var bar = '<div class="wl-bar" aria-hidden="true">' + CATS.map(function (c) {
      return n[c.key] ? '<i class="wl-' + c.key + '" style="width:' + (n[c.key] / total * 100) + '%"></i>' : "";
    }).join("") + "</div>";

    var noteText = [
      offCount ? people(offCount) + " on a holiday or weekly off " + (offCount === 1 ? "is" : "are") + " not counted." : "",
      payload.refreshing ? "Updating from GreytHR…" : "",
      (payload.missing || []).length ? "Swipes could not be loaded for " + people(payload.missing.length) + "." : ""
    ].filter(Boolean).join(" ");
    var notes = noteText ? '<div class="wl-note"><span aria-hidden="true">ⓘ</span><span>' + noteText + "</span></div>" : "";

    var q = normKey(state.query);
    var shown = counted.filter(function (r) { return (!state.filter || r.cat === state.filter) && (!q || matches(r, q)); });
    var order = { office: 0, wfh: 1, unknown: 2, absent: 3, leave: 4 };
    shown.sort(function (a, b) { return order[a.cat] - order[b.cat] || a.name.localeCompare(b.name); });
    var visible = state.showAll ? shown : shown.slice(0, PAGE);
    // The person whose detail is open always stays in the list, even if a filter would hide them.
    if (state.person && !visible.some(function (r) { return r.id === state.person; })) {
      counted.forEach(function (r) { if (r.id === state.person) visible = [r].concat(visible); });
    }

    var title = (state.filter ? catLabel(state.filter) : "Everyone") + " · " + shown.length;
    var table = '<div class="wl-scroll"><table class="wl-table"><thead><tr>' +
      "<th>Employee</th><th>Team</th><th>How they signed in</th><th>Check-in</th><th>" + (isToday ? "Last swipe" : "Check-out") + "</th><th>Work location</th>" +
      "</tr></thead><tbody>" + visible.map(function (r) {
        var open = r.id === state.person;
        return '<tr data-wl-person="' + esc(r.id) + '" class="wl-row' + (open ? " wl-sel" : "") + '" aria-expanded="' + open + '">' +
          '<td class="wl-nm"><span class="wl-caret" aria-hidden="true">›</span>' + nameCell(r) + "<small>" + esc(r.no) + "</small></td>" +
          "<td>" + (r.team ? esc(r.team) : '<span class="wl-dim">—</span>') + "</td>" +
          "<td>" + howCell(r) + "</td>" +
          "<td>" + inCell(r) + "</td>" +
          "<td>" + outCell(r) + "</td>" +
          '<td><span class="wl-chip wl-' + r.cat + '">' + esc(rowLocation(r)) + "</span></td></tr>" +
          (open ? '<tr class="wl-detail-row"><td colspan="6">' + detailHtml(r, false) + "</td></tr>" : "");
      }).join("") + "</tbody></table></div>" +
      (shown.length ? "" : '<p class="wl-status">No one in this group on this day.</p>') +
      (shown.length > visible.length ? '<button type="button" class="wl-more" data-wl-more="1">Show all ' + shown.length + "</button>" : "");

    return tiles + bar + notes +
      '<div class="wl-tools"><h3>' + esc(title) + "</h3>" +
      (state.filter ? '<button type="button" class="wl-clear" data-wl-cat="' + state.filter + '">Show everyone</button>' : "") + "</div>" +
      '<div id="wlList">' + table + "</div>" +
      '<p class="wl-hint">Click a row to see that person’s day, or search a name above.</p>';
  }

  function render() {
    var el = root();
    if (!el || !isVisible()) return;
    if (!isWeekend(state.day)) loadMonth(state.day.slice(0, 7), false);
    var find = el.querySelector("#wlFind");
    var hadFocus = find && document.activeElement === find;
    el.className = "panel wl-card";
    el.innerHTML = headHtml() + findHtml() + bodyHtml();
    bind(el);
    if (hadFocus) { var s = el.querySelector("#wlFind"); if (s) { s.focus(); s.setSelectionRange(s.value.length, s.value.length); } }
  }

  function goTo(day) {
    if (!day || day > TODAY || day < MIN) return;
    state.day = day; state.showAll = false;
    safeRender();
  }

  function bind(el) {
    if (bound) return;
    bound = true; // el's children are replaced on every render, so delegate from the stable container
    el.addEventListener("click", function (ev) {
      var t = ev.target.closest("button");
      if (t && el.contains(t)) {
        if (t.dataset.wlProfile) { if (window.openEmployeeProfile) window.openEmployeeProfile(t.dataset.wlProfile); }
        else if (t.dataset.wlPick) choose(t.dataset.wlPick);
        else if (t.dataset.wlBack) backToEveryone();
        else if (t.dataset.wlClose) { state.person = null; safeRender(); }
        else if (t.dataset.wlDay) goTo(t.dataset.wlDay);
        else if (t.dataset.wlStep) goTo(add(state.day, +t.dataset.wlStep));
        else if (t.dataset.wlCat) { state.filter = state.filter === t.dataset.wlCat ? null : t.dataset.wlCat; state.showAll = false; safeRender(); }
        else if (t.dataset.wlMore) { state.showAll = true; safeRender(); }
        else if (t.dataset.wlRetry) { loadMonth(state.day.slice(0, 7), true); safeRender(); }
        return;
      }
      if (ev.target.closest(".wl-detail-row")) return; // clicks inside an open detail don't toggle it
      var row = ev.target.closest("tr[data-wl-person]");
      if (row && el.contains(row)) {
        state.person = state.person === row.dataset.wlPerson ? null : row.dataset.wlPerson;
        safeRender();
      }
    });
    el.addEventListener("input", function (ev) {
      if (ev.target.id !== "wlFind") return;
      state.query = ev.target.value; state.showAll = false; state.active = -1;
      state.dropOpen = true; state.focus = null; // typing again starts a new search
      safeRender();
    });
    el.addEventListener("focusin", function (ev) {
      if (ev.target.id !== "wlFind" || state.dropOpen || state.focus) return;
      state.dropOpen = true;
      refreshDrop();
    });
    el.addEventListener("keydown", function (ev) {
      if (ev.target.id !== "wlFind") return;
      var list = suggestions();
      if (ev.key === "ArrowDown" && list.length) { state.active = Math.min(list.length - 1, state.active + 1); refreshDrop(); ev.preventDefault(); }
      else if (ev.key === "ArrowUp" && list.length) { state.active = Math.max(0, state.active - 1); refreshDrop(); ev.preventDefault(); }
      else if (ev.key === "Enter" && list.length) { choose(list[Math.max(0, state.active)].id); ev.preventDefault(); }
      else if (ev.key === "Escape") { state.dropOpen = false; refreshDrop(); }
    });
    el.addEventListener("change", function (ev) {
      if (ev.target.id === "wlPick" && ev.target.value) goTo(ev.target.value);
    });
    document.addEventListener("click", function (ev) {
      if (state.dropOpen && !ev.target.closest(".wl-find")) { state.dropOpen = false; refreshDrop(); }
    });
  }

  function start() {
    var view = document.getElementById("attendance");
    if (!view || !root()) return;
    // Render whenever the Attendance page becomes the active one, however it was opened.
    new MutationObserver(function () { if (isVisible()) safeRender(); }).observe(view, { attributes: true, attributeFilter: ["class"] });
    safeRender();
  }

  // The card must never be able to break the rest of the dashboard, so errors stay in here.
  function safeRender() { try { render(); } catch (err) { if (window.console) console.warn("Work location card:", err); } }
  window.renderWorkLocationCard = safeRender;
  window.openWorkLocationDay = function (employee, day) {
    var keys = [employee && employee.id, employee && employee.sourceKeys && employee.sourceKeys.greythr, employee && employee.sourceKeys && employee.sourceKeys.biometric]
      .filter(Boolean).map(String);
    state.day = day; state.filter = null; state.query = employee && employee.name || ""; state.showAll = false;
    state.person = null; state.focus = null; state.dropOpen = false; state.active = -1;
    pendingFocus = { keys: keys, name: normKey(employee && employee.name) };
    loadMonth(day.slice(0, 7), false);
    safeRender();
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start); else start();
})();
