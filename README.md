# LinkedIn CV Grabber

One-click bulk download of every applicant's CV on a LinkedIn job posting,
packaged as a single ZIP with `applicants.csv`. Built for the **free** LinkedIn
job-poster surface — not for paid Recruiter (which has its own bulk export).

## Install

1. Install the [Tampermonkey](https://www.tampermonkey.net/) browser extension.
2. Open the raw userscript:
   <https://github.com/justinppower/linkedin-cv-grabber/raw/main/linkedin-cv-grabber.user.js>
3. Tampermonkey will prompt to install. Click **Install**.
4. Reload any LinkedIn applicants page — a dark **LinkedIn CV Grabber** panel
   appears in the top-right corner.

The script auto-runs on URLs matching:

- `https://www.linkedin.com/hiring/applicants/*`
- `https://www.linkedin.com/hiring/jobs/*/applicants/*`

## Use

1. Open a job posting's Applicants page.
2. Click **Download all CVs**.
3. Wait. The panel shows live progress per filter bucket. A 100-applicant job
   runs in 5–10 minutes.
4. A single `LinkedIn_Applicants_<jobId>_<date>.zip` lands in your Downloads
   folder when finished.

The ZIP contains:

```
cvs/
  Lebohang_Morenammele.pdf
  Jonathan_Mwarazi.pdf
  ...
applicants.csv     # one row per applicant with metadata + status
errors.log         # per-applicant failures (no-cv, no-url, fetch-error, etc.)
README.txt         # what's in the zip + when it was generated
```

### Re-running

Re-runs are incremental. The script remembers (in `localStorage`, keyed by
`jobId`) which applicants it has already processed and skips them on subsequent
clicks. A second click on a finished job reports "0 new" and exits in seconds.

Use **Reset** in the panel to forget that state and start fresh.

Use **Download again** to re-bundle the in-memory blobs without re-fetching
(useful if Chrome dropped the first ZIP download).

## How it works

LinkedIn's free hiring surface migrated to React Server Components — the older
`/voyager/api/hire/jobApplications` REST endpoints all return 404. The script
drives the DOM instead:

1. **Filter sweep.** The applicants list has no "All" view; the totals come
   from four filter buckets (`Shortlist`, `GOOD_FIT`, `MAYBE`, `NOT_A_FIT`).
   The script visits each filter URL in turn and unions the results.
2. **Infinite-scroll the virtualized list.** Only ~14 applicant cards exist
   in the DOM at any moment. The script scrolls to the bottom, waits 2s for
   lazy-load, and stops once 3 consecutive passes yield no new IDs.
3. **Per applicant: click card → click Resume → intercept Download.** Clicking
   the Download button calls `window.open(signedPdfUrl)`. The script overrides
   `window.open` immediately before the click to capture the URL, then
   `fetch(url, { credentials: 'include' })` returns the PDF blob.
4. **Bundle once at the end.** Chrome silently drops rapid programmatic
   downloads, so blobs are kept in memory and zipped into a single file via
   JSZip when the run completes.

If LinkedIn renames the **Resume** or **Download** strings the script will
break — those selectors are deliberately concentrated in `SELECTORS` at the
top of `src/grabber.js`.

### Why this script needs sandbox mode (`@grant unsafeWindow`)

LinkedIn ships a strict-dynamic CSP with per-load nonces. Under
`@grant none` Tampermonkey runs the userscript in the page's JS context, so
the `@require https://cdnjs.cloudflare.com/.../jszip.min.js` inclusion is
subject to that CSP — and silently fails to load. With any non-`none` grant
(here `GM_setValue` + `GM_getValue` + `unsafeWindow`) Tampermonkey runs the
script in its own isolated sandbox, where `@require` bypasses the page CSP.

The cost: `window` in the sandbox is *not* the page's `window`. To intercept
LinkedIn's `window.open(signedPdfUrl)` call from the Download button, the
script overrides `pageWindow.open` (alias for `unsafeWindow`). Same for
`history.pushState` and `popstate` dispatch in the filter sweep — those have
to fire on the page window so React Router actually re-renders.

## Develop

```bash
npm install
npm test           # unit tests for selector + CSV/slug logic (vitest + jsdom)
npm run build      # rebuild linkedin-cv-grabber.user.js from src/
```

The committed `linkedin-cv-grabber.user.js` is what users install. The build
script wraps `src/grabber.js` in a Tampermonkey IIFE and emits the userscript
header. Always run `npm run build` after editing `src/grabber.js`; `npm test`
runs first via `prebuild` to block a broken build.

### Project layout

```
src/grabber.js          # all logic — pure helpers exported for tests
build.mjs               # wraps src/grabber.js → linkedin-cv-grabber.user.js
linkedin-cv-grabber.user.js   # built artifact (committed)
test/selectors.test.js  # vitest tests against fixtures
test/fixtures/          # synthetic HTML snapshots — no real LinkedIn data
```

### Tweaking selectors

If LinkedIn changes the DOM, only `SELECTORS` and the `TIMING` block at the
top of `src/grabber.js` should need to change. Tests against the fixtures
catch the obvious cases. Real DOM changes require manual smoke on a live job.

## Limits

- Free LinkedIn only. Paid Recruiter has a different DOM and its own export.
- No HubSpot push, no CV parsing, no cross-job de-duplication. v2 territory.
- Selector breakage is detected only by manual smoke — no headless CI.
- Runs in your logged-in session as you. Subject to LinkedIn rate limits;
  the script pauses 30s on a 429 and resumes from the same applicant.

## License

Internal 2CanTalks tool. Not licensed for redistribution.
