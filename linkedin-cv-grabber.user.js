// ==UserScript==
// @name         LinkedIn CV Grabber (2CanTalks)
// @namespace    https://2cantalks.com/
// @version      1.0.2
// @description  One-click bulk download of every applicant's CV on a LinkedIn job posting, packaged as a single ZIP with applicants.csv.
// @author       2CanTalks
// @match        https://www.linkedin.com/hiring/*
// @require      https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js
// @grant        unsafeWindow
// @grant        GM_setValue
// @grant        GM_getValue
// @run-at       document-idle
// @updateURL    https://github.com/justinppower/linkedin-cv-grabber/raw/main/linkedin-cv-grabber.user.js
// @downloadURL  https://github.com/justinppower/linkedin-cv-grabber/raw/main/linkedin-cv-grabber.user.js
// ==/UserScript==

(function() {
  'use strict';

  // Source for the LinkedIn CV Grabber userscript.
  // build.mjs wraps this in an IIFE + Tampermonkey header to produce
  // linkedin-cv-grabber.user.js. Tests in test/ import the pure helpers
  // directly via `export`, so any selector regression is caught locally.

  // ============================================================
  // CONFIG — single place to tweak when LinkedIn renames things
  // ============================================================
  const SELECTORS = {
    applicantAnchor: 'a[href*="applicationId="]',
    resumeText: 'Resume',
    downloadText: 'Download',
    closeModal: 'button[aria-label*="Dismiss" i], button[aria-label*="Close" i]',
  };

  const FILTERS = [
    { label: 'Shortlist', rating: null },
    { label: 'Top fit',   rating: 'GOOD_FIT' },
    { label: 'Maybe',     rating: 'MAYBE' },
    { label: 'Not a fit', rating: 'NOT_A_FIT' },
  ];

  const TIMING = {
    throttleMs: 800,
    scrollWaitMs: 2000,
    filterRenderWaitMs: 2500,
    applicantOpenWaitMs: 1500,
    resumeModalWaitMs: 1200,
    downloadInterceptTimeoutMs: 3000,
    rateLimitBackoffMs: 30000,
    retryBackoffsMs: [1000, 2000, 4000],
    idlePassesRequired: 3,
  };

  const sleep = ms => new Promise(r => setTimeout(r, ms));

  // LinkedIn ships a strict-dynamic CSP with per-load nonces. To get JSZip
  // loaded via @require past CSP, the userscript must run in Tampermonkey's
  // sandbox (any non-`none` @grant). In sandbox mode `window` is the sandbox's
  // window — distinct from the page's. To intercept the page-side `window.open`
  // call that the LinkedIn Download button fires, we need `unsafeWindow`, which
  // Tampermonkey exposes as the page's real window. With `@grant none` (page
  // context) `unsafeWindow` is undefined — fall back to `window` so the same
  // code runs in both modes.
  const pageWindow = (typeof unsafeWindow !== 'undefined')
    ? unsafeWindow
    : (typeof window !== 'undefined' ? window : null);

  // ============================================================
  // PURE HELPERS — testable, no side effects
  // ============================================================

  function extractAppId(href) {
    if (!href) return null;
    const m = String(href).match(/applicationId=(\d+)/);
    return m ? m[1] : null;
  }

  function findApplicantAnchors(root) {
    root = root || document;
    // Real applicant cards wrap a <figure> (avatar slot — present even when the
    // applicant has no profile photo, in which case figure holds an SVG fallback).
    // The page-level "qualifications" anchor and the detail-pane "Resume" link
    // both have applicationId= in their href but no <figure>, so this filter
    // discriminates cleanly. Filtering by <img> would drop photoless applicants.
    return Array.from(root.querySelectorAll(SELECTORS.applicantAnchor))
      .filter(a => a.querySelector('figure'));
  }

  function extractApplicantMeta(anchor) {
    const text = (anchor.textContent || '').replace(/\s+/g, ' ').trim();
    const parts = text.split('·').map(s => s.trim()).filter(Boolean);
    return {
      name: parts[0] || '',
      headline: parts[1] || '',
      location: parts[2] || '',
    };
  }

  function findScrollContainer(root, win) {
    root = root || document;
    win = win || window;
    const candidates = [];
    for (const el of root.querySelectorAll('*')) {
      let s;
      try { s = win.getComputedStyle(el); } catch { continue; }
      if (!s) continue;
      const overflowOk = s.overflowY === 'auto' || s.overflowY === 'scroll';
      if (!overflowOk) continue;
      if (el.clientHeight <= 100) continue;
      if (el.scrollHeight <= el.clientHeight + 10) continue;
      candidates.push(el);
    }
    candidates.sort((a, b) => b.scrollHeight - a.scrollHeight);
    return candidates[0] || null;
  }

  function isVisible(el) {
    return !!el && el.offsetParent !== null;
  }

  function visibleByText(sel, txt, root, isVisibleFn) {
    root = root || document;
    isVisibleFn = isVisibleFn || isVisible;
    return Array.from(root.querySelectorAll(sel))
      .find(el => (el.textContent || '').trim() === txt && isVisibleFn(el));
  }

  function getJobIdFromLocation(loc) {
    loc = loc || (typeof window !== 'undefined' ? window.location : null);
    if (!loc) return null;
    const path = loc.pathname || '';
    const search = loc.search || '';
    const m1 = path.match(/jobs\/(\d+)\/applicants/);
    if (m1) return m1[1];
    const m2 = path.match(/applicants\/(\d+)/);
    if (m2) return m2[1];
    const m3 = search.match(/jobId=(\d+)/);
    if (m3) return m3[1];
    return null;
  }

  function slugForFilename(name, appId, used) {
    used = used || new Set();
    let slug = (name || '')
      .replace(/[^a-z0-9]+/gi, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 60);
    if (!slug) slug = 'applicant';
    if (used.has(slug) && appId) {
      slug += '_' + String(appId).slice(-6);
    }
    // Resolve very rare double-collision by appending a counter
    let final = slug;
    let n = 2;
    while (used.has(final)) {
      final = slug + '_' + n;
      n++;
    }
    used.add(final);
    return final + '.pdf';
  }

  function csvEscape(v) {
    const s = String(v == null ? '' : v);
    if (/[",\n\r]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
    return s;
  }

  function computeSlugMap(applicants, blobs) {
    const used = new Set();
    const map = new Map();
    for (const a of applicants) {
      if (a.status === 'ok' && blobs.has(a.appId)) {
        map.set(a.appId, slugForFilename(a.name, a.appId, used));
      }
    }
    return map;
  }

  function buildCsv(applicants, slugMap) {
    slugMap = slugMap || new Map();
    const header = ['application_id','name','headline','location','rating','cv_downloaded','cv_filename','cv_size_bytes','error'];
    const rows = [header.join(',')];
    for (const a of applicants) {
      const fname = slugMap.get(a.appId) || '';
      rows.push([
        csvEscape(a.appId),
        csvEscape(a.name || ''),
        csvEscape(a.headline || ''),
        csvEscape(a.location || ''),
        csvEscape(a.rating || ''),
        fname ? 'true' : 'false',
        csvEscape(fname),
        a.size != null ? a.size : '',
        csvEscape(a.error || (fname ? '' : a.status) || ''),
      ].join(','));
    }
    return rows.join('\n');
  }

  function buildErrorsLog(applicants, slugMap) {
    const lines = [];
    for (const a of applicants) {
      if (slugMap.has(a.appId)) continue;
      lines.push(`${a.appId} ${a.name || ''}: ${a.status}${a.error ? ' — ' + a.error : ''}`);
    }
    return lines.join('\n');
  }

  function buildReadmeText({ jobId, applicants, slugMap, partial, generatedAt }) {
    const lines = [
      'LinkedIn CV Grabber export',
      'Generated: ' + (generatedAt || new Date().toISOString()),
      'Job ID: ' + jobId,
      'Total applicants: ' + applicants.length,
      'CVs included: ' + slugMap.size,
      'Failures: ' + (applicants.length - slugMap.size),
    ];
    if (partial) lines.push('NOTE: Run was aborted partway. This is a partial export.');
    return lines.join('\n');
  }

  // ============================================================
  // DOM ACTIONS — side-effectful, exercised in the browser only
  // ============================================================

  function closeModal() {
    const close = document.querySelector(SELECTORS.closeModal);
    if (close) close.click();
  }

  async function loadAllApplicants(container) {
    const seen = new Set();
    let idlePasses = 0;
    while (idlePasses < TIMING.idlePassesRequired) {
      const before = seen.size;
      container.scrollTop = container.scrollHeight;
      await sleep(TIMING.scrollWaitMs);
      findApplicantAnchors().forEach(a => {
        const id = extractAppId(a.href);
        if (id) seen.add(id);
      });
      if (seen.size === before) idlePasses++;
      else idlePasses = 0;
    }
    return seen;
  }

  async function fetchOneCV(anchor) {
    const appId = extractAppId(anchor.href);
    const meta = extractApplicantMeta(anchor);

    anchor.scrollIntoView({ block: 'center' });
    await sleep(300);
    anchor.click();
    await sleep(TIMING.applicantOpenWaitMs);

    const resumeBtn = visibleByText('a, button', SELECTORS.resumeText);
    if (!resumeBtn) {
      return Object.assign({ appId, status: 'no-cv' }, meta);
    }
    resumeBtn.click();
    await sleep(TIMING.resumeModalWaitMs);

    const dlBtn = visibleByText('button', SELECTORS.downloadText);
    if (!dlBtn) {
      closeModal();
      return Object.assign({ appId, status: 'no-download-btn' }, meta);
    }

    // Override on the PAGE window so we capture LinkedIn's call. In sandbox mode
    // `window.open !== pageWindow.open` — LinkedIn's Download button calls the
    // page's open, not the sandbox's. Without pageWindow this silently no-ops.
    const url = await new Promise(resolve => {
      const orig = pageWindow.open;
      const cleanup = () => { pageWindow.open = orig; };
      const timer = setTimeout(() => { cleanup(); resolve(null); }, TIMING.downloadInterceptTimeoutMs);
      pageWindow.open = function(u) {
        clearTimeout(timer);
        cleanup();
        resolve(u);
        return { closed: false, close: () => {} };
      };
      dlBtn.click();
    });

    closeModal();

    if (!url) return Object.assign({ appId, status: 'no-url' }, meta);

    for (let attempt = 0; attempt < TIMING.retryBackoffsMs.length; attempt++) {
      try {
        const r = await fetch(url, { credentials: 'include' });
        if (r.status === 429) throw new Error('rate-limited');
        if (!r.ok) throw new Error('http ' + r.status);
        const blob = await r.blob();
        return Object.assign({ appId, status: 'ok', blob, size: blob.size }, meta);
      } catch (e) {
        if (String(e).includes('rate-limited')) throw e;
        if (attempt === TIMING.retryBackoffsMs.length - 1) {
          return Object.assign({ appId, status: 'fetch-error', error: String(e) }, meta);
        }
        await sleep(TIMING.retryBackoffsMs[attempt]);
      }
    }
    return Object.assign({ appId, status: 'fetch-error', error: 'unreachable' }, meta);
  }

  async function setFilter(rating) {
    // pageWindow throughout: in sandbox mode, pushing on sandbox `history` and
    // dispatching on sandbox `window` are no-ops as far as LinkedIn's React
    // Router is concerned — it has listeners only on the page's real window.
    const url = new URL(pageWindow.location.href);
    if (rating) url.searchParams.set('rating', rating);
    else url.searchParams.delete('rating');
    pageWindow.history.pushState({}, '', url.toString());
    pageWindow.dispatchEvent(new PopStateEvent('popstate'));
    await sleep(TIMING.filterRenderWaitMs);
  }

  // ============================================================
  // STATE — survive a tab refresh, skip what we already grabbed
  // ============================================================

  function stateKey(jobId) { return 'linkedin-cv-grabber:' + jobId; }

  function loadState(jobId) {
    try {
      const raw = localStorage.getItem(stateKey(jobId));
      return raw ? JSON.parse(raw) : { processed: [], applicants: [] };
    } catch {
      return { processed: [], applicants: [] };
    }
  }

  function saveState(jobId, processedSet, applicants) {
    try {
      const slim = applicants.map(a => ({
        appId: a.appId, name: a.name, headline: a.headline,
        location: a.location, rating: a.rating, status: a.status,
        size: a.size, error: a.error,
      }));
      localStorage.setItem(stateKey(jobId), JSON.stringify({
        processed: Array.from(processedSet),
        applicants: slim,
      }));
    } catch {}
  }

  function clearState(jobId) {
    try { localStorage.removeItem(stateKey(jobId)); } catch {}
  }

  // ============================================================
  // BUNDLE — one ZIP at the very end (Chrome blocks rapid downloads)
  // ============================================================

  async function bundleAndDownload(jobId, applicants, blobs, partial) {
    const zip = new JSZip();
    const cvs = zip.folder('cvs');
    const slugMap = computeSlugMap(applicants, blobs);

    for (const [appId, fname] of slugMap) {
      cvs.file(fname, blobs.get(appId));
    }

    zip.file('applicants.csv', buildCsv(applicants, slugMap));
    zip.file('errors.log', buildErrorsLog(applicants, slugMap));
    zip.file('README.txt', buildReadmeText({ jobId, applicants, slugMap, partial }));

    const blob = await zip.generateAsync({ type: 'blob' });

    // In Tampermonkey sandbox mode, sandbox-realm URL.createObjectURL produces
    // a blob: URL the page can't navigate to in Chrome MV3 — link.click() fires
    // but the download never starts. Resolve the URL via the PAGE realm so it's
    // tied to the page's settings object and Chrome's download manager will
    // accept it. Same reason we attach the link to pageWindow.document.
    const targetURL = pageWindow.URL || URL;
    const targetDoc = pageWindow.document || document;
    const link = targetDoc.createElement('a');
    link.href = targetURL.createObjectURL(blob);
    const date = new Date().toISOString().slice(0, 10);
    link.download = 'LinkedIn_Applicants_' + jobId + '_' + date + (partial ? '_partial' : '') + '.zip';
    link.style.display = 'none';
    targetDoc.body.appendChild(link);
    link.click();
    setTimeout(() => { targetURL.revokeObjectURL(link.href); link.remove(); }, 3000);
  }

  // ============================================================
  // UI — floating top-right panel
  // ============================================================

  let panel = null;
  let aborted = false;
  let runActive = false;
  const inMemoryBlobs = new Map();
  let lastApplicants = [];

  function buildPanel() {
    if (panel) return panel;
    const wrap = document.createElement('div');
    wrap.setAttribute('data-cv-grabber-panel', '');
    wrap.style.cssText = [
      'position:fixed', 'top:16px', 'right:16px', 'z-index:999999',
      'background:#1a1a1a', 'color:#e0e0e0',
      'font-family:ui-monospace,Menlo,monospace', 'font-size:12px',
      'padding:12px', 'border-radius:8px', 'min-width:280px', 'max-width:380px',
      'box-shadow:0 4px 24px rgba(0,0,0,0.5)', 'border:1px solid #333',
      'line-height:1.4',
    ].join(';');
    wrap.innerHTML = [
      '<div style="font-weight:600;margin-bottom:8px;color:#fff">LinkedIn CV Grabber</div>',
      '<div data-status style="margin-bottom:8px;color:#aaa">Click to grab all applicants</div>',
      '<div data-progress style="margin-bottom:8px;color:#7ad;display:none"></div>',
      '<div data-current style="margin-bottom:8px;color:#888;font-style:italic;display:none"></div>',
      '<div>',
      '  <button data-go style="background:#0a66c2;color:#fff;border:0;padding:8px 12px;border-radius:4px;cursor:pointer;font:inherit">Download all CVs</button>',
      '  <button data-abort style="background:#444;color:#fff;border:0;padding:8px 12px;border-radius:4px;cursor:pointer;font:inherit;margin-left:6px;display:none">Abort</button>',
      '</div>',
      '<div data-actions style="margin-top:8px;display:none">',
      '  <a href="#" data-redownload style="color:#7ad;text-decoration:underline;margin-right:12px">Download again</a>',
      '  <a href="#" data-reset style="color:#a77;text-decoration:underline">Reset</a>',
      '</div>',
    ].join('');
    document.body.appendChild(wrap);
    panel = {
      wrap,
      status: wrap.querySelector('[data-status]'),
      progress: wrap.querySelector('[data-progress]'),
      current: wrap.querySelector('[data-current]'),
      go: wrap.querySelector('[data-go]'),
      abort: wrap.querySelector('[data-abort]'),
      actions: wrap.querySelector('[data-actions]'),
      redownload: wrap.querySelector('[data-redownload]'),
      reset: wrap.querySelector('[data-reset]'),
    };
    return panel;
  }

  function setStatus(s) { if (panel) panel.status.textContent = s; }
  function setProgress(s) {
    if (!panel) return;
    if (s) { panel.progress.style.display = ''; panel.progress.textContent = s; }
    else panel.progress.style.display = 'none';
  }
  function setCurrent(s) {
    if (!panel) return;
    if (s) { panel.current.style.display = ''; panel.current.textContent = 'Fetching: ' + s; }
    else panel.current.style.display = 'none';
  }

  function recountStatuses(applicants) {
    const counts = {};
    for (const a of applicants) counts[a.status] = (counts[a.status] || 0) + 1;
    return counts;
  }

  async function run(jobId) {
    if (runActive) return;
    runActive = true;
    aborted = false;
    panel.go.style.display = 'none';
    panel.abort.style.display = '';
    panel.actions.style.display = 'none';
    setStatus('Starting…');
    setProgress('');
    setCurrent('');

    const state = loadState(jobId);
    const processed = new Set(state.processed);
    const applicants = state.applicants.slice();
    const counts = recountStatuses(applicants);

    try {
      for (const f of FILTERS) {
        if (aborted) break;
        setStatus('Filter: ' + f.label + ' — loading list…');
        await setFilter(f.rating);
        const container = findScrollContainer();
        if (!container) {
          setStatus('Filter ' + f.label + ': no scroll container — skipping');
          continue;
        }
        const ids = await loadAllApplicants(container);
        for (const id of ids) {
          if (aborted) break;
          if (processed.has(id)) continue;
          const anchor = document.querySelector('a[href*="applicationId=' + id + '"]');
          if (!anchor) continue;

          let result;
          try {
            result = await fetchOneCV(anchor);
          } catch (e) {
            if (String(e).includes('rate-limited')) {
              setStatus('Rate limited — pausing ' + (TIMING.rateLimitBackoffMs / 1000) + 's');
              await sleep(TIMING.rateLimitBackoffMs);
              const anchorAgain = document.querySelector('a[href*="applicationId=' + id + '"]');
              result = anchorAgain
                ? await fetchOneCV(anchorAgain)
                : { appId: id, name: '', status: 'rate-limit-skip' };
            } else {
              result = { appId: id, name: '', status: 'error', error: String(e) };
            }
          }

          result.rating = f.rating || 'SHORTLIST';
          if (result.blob) {
            inMemoryBlobs.set(result.appId, result.blob);
            delete result.blob;
          }
          applicants.push(result);
          processed.add(id);
          counts[result.status] = (counts[result.status] || 0) + 1;
          saveState(jobId, processed, applicants);

          const ok = counts.ok || 0;
          const noCv = counts['no-cv'] || 0;
          const errs = applicants.length - ok - noCv;
          setProgress('Filter: ' + f.label + ' · ' + applicants.length + ' processed · ' + ok + ' CVs · ' + noCv + ' no-CV · ' + errs + ' errors');
          setCurrent(result.name || result.appId);
          await sleep(TIMING.throttleMs);
        }
      }
    } finally {
      lastApplicants = applicants;
      panel.abort.style.display = 'none';
      panel.go.style.display = '';
      panel.go.textContent = 'Re-run';
      setCurrent('');
      const ok = counts.ok || 0;
      const noCv = counts['no-cv'] || 0;
      const errs = applicants.length - ok - noCv;
      setStatus((aborted ? 'Aborted' : 'Done') + ': ' + ok + ' CVs in zip, ' + noCv + ' had no CV, ' + errs + ' errors');
      panel.actions.style.display = '';

      if (applicants.length > 0) {
        try {
          await bundleAndDownload(jobId, applicants, inMemoryBlobs, aborted);
        } catch (e) {
          setStatus('Bundle error: ' + (e && e.message ? e.message : e));
        }
      }
      runActive = false;
    }
  }

  // ============================================================
  // INIT — wire button, watch for SPA navigation
  // ============================================================

  function init() {
    const jobId = getJobIdFromLocation();
    if (!jobId) {
      setTimeout(init, 1500);
      return;
    }
    if (document.querySelector('[data-cv-grabber-panel]')) return;
    const els = buildPanel();
    els.go.addEventListener('click', () => run(jobId));
    els.abort.addEventListener('click', () => { aborted = true; setStatus('Aborting…'); });
    els.redownload.addEventListener('click', e => {
      e.preventDefault();
      if (lastApplicants.length === 0) {
        setStatus('Nothing to download yet.');
        return;
      }
      bundleAndDownload(jobId, lastApplicants, inMemoryBlobs, false);
    });
    els.reset.addEventListener('click', e => {
      e.preventDefault();
      clearState(jobId);
      inMemoryBlobs.clear();
      lastApplicants = [];
      setStatus('State cleared. Click to grab all applicants.');
      setProgress('');
      panel.actions.style.display = 'none';
      panel.go.textContent = 'Download all CVs';
    });
  }

  function watchSpaNavigation() {
    let lastUrl = location.href;
    new MutationObserver(() => {
      if (location.href === lastUrl) return;
      lastUrl = location.href;
      setTimeout(() => {
        if (!document.querySelector('[data-cv-grabber-panel]')) init();
      }, 500);
    }).observe(document.body, { childList: true, subtree: true });
  }


  // Boot
  if (document.readyState === 'complete' || document.readyState === 'interactive') {
    init();
  } else {
    document.addEventListener('DOMContentLoaded', init);
  }
  watchSpaNavigation();
})();
