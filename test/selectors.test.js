import { describe, it, expect } from 'vitest';
import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import {
  extractAppId,
  findApplicantAnchors,
  extractApplicantMeta,
  visibleByText,
  getJobIdFromLocation,
  slugForFilename,
  csvEscape,
  computeSlugMap,
  buildCsv,
  buildErrorsLog,
  buildReadmeText,
  SELECTORS,
  FILTERS,
} from '../src/grabber.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

function loadFixture(name) {
  const html = readFileSync(resolve(__dirname, 'fixtures', name), 'utf8');
  const dom = new JSDOM(html);
  return dom.window.document;
}

// jsdom doesn't implement layout, so el.offsetParent is null even for visible
// elements. visibleByText accepts a custom isVisible function — use one that
// keys off inline display style for the fixtures.
const styleVisible = el => (el.style && el.style.display) !== 'none';

describe('extractAppId', () => {
  it('returns the id from a LinkedIn applicants URL', () => {
    expect(extractAppId('/hiring/jobs/4401661005/applicants?applicationId=12345&foo=bar')).toBe('12345');
  });
  it('handles the URL-encoded ampersand we see in fixtures', () => {
    expect(extractAppId('/x?applicationId=99999&amp;rating=GOOD_FIT')).toBe('99999');
  });
  it('returns null when there is no id', () => {
    expect(extractAppId('/hiring/jobs/4401661005/applicants')).toBeNull();
    expect(extractAppId(null)).toBeNull();
    expect(extractAppId('')).toBeNull();
    expect(extractAppId(undefined)).toBeNull();
  });
});

describe('findApplicantAnchors', () => {
  it('returns every applicant card — including ones whose figure has no <img> (photoless)', () => {
    // Live LinkedIn (2026-04-27): cards wrap a <figure> for the avatar slot.
    // When the applicant has no profile photo, figure holds an SVG silhouette
    // and there is no <img>. Filtering by <img> drops these real applicants.
    const doc = loadFixture('applicants-list.html');
    const found = findApplicantAnchors(doc);
    expect(found.length).toBe(4);
    const ids = found.map(a => extractAppId(a.getAttribute('href')));
    expect(ids).toEqual(['111111', '222222', '333333', '444444']);
  });

  it('excludes the "qualifications" page-level decoy anchor (has applicationId, no figure)', () => {
    const doc = loadFixture('applicants-list.html');
    const found = findApplicantAnchors(doc);
    expect(found.some(a => extractAppId(a.getAttribute('href')) === '000000')).toBe(false);
  });

  it('excludes the detail-pane "Resume" decoy anchor (has applicationId, no figure)', () => {
    const doc = loadFixture('applicants-list.html');
    const found = findApplicantAnchors(doc);
    expect(found.some(a => extractAppId(a.getAttribute('href')) === '555555')).toBe(false);
  });

  it('excludes anchors with applicationId but no figure at all', () => {
    const doc = loadFixture('applicants-list.html');
    const found = findApplicantAnchors(doc);
    expect(found.some(a => extractAppId(a.getAttribute('href')) === '999999')).toBe(false);
  });
});

describe('extractApplicantMeta', () => {
  it('parses name · headline · location', () => {
    const doc = loadFixture('applicants-list.html');
    const [first] = findApplicantAnchors(doc);
    const meta = extractApplicantMeta(first);
    expect(meta.name).toBe('Lebohang Morenammele');
    expect(meta.headline).toBe('Software Engineer');
    expect(meta.location).toBe('Cape Town');
  });

  it('handles applicants with only a name', () => {
    const doc = loadFixture('applicants-list.html');
    const anchors = findApplicantAnchors(doc);
    const meta = extractApplicantMeta(anchors[2]);
    expect(meta.name).toBe('Andile Nzama');
    expect(meta.headline).toBe('');
    expect(meta.location).toBe('');
  });
});

