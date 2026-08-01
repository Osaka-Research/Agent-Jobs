// app.js — two-input search, compact list view, with progress feedback.

const $ = (sel) => document.querySelector(sel);

const form = $("#searchForm");
const status = $("#status");
const results = $("#results");
const healthInfo = $("#healthInfo");
const lockOverlay = $("#lockOverlay");

let progressTimer = null;
let spinnerTimer = null;

// module-level stash for the most recent gps fix, sent with each search.
// shape: {lat, lng, accuracy} or null when no gps was used.
let lastGeo = null;

// E.164 phone: + followed by 8-15 digits, first digit 1-9 (no leading zeros)
const E164_RE = /^\+[1-9]\d{7,14}$/;
function isValidPhone(raw) {
  return E164_RE.test(String(raw || "").trim());
}

// current phone value (set when user unlocks). used to send with searches
// and events after unlock.
let currentPhone = null;

// localStorage cache: { "{term}@{location}": { jobs: [...], ts: timestamp } }
// reused as a preview when the same role+location is searched again —
// user sees real jobs instantly (blurred), backend runs in parallel.
const CACHE_KEY = "agent-jobs:cache:v1";
function cacheKey(term, location) {
  return `${term}@${location || ""}`;
}
function readCache() {
  try { return JSON.parse(localStorage.getItem(CACHE_KEY) || "{}"); }
  catch { return {}; }
}
function writeCacheEntry(term, location, jobs) {
  try {
    const m = readCache();
    m[cacheKey(term, location)] = { jobs: jobs.slice(0, 20), ts: Date.now() };
    // cap to last 50 entries to avoid unbounded growth
    const keys = Object.keys(m);
    if (keys.length > 50) {
      keys.sort((a, b) => m[a].ts - m[b].ts);
      while (keys.length > 50) delete m[keys.shift()];
    }
    localStorage.setItem(CACHE_KEY, JSON.stringify(m));
  } catch {}
}
function getCachedJobs(term, location) {
  const m = readCache();
  return m[cacheKey(term, location)]?.jobs || null;
}

// module-level stash for the most recent gps fix, sent with each search.
// shape: {lat, lng, accuracy} or null when no gps was used.

// module-level stash for the most recent search_id, used to POST events
// back to /api/admin/event when the user clicks cards.
let currentSearchId = null;

// ===== source-site picker =====
//
// the user can pick which job boards to scrape. the backend already accepts
// `sites: list[str]` in ScrapeRequest and filters unknown values; we just
// need to read the checkboxes and ship them on the next search.
//
// supported sites + the server's default set come from /api/health, so the
// UI is never out of sync with the backend. the static fallback list in
// index.html is what's rendered until /api/health returns (or if it fails).

const sitesRow = document.getElementById("sitesRow");
const sitesSummary = document.getElementById("sitesSummary");
let defaultSites = ["linkedin", "indeed", "glassdoor"];  // matches scraper.DEFAULT_SITES
let supportedSites = ["linkedin", "indeed", "glassdoor", "zip_recruiter", "google"];

function getSelectedSites() {
  if (!sitesRow) return null;
  const boxes = sitesRow.querySelectorAll('input[type="checkbox"][name="site"]');
  const checked = [];
  for (const b of boxes) {
    if (b.checked) checked.push(b.value);
  }
  // if user has checked nothing OR everything, let the server pick its
  // default. keeps the request shape identical to the pre-picker world.
  if (checked.length === 0 || checked.length === boxes.length) return null;
  return checked;
}

function setSelectedSites(values) {
  if (!sitesRow) return;
  const want = new Set(values || []);
  for (const b of sitesRow.querySelectorAll('input[type="checkbox"][name="site"]')) {
    b.checked = want.has(b.value);
  }
  updateSitesSummary();
}

function updateSitesSummary() {
  if (!sitesRow || !sitesSummary) return;
  const boxes = sitesRow.querySelectorAll('input[type="checkbox"][name="site"]');
  const checked = [];
  for (const b of boxes) if (b.checked) checked.push(b.value);
  if (checked.length === 0) {
    sitesSummary.textContent = "→ using server default";
  } else if (checked.length === boxes.length) {
    sitesSummary.textContent = "→ all sites";
  } else {
    sitesSummary.textContent = `→ ${checked.join(", ")}`;
  }
}

