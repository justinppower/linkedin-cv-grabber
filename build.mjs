// Wraps src/grabber.js into a single Tampermonkey userscript.
// Usage: node build.mjs

import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SRC = resolve(__dirname, 'src/grabber.js');
const OUT = resolve(__dirname, 'linkedin-cv-grabber.user.js');

const pkg = JSON.parse(readFileSync(resolve(__dirname, 'package.json'), 'utf8'));
const VERSION = pkg.version;
const REPO = 'https://github.com/justinppower/linkedin-cv-grabber';

const HEADER = `// ==UserScript==
// @name         LinkedIn CV Grabber (2CanTalks)
// @namespace    https://2cantalks.com/
// @version      ${VERSION}
// @description  One-click bulk download of every applicant's CV on a LinkedIn job posting, packaged as a single ZIP with applicants.csv.
// @author       2CanTalks
// @match        https://www.linkedin.com/hiring/*
// @require      https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js
// @grant        unsafeWindow
// @grant        GM_setValue
// @grant        GM_getValue
// @run-at       document-idle
// @updateURL    ${REPO}/raw/main/linkedin-cv-grabber.user.js
// @downloadURL  ${REPO}/raw/main/linkedin-cv-grabber.user.js
// ==/UserScript==
`;

const src = readFileSync(SRC, 'utf8');

// Strip ES module exports — leaves the declarations as locals inside the IIFE.
const stripped = src.replace(/^export\s+(function|const|let|var|class|async\s+function)/gm, '$1');

const indented = stripped.split('\n').map(l => l ? '  ' + l : l).join('\n');

const out = `${HEADER}
(function() {
  'use strict';

${indented}

  // Boot
  if (document.readyState === 'complete' || document.readyState === 'interactive') {
    init();
  } else {
    document.addEventListener('DOMContentLoaded', init);
  }
  watchSpaNavigation();
})();
`;

writeFileSync(OUT, out);
console.log(`Built ${OUT} (${out.length} bytes, v${VERSION})`);