describe('visibleByText', () => {
  it('finds the visible "Resume" link, not the hidden one', () => {
    const doc = loadFixture('resume-modal.html');
    const resume = visibleByText('a, button', 'Resume', doc, styleVisible);
    expect(resume).toBeDefined();
    expect(resume.getAttribute('data-test')).toBe('resume-link');
  });

  it('does not return the hidden duplicate', () => {
    const doc = loadFixture('resume-modal.html');
    const all = Array.from(doc.querySelectorAll('a, button'))
      .filter(el => (el.textContent || '').trim() === 'Resume');
    expect(all.length).toBe(2);
    const found = visibleByText('a, button', 'Resume', doc, styleVisible);
    expect(found.getAttribute('data-test')).not.toBe('hidden-resume');
  });

  it('finds the Download button inside the modal', () => {
    const doc = loadFixture('resume-modal.html');
    const dl = visibleByText('button', 'Download', doc, styleVisible);
    expect(dl).toBeDefined();
    expect(dl.getAttribute('data-test')).toBe('download-btn');
  });

  it('returns undefined when no element matches', () => {
    const doc = loadFixture('resume-modal.html');
    expect(visibleByText('button', 'NotPresent', doc, styleVisible)).toBeUndefined();
  });
});

describe('getJobIdFromLocation', () => {
  it('extracts from /hiring/jobs/<id>/applicants', () => {
    expect(getJobIdFromLocation({ pathname: '/hiring/jobs/4401661005/applicants', search: '' })).toBe('4401661005');
  });
  it('extracts from /hiring/applicants/<id>', () => {
    expect(getJobIdFromLocation({ pathname: '/hiring/applicants/4401661005', search: '' })).toBe('4401661005');
  });
  it('extracts from ?jobId=<id>', () => {
    expect(getJobIdFromLocation({ pathname: '/foo', search: '?jobId=4401661005' })).toBe('4401661005');
  });
  it('returns null when nothing matches', () => {
    expect(getJobIdFromLocation({ pathname: '/foo', search: '?bar=baz' })).toBeNull();
  });
});

describe('slugForFilename', () => {
  it('slugifies a name and appends .pdf', () => {
    expect(slugForFilename('Lebohang Morenammele', '111111')).toBe('Lebohang_Morenammele.pdf');
  });
  it('strips unicode/punct and trims underscores', () => {
    expect(slugForFilename('  --André O\'Brien!  ', '111111')).toBe('Andr_O_Brien.pdf');
  });
  it('handles dupes by appending the appId tail', () => {
    const used = new Set();
    const a = slugForFilename('John Doe', '123456789', used);
    const b = slugForFilename('John Doe', '987654321', used);
    expect(a).toBe('John_Doe.pdf');
    expect(b).toBe('John_Doe_654321.pdf');
  });
  it('falls back to "applicant" for blank/punct-only names', () => {
    expect(slugForFilename('', '111111')).toBe('applicant.pdf');
    expect(slugForFilename('!!!@@@', '222222')).toBe('applicant.pdf');
  });
  it('caps slug length at 60 characters before extension', () => {
    const long = 'A'.repeat(200);
    const out = slugForFilename(long, '111111');
    expect(out.length).toBe(60 + '.pdf'.length);
  });
});

describe('csvEscape', () => {
  it('quotes fields with commas, newlines, or quotes', () => {
    expect(csvEscape('hello, world')).toBe('"hello, world"');
    expect(csvEscape('say "hi"')).toBe('"say ""hi"""');
    expect(csvEscape('line1\nline2')).toBe('"line1\nline2"');
  });
  it('leaves plain values unquoted', () => {
    expect(csvEscape('plain')).toBe('plain');
    expect(csvEscape(12345)).toBe('12345');
  });
  it('handles null/undefined as empty string', () => {
    expect(csvEscape(null)).toBe('');
    expect(csvEscape(undefined)).toBe('');
  });
});