// rebuild the chip row from the server's actual supported list, so the UI
// tracks the backend's ALLOWED_SITES even if it changes later. preserves the
// previous checked state where site names overlap.
function renderSitesFromHealth(sitesSupported, sitesDefault) {
  if (!sitesRow) return;
  const prev = getSelectedSites();
  // if user hasn't explicitly toggled, prev is null. when re-rendering we
  // want the default sites pre-checked on first load, so handle that here.
  sitesRow.innerHTML = "";
  for (const s of sitesSupported) {
    const lab = document.createElement("label");
    lab.className = "site-chip";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.name = "site";
    cb.value = s;
    cb.dataset.site = s;
    lab.appendChild(cb);
    lab.appendChild(document.createTextNode(" " + s));
    sitesRow.appendChild(lab);
  }
  if (prev !== null) {
    setSelectedSites(prev);
  } else {
    setSelectedSites(sitesDefault);
  }
  supportedSites = sitesSupported;
  defaultSites = sitesDefault;
  updateSitesSummary();
}

document.getElementById("sitesAll")?.addEventListener("click", () => {
  if (!sitesRow) return;
  for (const b of sitesRow.querySelectorAll('input[type="checkbox"][name="site"]')) b.checked = true;
  updateSitesSummary();
});
document.getElementById("sitesNone")?.addEventListener("click", () => {
  if (!sitesRow) return;
  for (const b of sitesRow.querySelectorAll('input[type="checkbox"][name="site"]')) b.checked = false;
  updateSitesSummary();
});
document.getElementById("sitesDefault")?.addEventListener("click", () => {
  setSelectedSites(defaultSites);
});
// any click on a checkbox itself should refresh the summary
sitesRow?.addEventListener("change", updateSitesSummary);
updateSitesSummary();

// fetch /api/health to (a) populate the site chips from the server and
// (b) cache default sites for the "default" button. independent of the
// version-display fetch below so the two can't interfere.
(async () => {
  try {
    const r = await fetch("/api/health");
    if (!r.ok) return;
    const h = await r.json();
    if (Array.isArray(h.sites_supported) && Array.isArray(h.sites_default)) {
      renderSitesFromHealth(h.sites_supported, h.sites_default);
    }
  } catch {}
})();

function setStatus(text, level = "") {
  status.textContent = text;
  status.className = level;
}

// spinner: cycles through "⠋ ⠙ ⠹ ⠸ ⠼ ⠴ ⠦ ⠧ ⠇ ⠏" so something is always moving
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
let spinIdx = 0;
function startSpinner(baseText) {
  stopSpinner();
  spinIdx = 0;
  spinnerTimer = setInterval(() => {
    status.textContent = `${SPINNER[spinIdx % SPINNER.length]} ${baseText}`;
    spinIdx++;
  }, 80);
}
function stopSpinner() {
  if (spinnerTimer) {
    clearInterval(spinnerTimer);
    spinnerTimer = null;
  }
}

// rotating progress messages — timed pseudo-stages so the status line
// keeps changing even while the backend is mid-scrape. timing is empirical:
// jobspy with 3 sites typically finishes 30-60s, but can hit 90s timeout.
function startProgress(term) {
  stopProgress();
  const stages = [
    { ms: 0,    text: `connecting to job boards for "${term}"` },
    { ms: 3000, text: "scanning linkedin…" },
    { ms: 12000, text: "scanning indeed…" },
    { ms: 25000, text: "scanning glassdoor…" },
    { ms: 45000, text: "almost there, deduping results…" },
    { ms: 70000, text: "taking longer than usual — backend timeout is 90s" },
  ];
  let i = 0;
  startSpinner(stages[0].text);
  progressTimer = setInterval(() => {
    i++;
    if (i < stages.length) {
      stopSpinner();
      startSpinner(stages[i].text);
    }
  }, stages[Math.min(i + 1, stages.length - 1)].ms - stages[i].ms);
}
function stopProgress() {
  if (progressTimer) {
    clearInterval(progressTimer);
    progressTimer = null;
  }
  stopSpinner();
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function formatSalary(j) {
  const fmt = (n) => {
    if (n == null) return "";
    if (n >= 1000) return `${Math.round(n / 1000)}k`;
    return String(n);
  };
  const cur = j.salary_currency || "";
  const iv = j.interval ? `/${j.interval}` : "";
  if (j.salary_min && j.salary_max) {
    return `${cur} ${fmt(j.salary_min)}-${fmt(j.salary_max)}${iv}`;
  }
  return `${cur} ${fmt(j.salary_min || j.salary_max)}${iv}`;
}

function renderJobs(jobs) {
  results.innerHTML = "";
  if (!jobs.length) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = "no jobs matched.";
    results.appendChild(empty);
    return;
  }
  for (const j of jobs) {
    const card = document.createElement("article");
    card.className = "job";
    card.tabIndex = 0;
    card.setAttribute("role", "button");
    card.setAttribute("aria-expanded", "false");

    // header row: title (left) + caret + salary (right)
    const header = document.createElement("div");
    header.className = "header";

    const titleWrap = document.createElement("div");
    titleWrap.className = "title-wrap";

    const title = document.createElement("span");
    title.className = "title";
    title.textContent = j.title || "(untitled)";
    titleWrap.appendChild(title);

    const caret = document.createElement("span");
    caret.className = "caret";
    caret.textContent = "▸";
    titleWrap.appendChild(caret);

    header.appendChild(titleWrap);

    if (j.salary_min || j.salary_max) {
      const sal = document.createElement("span");
      sal.className = "salary";
      sal.textContent = formatSalary(j);
      header.appendChild(sal);
    }

    card.appendChild(header);

    // collapsed-view meta (company · location · date)
    const meta = document.createElement("div");
    meta.className = "meta";
    const metaParts = [];
    if (j.company) metaParts.push(escapeHtml(j.company));
    if (j.location) metaParts.push(escapeHtml(j.location));
    if (j.date_posted) metaParts.push(escapeHtml(j.date_posted));
    meta.innerHTML = metaParts.join('<span class="sep">·</span>');
    card.appendChild(meta);

    // expanded panel (hidden until click)
    const expanded = document.createElement("div");
    expanded.className = "expanded";

    if (j.description) {
      const desc = document.createElement("div");
      desc.className = "desc";
      desc.textContent = j.description;
      expanded.appendChild(desc);
    } else {
      const nodata = document.createElement("div");
      nodata.className = "desc nodata";
      nodata.textContent = "(no description provided by the source)";
      expanded.appendChild(nodata);
    }

    // expanded meta detail (site, job type, remote, interval)
    const detailRows = [];
    if (j.site) detailRows.push(["source", j.site]);
    if (j.job_type) detailRows.push(["type", j.job_type]);
    if (j.is_remote) detailRows.push(["remote", "yes"]);
    if (j.salary_min || j.salary_max) detailRows.push(["salary", formatSalary(j)]);
    if (detailRows.length) {
      const dl = document.createElement("dl");
      dl.className = "detail";
      for (const [k, v] of detailRows) {
        const dt = document.createElement("dt");
        dt.textContent = k;
        const dd = document.createElement("dd");
        dd.textContent = v;
        dl.appendChild(dt);
        dl.appendChild(dd);
      }
      expanded.appendChild(dl);
    }

    if (j.url) {
      const apply = document.createElement("a");
      apply.className = "apply";
      apply.href = j.url;
      apply.target = "_blank";
      apply.rel = "noopener noreferrer";
      apply.textContent = "apply on " + (j.site || "source") + " →";
      // stop card-toggle when clicking the apply button
      apply.addEventListener("click", (ev) => {
        ev.stopPropagation();
        reportEvent("apply", j);
      });
      expanded.appendChild(apply);
    }

    // download-resume button — generates a .docx with the job info
    // stub for now: title + company + location + description
    const dl = document.createElement("button");
    dl.type = "button";
    dl.className = "download";
    dl.textContent = "Download Resume";
    dl.addEventListener("click", (ev) => {
      ev.stopPropagation();
      reportEvent("resume", j);
      downloadJobDocx(j);
    });
    expanded.appendChild(dl);

    card.appendChild(expanded);

    // toggle handler — entire card is the click target except the apply button
    const toggle = () => {
      const open = card.classList.toggle("open");
      card.setAttribute("aria-expanded", open ? "true" : "false");
      if (open) reportEvent("open", j);
    };
    card.addEventListener("click", toggle);
    card.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault();
        toggle();
      }
    });

    results.appendChild(card);
  }
}

// ============================================================================
// search flow: form submit → preview (cached or empty) → unlock → real results
// ============================================================================