describe('computeSlugMap & buildCsv', () => {
  const applicants = [
    { appId: '111', name: 'Alice', headline: 'Eng', location: 'Cape Town', rating: 'GOOD_FIT', status: 'ok', size: 12345 },
    { appId: '222', name: 'Bob, Jr.', headline: '', location: '', rating: 'SHORTLIST', status: 'no-cv' },
    { appId: '333', name: 'Carol', headline: '', location: '', rating: 'MAYBE', status: 'ok', size: 6789 },
    { appId: '444', name: 'Dave', headline: '', location: '', rating: 'NOT_A_FIT', status: 'fetch-error', error: 'http 500' },
  ];
  const blobs = new Map([
    ['111', { size: 12345 }],
    ['333', { size: 6789 }],
  ]);

  it('computeSlugMap only maps applicants with both ok status and a blob', () => {
    const map = computeSlugMap(applicants, blobs);
    expect(map.size).toBe(2);
    expect(map.get('111')).toBe('Alice.pdf');
    expect(map.get('333')).toBe('Carol.pdf');
    expect(map.has('222')).toBe(false);
    expect(map.has('444')).toBe(false);
  });

  it('buildCsv writes a header and one row per applicant', () => {
    const slugMap = computeSlugMap(applicants, blobs);
    const csv = buildCsv(applicants, slugMap);
    const rows = csv.split('\n');
    expect(rows.length).toBe(5);
    expect(rows[0]).toBe('application_id,name,headline,location,rating,cv_downloaded,cv_filename,cv_size_bytes,error');
    expect(rows[1]).toContain('Alice');
    expect(rows[1]).toContain('Alice.pdf');
    expect(rows[1]).toContain('true');
    expect(rows[1]).toContain('12345');
    expect(rows[2]).toContain('"Bob, Jr."');
    expect(rows[2]).toContain('false');
    expect(rows[2]).toContain('no-cv');
    expect(rows[4]).toContain('http 500');
  });

  it('buildErrorsLog only includes applicants without a slug', () => {
    const slugMap = computeSlugMap(applicants, blobs);
    const log = buildErrorsLog(applicants, slugMap);
    expect(log).toContain('222 Bob, Jr.: no-cv');
    expect(log).toContain('444 Dave: fetch-error');
    expect(log).toContain('http 500');
    expect(log).not.toContain('Alice');
    expect(log).not.toContain('Carol');
  });

  it('buildReadmeText summarizes counts and flags partial runs', () => {
    const slugMap = computeSlugMap(applicants, blobs);
    const txt = buildReadmeText({
      jobId: '4401661005',
      applicants,
      slugMap,
      partial: false,
      generatedAt: '2026-04-27T00:00:00.000Z',
    });
    expect(txt).toContain('Job ID: 4401661005');
    expect(txt).toContain('Total applicants: 4');
    expect(txt).toContain('CVs included: 2');
    expect(txt).toContain('Failures: 2');
    expect(txt).not.toContain('aborted');

    const partial = buildReadmeText({ jobId: 'X', applicants, slugMap, partial: true });
    expect(partial).toContain('aborted partway');
  });
});

describe('config sanity', () => {
  it('exports the four expected filter buckets', () => {
    expect(FILTERS.map(f => f.label)).toEqual(['Shortlist', 'Top fit', 'Maybe', 'Not a fit']);
    expect(FILTERS.map(f => f.rating)).toEqual([null, 'GOOD_FIT', 'MAYBE', 'NOT_A_FIT']);
  });
  it('uses a text-based selector for the page-level applicant anchors', () => {
    expect(SELECTORS.applicantAnchor).toContain('applicationId=');
    expect(SELECTORS.resumeText).toBe('Resume');
    expect(SELECTORS.downloadText).toBe('Download');
    expect(SELECTORS.closeModal).toContain('Dismiss');
  });
});