function renderLockedPlaceholder(count) {
  // show N grey skeleton cards so the user sees "something is here" before
  // unlocking. count defaults to the cached preview length or 6.
  const n = count || 6;
  results.innerHTML = "";
  for (let i = 0; i < n; i++) {
    const skel = document.createElement("article");
    skel.className = "job";
    skel.style.opacity = "0.5";
    skel.innerHTML = `
      <div class="header">
        <div class="title-wrap">
          <span class="title">▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓</span>
          <span class="caret">▸</span>
        </div>
      </div>
      <div class="meta">
        <span>▓▓▓▓▓▓▓▓▓▓</span>
      </div>
    `;
    results.appendChild(skel);
  }
  results.classList.add("locked");
}

function lockResults() {
  results.classList.add("locked");
  lockOverlay.classList.remove("hidden");
}

function unlockResults() {
  results.classList.remove("locked");
  lockOverlay.classList.add("hidden");
  // refocus search so user can keep iterating
  $("#searchTerm").focus();
}

function showLockError(msg) {
  const e = $("#lockError");
  if (e) e.textContent = msg || "";
}

function tryUnlock(phone) {
  if (!isValidPhone(phone)) {
    showLockError("phone must be E.164 format (e.g. +919876543210)");
    return false;
  }
  currentPhone = phone.trim();
  showLockError("");
  unlockResults();
  return true;
}

// unlock button + enter key on phone input
$("#unlockBtn")?.addEventListener("click", () => {
  tryUnlock($("#phoneUnlock")?.value || "");
});
$("#phoneUnlock")?.addEventListener("keydown", (ev) => {
  if (ev.key === "Enter") {
    ev.preventDefault();
    tryUnlock($("#phoneUnlock")?.value || "");
  }
});
// live-validate on input: clear error when user starts editing again
$("#phoneUnlock")?.addEventListener("input", () => showLockError(""));

form.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const term = $("#searchTerm").value.trim();
  const location = $("#location").value.trim();
  if (!term) {
    setStatus("role is required", "error");
    return;
  }

  // capture this search as the latest
  const btn = form.querySelector("button");
  btn.disabled = true;

  // 1. check cache → render preview (blurred) instantly if found
  const cached = getCachedJobs(term, location);
  let previewCount = 0;
  if (cached && cached.length) {
    renderJobs(cached);
    previewCount = cached.length;
  } else {
    renderLockedPlaceholder(6);
  }
  // always lock — user must enter phone to see anything
  lockResults();

  // 2. in parallel: fire real backend scrape
  startProgress(term);

  // collect the source-site selection (null = let server pick its default)
  const sites = getSelectedSites();

  let realJobs = null;
  let realSearchId = null;
  let realError = null;
  try {
    const resp = await fetch("/api/scrape", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        search_term: term,
        location: location,
        phone: currentPhone,  // may be null until user unlocks — backend accepts null
        ...(sites ? { sites } : {}),
        ...(lastGeo ? { geo: lastGeo } : {}),
      }),
    });
    if (!resp.ok) {
      realError = `error ${resp.status}`;
    } else {
      const data = await resp.json();
      if (!data.ok) {
        realError = data.message || data.error || "unknown";
      } else {
        realJobs = data.jobs || [];
        realSearchId = data.search_id || null;
        // cache for next time
        if (realJobs.length) writeCacheEntry(term, location, realJobs);
      }
    }
  } catch (e) {
    realError = e.message;
  } finally {
    stopProgress();
    btn.disabled = false;
  }

  currentSearchId = realSearchId;

  // 3. only show real results if the user has unlocked. otherwise show
  // status line and let them unlock to see the cache+real overlay.
  if (currentPhone) {
    // user already unlocked — auto-replace preview with real
    if (realJobs !== null) {
      renderJobs(realJobs);
      results.classList.remove("locked");
      setStatus(`✓ ${realJobs.length} jobs`, "");
    } else if (realError) {
      setStatus(realError, "error");
    } else if (cached) {
      setStatus(`✓ showing cached ${cached.length} jobs (real search failed)`, "warn");
    }
  } else {
    // still locked — just update status line with progress
    if (realJobs !== null) {
      setStatus(`✓ ${realJobs.length} real jobs ready — unlock to view`, "");
    } else if (realError) {
      setStatus(realError, "warn");
    }
  }
});

// fetch health on load for footer info
(async () => {
  try {
    const r = await fetch("/api/health");
    if (r.ok) {
      const h = await r.json();
      healthInfo.textContent = `v${h.version}`;
    }
  } catch {}
})();

// ===== event reporting =====
//
// POST to /api/admin/event when the user takes a meaningful action on a card
// (open / resume / apply). backend increments counters in telegram_sessions
// and edits the persistent session message in place.
// best-effort fire-and-forget — failures are silent (we don't want a 500
// on the event endpoint to break the user's click experience).

function reportEvent(event, job) {
  if (!currentSearchId || !job) return;
  // use the phone value from the unlock input (or currentPhone if already set)
  const phoneRaw = ($("#phoneUnlock")?.value || currentPhone || "").trim();
  const phone = isValidPhone(phoneRaw) ? phoneRaw : null;
  const body = JSON.stringify({
    search_id: currentSearchId,
    event: event,
    job_id: job.id || null,
    job_title: job.title || null,
    job_company: job.company || null,
    job_url: job.url || null,
    phone: phone,
  });
  fetch("/api/admin/event", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: body,
    keepalive: true,
  }).catch(() => {});
}

// populate the location datalist with the curated ~320-entry world list.
// loaded once on page load, cached by the browser thereafter.
(async () => {
  try {
    const r = await fetch("/static/locations.json");
    if (!r.ok) return;
    const list = await r.json();
    const dl = document.getElementById("locations");
    if (!dl) return;
    const frag = document.createDocumentFragment();
    for (const loc of list) {
      const opt = document.createElement("option");
      opt.value = loc;
      frag.appendChild(opt);
    }
    dl.appendChild(frag);
  } catch {}
})();

// ===== geolocation: "📍 locate me" button =====
//
// click → navigator.geolocation.getCurrentPosition → reverse-geocode
// lat/lng to a "City, Country" string via bigdatacloud's free client API.
// fills the #location input. no api key needed, 10k/day free tier.

const locateBtn = document.getElementById("locateBtn");
if (locateBtn) {
  locateBtn.addEventListener("click", () => {
    if (!navigator.geolocation) {
      setStatus("geolocation not supported on this browser", "error");
      return;
    }
    locateBtn.disabled = true;
    const originalText = locateBtn.textContent;
    locateBtn.textContent = "📍 locating…";
    setStatus("requesting your location…", "loading");

    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        const lat = pos.coords.latitude;
        const lng = pos.coords.longitude;
        const accuracy = Math.round(pos.coords.accuracy);
        lastGeo = { lat, lng, accuracy };
        try {
          const city = await reverseGeocode(lat, lng);
          if (city) {
            $("#location").value = city;
            setStatus(`📍 ${city} · ${lat.toFixed(4)},${lng.toFixed(4)} (±${accuracy}m)`, "");
          } else {
            setStatus(`📍 ${lat.toFixed(4)},${lng.toFixed(4)} (±${accuracy}m)`, "");
          }
        } catch (e) {
          setStatus(`📍 ${lat.toFixed(4)},${lng.toFixed(4)} (±${accuracy}m) · geocode failed`, "warn");
        } finally {
          locateBtn.disabled = false;
          locateBtn.textContent = originalText;
        }
      },
      (err) => {
        locateBtn.disabled = false;
        locateBtn.textContent = originalText;
        const msg = err.code === err.PERMISSION_DENIED
          ? "location permission denied"
          : `geolocation error: ${err.message}`;
        setStatus(msg, "error");
      },
      { enableHighAccuracy: false, timeout: 10000, maximumAge: 300000 }
    );
  });
}

async function reverseGeocode(lat, lng) {
  // bigdatacloud free reverse-geocode-client — no api key required.
  // returns locality + countryName in a single object.
  const url = `https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${lat}&longitude=${lng}&localityLanguage=en`;
  const r = await fetch(url);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const data = await r.json();
  // prefer city-level locality; fall back to principalSubdivision
  const city = data.city || data.locality || data.localityInfo?.administrative?.[0]?.name || data.principalSubdivision;
  const country = data.countryName || "";
  if (city && country) return `${city}, ${country}`;
  if (city) return city;
  return null;
}

// ===== .docx download =====
//
// Builds a minimal valid .docx (Office Open XML) entirely in the browser.
// a .docx is a zip with [Content_Types].xml, _rels/.rels, and word/document.xml.
// we use a tiny zip-builder (deflate + crc32) — no dependencies.
//
// stub for now: just title + company + location + description.
// later this can be replaced with a real resume generator that pulls
// profile data and tailors content to the job.

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

// minimal store-only zip writer. no compression — every file stored as-is.
// good enough for small docx files (< 100KB) where compression savings are negligible.
function buildZip(files) {
  // files: [{ name: string, data: Uint8Array }]
  const enc = new TextEncoder();
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const f of files) {
    const nameBytes = enc.encode(f.name);
    const crc = crc32(f.data);
    const size = f.data.length;

    // local file header (30 bytes + name)
    const local = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);  // local file header signature
    lv.setUint16(4, 20, true);          // version needed
    lv.setUint16(6, 0, true);           // flags
    lv.setUint16(8, 0, true);           // method = stored
    lv.setUint16(10, 0, true);          // mod time
    lv.setUint16(12, 0, true);          // mod date
    lv.setUint32(14, crc, true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    local.set(nameBytes, 30);
    localParts.push(local, f.data);

    // central directory header (46 bytes + name)
    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centralParts.push(central);

    offset += local.length + f.data.length;
  }

  const localBlobSize = localParts.reduce((s, p) => s + p.length, 0);
  const centralBlobSize = centralParts.reduce((s, p) => s + p.length, 0);
  const centralOffset = localBlobSize;

  // end of central directory record
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, centralBlobSize, true);
  ev.setUint32(16, centralOffset, true);
  ev.setUint16(20, 0, true);

  // concatenate everything
  const total = localBlobSize + centralBlobSize + 22;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of localParts) { out.set(p, pos); pos += p.length; }
  for (const p of centralParts) { out.set(p, pos); pos += p.length; }
  out.set(eocd, pos);
  return out;
}

function xmlEscape(s) {
  return String(s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function sanitizeFilename(s) {
  return String(s || "job")
    .replace(/[^a-zA-Z0-9-_ ]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 80) || "job";
}

function downloadJobDocx(job) {
  const title = job.title || "(untitled)";
  const company = job.company || "(unknown company)";
  const location = job.location || "";
  const site = job.site || "";
  const description = job.description || "";
  const salary = (job.salary_min || job.salary_max) ? formatSalary(job) : "";
  const url = job.url || "";
  const datePosted = job.date_posted || "";

  const meta = [
    `Company: ${company}`,
    location ? `Location: ${location}` : "",
    site ? `Source: ${site}` : "",
    datePosted ? `Posted: ${datePosted}` : "",
    salary ? `Salary: ${salary}` : "",
    job.is_remote ? "Remote: yes" : "",
    job.job_type ? `Type: ${job.job_type}` : "",
  ].filter(Boolean);

  const enc = new TextEncoder();
  const para = (text, opts = {}) => {
    const style = opts.bold ? `<w:b/><w:bCs/>` : "";
    const size = opts.size ? `<w:sz w:val="${opts.size}"/><w:szCs w:val="${opts.size}"/>` : "";
    const rPr = (style || size) ? `<w:rPr>${style}${size}</w:rPr>` : "";
    const txt = text.split("\n").map((line, i, arr) => {
      const br = i < arr.length - 1 ? `<w:br/>` : "";
      return `<w:t xml:space="preserve">${xmlEscape(line)}${br ? "" : ""}</w:t>${br}`;
    }).join("");
    return `<w:p><w:r>${rPr}${txt}</w:r></w:p>`;
  };

  const metaParas = meta.map((m) => para(m)).join("");

  const documentXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
      `<w:body>` +
        para(title, { bold: true, size: "32" }) +
        para(company, { bold: true, size: "24" }) +
        (location ? para(location) : "") +
        metaParas +
        (url ? para(`Source: ${url}`) : "") +
        para("") +
        para("Job Description", { bold: true, size: "24" }) +
        (description ? para(description) : para("(no description provided)")) +
        para("") +
        para("— Generated by Agent Jobs —", { size: "18" }) +
        `<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr>` +
      `</w:body>` +
    `</w:document>`;

  const contentTypes =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
      `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
      `<Default Extension="xml" ContentType="application/xml"/>` +
      `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
    `</Types>`;

  const rels =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>` +
    `</Relationships>`;

  const files = [
    { name: "[Content_Types].xml",   data: enc.encode(contentTypes) },
    { name: "_rels/.rels",            data: enc.encode(rels) },
    { name: "word/document.xml",      data: enc.encode(documentXml) },
  ];
  const zipBytes = buildZip(files);

  const filename = `${sanitizeFilename(title)}-${sanitizeFilename(company)}.docx`;
  const blob = new Blob([zipBytes], { type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" });
  const url2 = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url2;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url2), 1000);
}
