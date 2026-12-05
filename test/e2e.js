// Real-browser end-to-end test suite using Puppeteer + the actual unpacked
// extension - not jsdom simulation. Requires: npm install puppeteer (not a
// project dependency, this is a dev-only tool; see README for setup).
//
// This is the comprehensive pass: every citation-format variant, every DOM
// edge case (nested inline elements, single-node multi-citation crowding,
// streamed/mutating content, excluded tags, pathological page size), and
// every interactive UI path (badge hover/pin, "why" detail expansion, the
// right-click selection panel) gets driven in a REAL Chromium instance
// running the REAL extension files, not a mock DOM.
//
// What this CANNOT automate, and why: actually clicking the native OS
// right-click context menu item. Chrome's context menu is native browser
// chrome, not part of the page's accessible DOM/CDP surface - Puppeteer
// cannot drive it. Section 10 below covers everything downstream of that
// click (the actual result panel, injected the same way background.js
// injects it) by invoking the same entry point background.js calls after
// the click - so the only untested sliver is the literal native menu click
// itself, still a human's job.
//
// Also cannot automate: live authenticated sessions on chatgpt.com,
// claude.ai, etc. - this has no login credentials for those services and
// shouldn't be given any. The content-script logic itself is tested here by
// injecting the same files onto LOCAL synthetic pages shaped like real AI
// responses (including realistic edge cases: citations inside links,
// streamed token-by-token content, pages packed with excluded tags), which
// tests the real logic in a real browser without needing a live
// authenticated site.

const path = require('path');
const fs = require('fs');

const EXT_DIR = path.join(__dirname, '..', 'extension');
const SCREENSHOT_DIR = process.env.E2E_SCREENSHOT_DIR || path.join(__dirname, '..', '.e2e-screenshots');

function findPuppeteer() {
  const candidates = [
    process.env.PUPPETEER_REQUIRE_PATH,
    path.join(__dirname, '..', 'node_modules', 'puppeteer'),
  ].filter(Boolean);
  for (const c of candidates) {
    try { return require(c); } catch (e) { /* try next */ }
  }
  try { return require('puppeteer'); } catch (e) {
    console.error('puppeteer not found. Install it (dev-only, not a project dependency):');
    console.error('  npm install puppeteer --no-save');
    console.error('  or: PUPPETEER_REQUIRE_PATH=/path/to/node_modules/puppeteer node test/e2e.js');
    process.exit(1);
  }
}

async function main() {
  const puppeteer = findPuppeteer();
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });

  let pass = 0, fail = 0;
  const failures = [];
  function ok(label, cond, detail) {
    if (cond) { pass++; console.log('  PASS -', label); }
    else { fail++; failures.push(label + (detail ? ': ' + detail : '')); console.log('  FAIL -', label, detail || ''); }
  }
  const wait = (ms) => new Promise(r => setTimeout(r, ms));

  // ---------------------------------------------------------------------
  // Shared helpers for the DOM-injection sections below.
  // ---------------------------------------------------------------------

  async function newAutoScanPage(browser, html, settleMs = 1200) {
    const page = await browser.newPage();
    const consoleLines = [];
    page.on('console', msg => consoleLines.push(msg.text()));
    await page.setContent(html);
    await page.addScriptTag({ path: path.join(EXT_DIR, 'quran-data.js') });
    await page.addScriptTag({ path: path.join(EXT_DIR, 'checker.js') });
    await page.addScriptTag({ path: path.join(EXT_DIR, 'content.js') });
    await wait(settleMs); // clear the 900ms debounce
    return { page, consoleLines };
  }

  async function newSelectionPage(browser, html) {
    const page = await browser.newPage();
    await page.setContent(html);
    await page.addScriptTag({ path: path.join(EXT_DIR, 'quran-data.js') });
    await page.addScriptTag({ path: path.join(EXT_DIR, 'checker.js') });
    await page.addScriptTag({ path: path.join(EXT_DIR, 'inject-selection.js') });
    return page;
  }

  // Hadith pages: the same content script, plus the hadith engine files.
  // The lookup service is stood in for by window.__groundTruthHadithLookup
  // (see hadith-view.js), answering from Sunnah.com responses recorded for
  // the tests - no live network. mode 'down' simulates the service being
  // unreachable; mode 'unanswered' simulates the service answering with
  // neither "found" nor "missing" for bukhari:1 (Sunnah.com unreachable
  // behind it) while answering every other reference. Every reference the
  // page asks for is recorded in window.__lookupCalls.
  const SUNNAH_FIXTURE = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'sunnah-refs.json'), 'utf8')).data;
  async function installLookup(page, mode) {
    await page.evaluate((records, mode) => {
      const byRef = new Map(records.map(h => [h.collection + ':' + h.hadithNumber, h]));
      window.__lookupCalls = [];
      window.__groundTruthHadithLookup = async (refs) => {
        window.__lookupCalls.push(...refs);
        if (mode === 'down') throw new Error('the lookup service could not be reached.');
        const answered = mode === 'unanswered' ? refs.filter(r => r !== 'bukhari:1') : refs;
        return { data: answered.filter(r => byRef.has(r)).map(r => byRef.get(r)), missing: answered.filter(r => !byRef.has(r)) };
      };
    }, SUNNAH_FIXTURE, mode || 'up');
  }

  async function newHadithPage(browser, html, mode, settleMs = 2600) {
    const page = await browser.newPage();
    await page.setContent(html);
    await installLookup(page, mode);
    for (const f of ['quran-data.js', 'checker.js', 'hadith-data.js', 'hadith-checker.js', 'hadith-view.js', 'content.js']) {
      await page.addScriptTag({ path: path.join(EXT_DIR, f) });
    }
    await wait(settleMs); // first debounce, the lookup, then the second debounce
    return page;
  }

  async function getBadges(page, scopeSelector = 'body') {
    return page.$$eval(`${scopeSelector} .ground-truth-inline-badge`, els =>
      els.map(e => ({ text: e.textContent, key: e.dataset.groundTruthKey })));
  }

  // Reconstructs the original text of a subtree by walking its text nodes
  // and skipping any inserted badge spans - proves splitText() sequences
  // didn't lose or duplicate a single character, not just that "a badge
  // count looks right".
  async function reconstructText(page, selector) {
    return page.evaluate((sel) => {
      const root = document.querySelector(sel);
      let s = '';
      (function walk(node) {
        for (const child of node.childNodes) {
          if (child.nodeType === Node.TEXT_NODE) s += child.nodeValue;
          else if (child.nodeType === Node.ELEMENT_NODE && !child.classList.contains('ground-truth-inline-badge')) walk(child);
        }
      })(root);
      return s;
    }, selector);
  }

  console.log('Launching real Chromium with the actual unpacked extension...');
  const browser = await puppeteer.launch({
    headless: 'new',
    args: [
      `--disable-extensions-except=${EXT_DIR}`,
      `--load-extension=${EXT_DIR}`,
      '--no-sandbox',
    ],
  });

  try {
    // -------------------------------------------------------------------
    // 1. Service worker health
    // -------------------------------------------------------------------
    console.log('\n[1] Service worker health');
    await wait(1000);
    const swTarget = (await browser.targets()).find(t => t.type() === 'service_worker' && t.url().includes('background.js'));
    ok('service worker target exists (extension loaded without a fatal manifest/script error)', !!swTarget);

    let extensionId = null;
    if (swTarget) {
      extensionId = swTarget.url().match(/chrome-extension:\/\/([a-z]+)\//)[1];
      console.log('  extension id:', extensionId);
    }

    // -------------------------------------------------------------------
    // 2. Popup: comprehensive format coverage in one pass, plus the
    //    light-theme "why" expansion interaction and the empty state.
    // -------------------------------------------------------------------
    console.log('\n[2] Popup - comprehensive fixture + interactions');
    if (extensionId) {
      const page = await browser.newPage();
      await page.goto(`chrome-extension://${extensionId}/popup.html`, { waitUntil: 'networkidle0' });

      const fixture = [
        'The Quran says in Al-Baqarah 2:255 that Allah is the sustainer.',
        '"And He is with you wherever you are." Surah Al-Hadid (57:4).',
        'Surah Al-Fatihah verse 7 asks for guidance.',
        'One AI told me Quran 2:290 forbids lying.',
        'Famous verses include Ash-Sharh (94:5-6) on hardship and ease.',
        'The verse Al-Fatihah 2:5 is well known.',
        'بِسْمِ ٱللَّهِ ٱلرَّحْمَٰنِ ٱلرَّحِيمِ is quoted from Al-Fatihah 1:1.',
        'quran 93:5 says: وَلَسَوْفَ يُعْطِيكَ الْمَلِكُ فَتَرْضَىٰ',
      ].join(' ');

      await page.type('#input', fixture);
      await page.click('#check');
      await wait(300);
      const resultsText = await page.$eval('#results', el => el.textContent);
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'popup-comprehensive.png'), fullPage: true });

      ok('name+colon valid (Al-Baqarah 2:255)', /Al-Baqarah 2:255/.test(resultsText) && /REF OK/.test(resultsText));
      ok('parenthetical format valid (Al-Hadid 57:4)', /Al-Hadid \(57:4\)/.test(resultsText));
      ok('"verse N" word form valid (Al-Fatihah verse 7)', /verse 7/.test(resultsText));
      ok('invalid out-of-bounds reference (2:290)', /2:290/.test(resultsText) && /INVALID/.test(resultsText) && /does not exist/.test(resultsText));
      ok('range format valid, full span not truncated (Ash-Sharh 94:5-6)', /Ash-Sharh \(94:5-6\)/.test(resultsText));
      ok('name/number mismatch flagged (Al-Fatihah 2:5)', /NAME\/NUMBER MISMATCH/.test(resultsText));
      ok('Arabic exact match reported', /MATCH/.test(resultsText));
      ok('Arabic mismatch reported', /MISMATCH/.test(resultsText));
      ok('names the source standard, not a bare assertion', /Tanzil Project/.test(resultsText));

      console.log('  -> light-theme "why" details expansion');
      const detailsHandle = await page.$('#results details');
      ok('a "Why?" details element is present for the Arabic mismatch row', !!detailsHandle);
      if (detailsHandle) {
        await page.click('#results details summary');
        await wait(150);
        const isOpen = await page.$eval('#results details', el => el.open);
        ok('clicking the summary opens the details element', isOpen);
        const diffHtml = await page.$eval('#results details > div', el => el.innerHTML);
        ok('expanded diff shows an underline (extra word) and a strike-through (missing word)',
          /text-decoration:underline/.test(diffHtml) && /text-decoration:line-through/.test(diffHtml));
        // #results scrolls internally (max-height:320px) - a page-level
        // screenshot (fullPage or not) does not follow that inner scroll, so
        // the just-expanded diff would be silently clipped out of frame
        // unless it's scrolled into view within its own container first.
        await page.$eval('#results details', el => el.scrollIntoView({ block: 'center' }));
        await wait(100);
        await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'popup-why-expanded-light.png') });
      }

      console.log('  -> empty/no-citation state');
      await page.evaluate(() => { document.getElementById('input').value = ''; });
      await page.type('#input', 'This is just a normal sentence, no reference at all.');
      await page.click('#check');
      await wait(200);
      const emptyText = await page.$eval('#results', el => el.textContent);
      ok('shows "No Quran or hadith citation detected" for ordinary text', /No Quran or hadith citation detected/.test(emptyText));

      await page.close();
    } else {
      ok('popup comprehensive test', false, 'skipped - no extension id (service worker never started)');
    }

    // -------------------------------------------------------------------
    // 3. Content-script auto-scan: every citation format variant on one
    //    realistic multi-paragraph synthetic page.
    // -------------------------------------------------------------------
    console.log('\n[3] Content-script auto-scan - comprehensive format coverage');
    {
      const html = `<!doctype html><html><body><div id="chat">
        <p>"And He is with you wherever you are." Surah Al-Hadid (57:4).</p>
        <p>Also see Al-Baqarah (2:290) which is fake, and Al-Fatihah 2:5 which has a name/number mismatch.</p>
        <p>Surah Al-Fatihah verse 7 asks for guidance, and Ash-Sharh (94:5-6) speaks of ease after hardship.</p>
        <p>quran 93:5 says: وَلَسَوْفَ يُعْطِيكَ الْمَلِكُ فَتَرْضَىٰ which does not match the real text.</p>
      </div></body></html>`;
      const { page, consoleLines } = await newAutoScanPage(browser, html);

      ok('content.js proof-of-execution log fired', consoleLines.some(l => l.includes('[GROUND TRUTH] content.js executing')));
      ok('dependencies-present log confirms checker + data loaded', consoleLines.some(l => l.includes('dependencies present')));

      const badges = await getBadges(page, '#chat');
      ok('exactly 6 badges inserted (one per citation across all formats)', badges.length === 6, `got ${badges.length}: ${JSON.stringify(badges)}`);
      ok('all badge keys are unique (no dedup collision across distinct citations)', new Set(badges.map(b => b.key)).size === badges.length);
      ok('at least one checkmark (valid, no Arabic issue)', badges.some(b => b.text === '✓'));
      ok('at least one question mark (invalid or Arabic mismatch)', badges.some(b => b.text === '?'));
      ok('at least one exclamation mark (name/number mismatch)', badges.some(b => b.text === '!'));

      await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'content-script-comprehensive.png'), fullPage: true });

      const mismatchBadgeHandle = await page.evaluateHandle(() =>
        [...document.querySelectorAll('.ground-truth-inline-badge')].find(b => b.textContent === '!'));
      const box = await mismatchBadgeHandle.asElement()?.boundingBox();
      if (box) {
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await wait(200);
        await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'content-script-mismatch-tooltip.png') });
      }
      await page.close();
    }

    // -------------------------------------------------------------------
    // 4. Adversarial stress test: 5 citations packed into a SINGLE text
    //    node, no paragraph breaks - the exact shape that exposed the
    //    forward-vs-reverse offset-map bug. Verified here in a real
    //    browser, not just jsdom.
    // -------------------------------------------------------------------
    console.log('\n[4] Five citations in one text node (reverse-order splitText stress test)');
    {
      const original = 'Al-Hadid 57:4 is real. Also see Al-Baqarah (2:290) which is fake, and Al-Fatihah 2:5 which has a mismatch, and Ash-Sharh (94:5-6) is a range, and An-Nas ayah 6 too.';
      const html = `<!doctype html><html><body><div id="chat"><p id="crowded">${original}</p></div></body></html>`;
      const { page } = await newAutoScanPage(browser, html);

      const badges = await getBadges(page, '#crowded');
      ok('exactly 5 badges from 5 citations sharing one original text node', badges.length === 5, `got ${badges.length}: ${JSON.stringify(badges)}`);
      ok('all 5 badge keys are distinct', new Set(badges.map(b => b.key)).size === 5);

      const reconstructed = await reconstructText(page, '#crowded');
      ok('reconstructed non-badge text exactly matches the original (no char lost/duplicated across 5 splitText calls)',
        reconstructed === original, `got: ${JSON.stringify(reconstructed)}`);

      await page.close();
    }

    // -------------------------------------------------------------------
    // 5. Citation inside a real <a href> link: badge insertion must not
    //    corrupt the link's structure, and the badge's own preventDefault
    //    must suppress the inherited anchor navigation without touching
    //    other, unrelated links on the same page.
    // -------------------------------------------------------------------
    console.log('\n[5] Citation inside a real anchor link - structure + click behavior');
    {
      const html = `<!doctype html><html><body><div id="chat">
        <p>See <a href="#anchor-target" id="thelink">Al-Hadid 57:4</a> for more, and also <a href="#other" id="linktwo">this unrelated link</a>.</p>
      </div></body></html>`;
      const { page } = await newAutoScanPage(browser, html);

      const href = await page.$eval('#thelink', el => el.getAttribute('href'));
      ok('anchor href is unchanged after badge insertion', href === '#anchor-target');

      const badgeInsideLink = await page.$('#thelink .ground-truth-inline-badge');
      ok('badge was inserted as a descendant of the anchor (not a sibling that broke structure)', !!badgeInsideLink);

      const linkText = await reconstructText(page, '#thelink');
      ok('anchor\'s own text content is intact around the badge', linkText === 'Al-Hadid 57:4');

      await page.evaluate(() => { location.hash = ''; });
      await page.click('#thelink .ground-truth-inline-badge');
      await wait(100);
      let hash = await page.evaluate(() => location.hash);
      ok('clicking the badge does NOT trigger the anchor\'s inherited navigation (preventDefault holds)', hash === '');

      await page.click('#linktwo');
      await wait(100);
      hash = await page.evaluate(() => location.hash);
      ok('an unrelated link elsewhere on the page still navigates normally (extension does not hijack other links)', hash === '#other');

      await page.close();
    }

    // -------------------------------------------------------------------
    // 6. Excluded tags + self-UI exclusion: SCRIPT, TEXTAREA, and the
    //    extension's own .ground-truth-ui class must never get scanned or
    //    badged, while a normal control citation elsewhere still is.
    // -------------------------------------------------------------------
    console.log('\n[6] Excluded tags (SCRIPT/TEXTAREA/.ground-truth-ui) never get scanned');
    {
      const html = `<!doctype html><html><body><div id="chat">
        <p id="control">Al-Hadid 57:4 is a control citation that must get a badge.</p>
        <script>// Al-Baqarah 2:255 inside a script tag must never be scanned</script>
        <textarea id="ta">Al-Baqarah 2:255 inside a textarea must never be scanned</textarea>
        <div class="ground-truth-ui" id="fakeui">Al-Baqarah 2:255 inside our own excluded UI class must never be scanned</div>
      </div></body></html>`;
      const { page } = await newAutoScanPage(browser, html);

      const controlBadges = await getBadges(page, '#control');
      ok('control citation outside any excluded tag DID get badged (proves the scanner ran at all)', controlBadges.length === 1);

      const totalBadges = await getBadges(page, '#chat');
      ok('exactly 1 badge total on the whole page (script/textarea/.ground-truth-ui content never badged)', totalBadges.length === 1, `got ${totalBadges.length}`);

      const taBadges = await page.$$eval('#ta .ground-truth-inline-badge', els => els.length).catch(() => 0);
      ok('zero badges inside the textarea', taBadges === 0);
      const fakeUiBadges = await page.$eval('#fakeui', el => el.querySelectorAll('.ground-truth-inline-badge').length);
      ok('zero badges inside a .ground-truth-ui element', fakeUiBadges === 0);

      await page.close();
    }

    // -------------------------------------------------------------------
    // 7. Streamed/mutating content (token-by-token, like a live AI
    //    response): the debounce must settle to exactly one clean pass,
    //    with no duplicate badges and no thrown errors mid-stream.
    // -------------------------------------------------------------------
    console.log('\n[7] Streamed content: debounce settles cleanly, no duplicate badges');
    {
      const page = await browser.newPage();
      const consoleLines = [];
      page.on('console', msg => consoleLines.push(msg.text()));
      await page.setContent('<!doctype html><html><body><div id="chat"><p id="stream"></p></div></body></html>');
      await page.addScriptTag({ path: path.join(EXT_DIR, 'quran-data.js') });
      await page.addScriptTag({ path: path.join(EXT_DIR, 'checker.js') });
      await page.addScriptTag({ path: path.join(EXT_DIR, 'content.js') });

      const chunks = ['Al-Had', 'id 57:4 ', 'is real', ' and ', 'Al-Baqarah', ' (2:290)', ' is fake.'];
      const full = chunks.join('');
      await page.evaluate(async (chunks) => {
        const p = document.getElementById('stream');
        for (const c of chunks) {
          p.appendChild(document.createTextNode(c));
          await new Promise(r => setTimeout(r, 120));
        }
      }, chunks);
      await wait(1200); // let the final debounce settle

      let badges = await getBadges(page, '#stream');
      ok('exactly 2 badges after streaming settles (one per citation, no partial-token false badges)', badges.length === 2, `got ${badges.length}: ${JSON.stringify(badges)}`);
      const reconstructed = await reconstructText(page, '#stream');
      ok('reconstructed streamed text matches the fully-assembled original', reconstructed === full);
      ok('no console errors thrown during incremental streaming mutations', !consoleLines.some(l => /error/i.test(l)), consoleLines.join(' | '));

      // A further, unrelated mutation must not re-badge already-annotated citations.
      await page.evaluate(() => { document.getElementById('stream').appendChild(document.createTextNode(' ')); });
      await wait(1200);
      badges = await getBadges(page, '#stream');
      ok('a later unrelated mutation does not duplicate existing badges', badges.length === 2, `got ${badges.length}`);

      await page.close();
    }

    // -------------------------------------------------------------------
    // 8. Pathological page-size guard: content.js bails out above 200000
    //    characters to avoid hanging on huge pages. Verify both sides of
    //    that exact boundary, measured empirically (not hand arithmetic).
    // -------------------------------------------------------------------
    console.log('\n[8] Pathological content-length guard (200000 char boundary)');
    {
      async function buildAndMeasure(browser, totalLen) {
        const citation = ' Al-Hadid 57:4';
        const filler = 'x'.repeat(Math.max(0, totalLen - citation.length));
        const text = filler + citation;
        const page = await browser.newPage();
        await page.setContent(`<!doctype html><html><body><div id="chat"><p id="big">${text}</p></div></body></html>`);
        const measuredLen = await page.evaluate(() => document.getElementById('big').textContent.length);
        await page.addScriptTag({ path: path.join(EXT_DIR, 'quran-data.js') });
        await page.addScriptTag({ path: path.join(EXT_DIR, 'checker.js') });
        await page.addScriptTag({ path: path.join(EXT_DIR, 'content.js') });
        await wait(1200);
        return { page, measuredLen };
      }

      const under = await buildAndMeasure(browser, 200000);
      ok('fixture at exactly 200000 chars measured correctly before asserting guard behavior', under.measuredLen === 200000, `measured ${under.measuredLen}`);
      const underBadges = await getBadges(under.page, '#big');
      ok('at exactly 200000 chars (guard is ">200000"), the page still gets annotated', underBadges.length === 1, `got ${underBadges.length}`);
      await under.page.close();

      const over = await buildAndMeasure(browser, 200001);
      ok('fixture at exactly 200001 chars measured correctly before asserting guard behavior', over.measuredLen === 200001, `measured ${over.measuredLen}`);
      const overBadges = await getBadges(over.page, '#big');
      ok('at 200001 chars, the pathological-size guard skips annotation entirely (no hang, no crash)', overBadges.length === 0, `got ${overBadges.length}`);
      await over.page.close();
    }

    // -------------------------------------------------------------------
    // 9. Tooltip pin/unpin + "why" details expansion, dark theme
    //    (content.js's inline tooltip, as opposed to the popup's light one).
    // -------------------------------------------------------------------
    console.log('\n[9] Tooltip pin/unpin + "why" expansion (content.js, dark theme)');
    {
      const html = `<!doctype html><html><body><div id="chat"><p>quran 93:5 says: وَلَسَوْفَ يُعْطِيكَ الْمَلِكُ فَتَرْضَىٰ</p></div></body></html>`;
      const { page } = await newAutoScanPage(browser, html);

      await page.click('.ground-truth-inline-badge');
      await wait(100);
      let tooltipDisplay = await page.$eval('.ground-truth-ui:not(.ground-truth-inline-badge)', el => el.style.display).catch(() => null);
      ok('clicking the badge pins the tooltip open', tooltipDisplay === 'block');

      await page.mouse.move(5, 5); // move far away from the badge/tooltip
      await wait(300); // longer than the 150ms unpinned-hide delay
      tooltipDisplay = await page.$eval('.ground-truth-ui:not(.ground-truth-inline-badge)', el => el.style.display).catch(() => null);
      ok('tooltip stays visible after the mouse leaves while pinned', tooltipDisplay === 'block');

      const detailsExists = await page.$('.ground-truth-ui details');
      ok('a "Why?" details element is present in the pinned tooltip', !!detailsExists);
      if (detailsExists) {
        await page.click('.ground-truth-ui details summary');
        await wait(150);
        const isOpen = await page.$eval('.ground-truth-ui details', el => el.open);
        ok('clicking the tooltip\'s summary expands the word-diff', isOpen);
        await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'tooltip-pinned-expanded-dark.png') });
      }

      await page.click('body'); // click elsewhere, outside tooltip and badge
      await wait(100);
      tooltipDisplay = await page.$eval('.ground-truth-ui:not(.ground-truth-inline-badge)', el => el.style.display).catch(() => null);
      ok('clicking elsewhere on the page unpins and hides the tooltip', tooltipDisplay === 'none');

      await page.close();
    }

    // -------------------------------------------------------------------
    // 10. Right-click selection path (everything downstream of the native
    //     context-menu click, which Puppeteer/CDP structurally cannot
    //     drive): invoke the exact same entry point background.js calls
    //     after a real click, on a real page.
    // -------------------------------------------------------------------
    console.log('\n[10] Right-click "check selection" result panel (native click substituted, everything downstream tested)');
    {
      const page = await newSelectionPage(browser, '<!doctype html><html><body><p>a real host page, unrelated to the extension</p></body></html>');

      await page.evaluate((t) => window.__groundTruthShowSelectionResult(t),
        'Al-Hadid 57:4 is real. Al-Baqarah 2:290 is fake. Al-Fatihah 2:5 is a mismatch.');
      await wait(150);
      let panelText = await page.$eval('#ground-truth-selection-panel', el => el.textContent);
      ok('panel shows the valid citation as REF OK', /Al-Hadid 57:4/.test(panelText) && /REF OK/.test(panelText));
      ok('panel shows the invalid citation with its reason', /2:290/.test(panelText) && /INVALID/.test(panelText));
      ok('panel shows the name/number mismatch', /NAME\/NUMBER MISMATCH/.test(panelText));
      ok('panel cites the source standard', /Tanzil Project/.test(panelText));
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'selection-panel.png'), fullPage: true });

      await page.click('#ground-truth-sel-close');
      await wait(100);
      const panelGone = await page.$('#ground-truth-selection-panel');
      ok('the close (x) button removes the panel', !panelGone);

      await page.evaluate((t) => window.__groundTruthShowSelectionResult(t), 'Quran 2:290 forbids lying.');
      await wait(150);
      const panelCount = await page.$$eval('#ground-truth-selection-panel', els => els.length);
      ok('re-invoking after close creates exactly one panel (no duplicate stacking)', panelCount === 1);
      panelText = await page.$eval('#ground-truth-selection-panel', el => el.textContent);
      ok('re-invoked panel reflects the NEW text, not stale content from the first call', /2:290/.test(panelText) && !/57:4/.test(panelText));

      await page.evaluate((t) => window.__groundTruthShowSelectionResult(t), 'Just a normal sentence, no citation here.');
      await wait(150);
      const noCiteCount = await page.$$eval('#ground-truth-selection-panel', els => els.length);
      panelText = await page.$eval('#ground-truth-selection-panel', el => el.textContent);
      ok('re-invoking again still yields exactly one panel', noCiteCount === 1);
      ok('no-citation selection shows the correct empty state', /No Quran or hadith citation detected/.test(panelText));

      await page.close();
    }

    // -------------------------------------------------------------------
    // 11. Regression: unrelated EARLIER content growing must not duplicate
    //     a badge on an untouched citation (the real Google AI Mode bug -
    //     "Surah Al-Hadid 57:4 got two duplicate badges side by side").
    //
    //     The dedup key used to be surahId:ayah:<absolute offset into the
    //     whole-page text>. On a page where content streams in and grows
    //     BEFORE a citation in document order (extremely normal for a
    //     live chat/AI-answer page - more of the answer lands above,
    //     "related" sections populate, etc.), every absolute offset AFTER
    //     that point shifts on the next annotate() pass, including the
    //     citation's own end offset, even though the citation's own text
    //     node was never touched. The key would then no longer match the
    //     badge already sitting there, so a second badge got inserted
    //     right next to the first one. The fix anchors the key to the
    //     citation's offset WITHIN its own text node instead, which is
    //     invariant to anything happening earlier in the document.
    // -------------------------------------------------------------------
    console.log('\n[11] Regression: earlier-page growth must not duplicate a badge on an untouched citation');
    {
      const citationText = 'Sources say Surah Al-Hadid 57:4 describes the vastness of creation.';
      const html = `<!doctype html><html><body>
        <div id="earlier">Intro text that will grow later, simulating an earlier streamed block.</div>
        <div id="chat"><p id="cite">${citationText}</p></div>
      </body></html>`;
      const { page } = await newAutoScanPage(browser, html);

      let badges = await getBadges(page, '#cite');
      ok('exactly 1 badge after the initial pass', badges.length === 1, `got ${badges.length}: ${JSON.stringify(badges)}`);
      const keyAfterFirstPass = badges[0] && badges[0].key;

      // Grow content EARLIER in the page, in document order before the
      // citation. The citation's own subtree (#cite and everything inside
      // it) is never referenced or touched - only #earlier changes.
      await page.evaluate(() => {
        document.getElementById('earlier').appendChild(document.createTextNode(
          ' And here is a lot more unrelated streamed content that lengthens everything before the citation in document order, exactly like more tokens landing in an earlier AI Overview card while the citation lower on the page stays put.'
        ));
      });
      await wait(1200);

      badges = await getBadges(page, '#cite');
      ok('still exactly 1 badge after unrelated earlier content grows (no duplicate inserted)',
        badges.length === 1, `got ${badges.length}: ${JSON.stringify(badges)}`);
      ok('the dedup key is stable across the pass (node-local, not whole-page-absolute)',
        badges.length === 1 && badges[0].key === keyAfterFirstPass, `before=${keyAfterFirstPass} after=${JSON.stringify(badges)}`);

      const reconstructed = await reconstructText(page, '#cite');
      ok('citation text itself is unchanged', reconstructed === citationText, `got: ${JSON.stringify(reconstructed)}`);

      await page.close();
    }

    // -------------------------------------------------------------------
    // 12. Regression: a host-page hover mutation must not duplicate a badge
    //     when it inserts a node between the citation text and the badge.
    // -------------------------------------------------------------------
    console.log('\n[12] Regression: hover-triggered host DOM mutation does not duplicate badges');
    {
      const html = '<!doctype html><html><body><p id="cite">Surah Al-Hadid 57:4 is real.</p></body></html>';
      const { page } = await newAutoScanPage(browser, html);

      await page.evaluate(() => {
        const badge = document.querySelector('.ground-truth-inline-badge');
        badge.addEventListener('mouseenter', () => {
          // Simulate the kind of inline DOM adjustment Google can make while
          // its result UI responds to hover. The citation text is unchanged.
          const hostNode = document.createElement('span');
          hostNode.className = 'host-hover-wrapper';
          badge.parentNode.insertBefore(hostNode, badge);
        });
      });

      const badge = await page.$('.ground-truth-inline-badge');
      for (let i = 0; i < 3; i++) {
        await page.mouse.move(0, 0);
        await badge.hover();
        await wait(1100); // let the mutation observer's debounce settle
      }

      const badges = await getBadges(page, '#cite');
      ok('repeated hover-triggered mutations leave exactly one badge', badges.length === 1, `got ${badges.length}: ${JSON.stringify(badges)}`);
      await page.close();
    }

    // -------------------------------------------------------------------
    // 13. Hadith badges: one per verdict, from the recorded lookup.
    // -------------------------------------------------------------------
    console.log('\n[13] Hadith badges: found and matching, wrong collection, words from another hadith, other translation');
    {
      const html = `<!doctype html><html><body>
        <p id="s1">Allah's Messenger said, "Search for the Night of Qadr in the odd nights of the last ten days of Ramadan." (Sahih al-Bukhari 2017)</p>
        <p id="s7">The Prophet said, "The best among you are those who learn the Qur'an and teach it." (Sahih Muslim 5027)</p>
        <p id="s8">The Prophet said, "Cleanliness is half of faith." (Sahih al-Bukhari 1)</p>
        <p id="s4">The Prophet said, "Actions are but by intentions, and every man shall have only that which he intended." (Sahih al-Bukhari 1)</p>
      </body></html>`;
      const page = await newHadithPage(browser, html);
      const b1 = await getBadges(page, '#s1');
      const b7 = await getBadges(page, '#s7');
      const b8 = await getBadges(page, '#s8');
      const b4 = await getBadges(page, '#s4');
      ok('correct citation with matching words gets ✓', b1.length === 1 && b1[0].text === '✓', JSON.stringify(b1));
      ok('a Bukhari hadith cited as Muslim 5027 gets !', b7.length === 1 && b7[0].text === '!', JSON.stringify(b7));
      ok('words from a different hadith get !', b8.length === 1 && b8[0].text === '!', JSON.stringify(b8));
      ok('another English translation gets ? (compare), never !', b4.length === 1 && b4[0].text === '?', JSON.stringify(b4));
      const calls = await page.evaluate(() => window.__lookupCalls);
      ok('the lookup was sent references only, never page text', calls.length > 0 && calls.every(r => /^[a-z]+:\d+( [a-z])?$/.test(r)), JSON.stringify(calls));
      ok('each reference is asked for once', calls.length === new Set(calls).size, JSON.stringify(calls));

      const badge7 = await page.$('#s7 .ground-truth-inline-badge');
      await badge7.click();
      await wait(150);
      const tip7 = await page.evaluate(() => {
        const t = [...document.querySelectorAll('.ground-truth-ui')].find(el => el.style.position === 'fixed' && el.style.display === 'block');
        return t ? { text: t.textContent, links: [...t.querySelectorAll('a')].map(a => ({ href: a.href, text: a.textContent, target: a.target, rel: a.rel })) } : null;
      });
      ok('tooltip says Sahih Muslim has no hadith 5027 on Sunnah.com', tip7 && /Sahih Muslim has no hadith numbered 5027 on Sunnah\.com/.test(tip7.text), tip7 && tip7.text);
      ok('tooltip links Sunnah.com in a new tab, without referrer', tip7 && tip7.links.length === 1 && tip7.links[0].href === 'https://sunnah.com/muslim' && tip7.links[0].target === '_blank' && /noreferrer/.test(tip7.links[0].rel), JSON.stringify(tip7 && tip7.links));
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'hadith-badges-tooltip.png'), fullPage: true });
      const text1 = await reconstructText(page, '#s1');
      ok('citation text is unchanged by the badge', /\(Sahih al-Bukhari 2017\)$/.test(text1), text1);
      await page.close();
    }

    // -------------------------------------------------------------------
    // 14. Lookup service down: ? badge, "unavailable", Open on Sunnah.com.
    // -------------------------------------------------------------------
    console.log('\n[14] Lookup service down: fallback badge and Sunnah.com link');
    {
      const page = await newHadithPage(browser, '<!doctype html><html><body><p id="c">This is in Sahih al-Bukhari 1.</p></body></html>', 'down');
      const b = await getBadges(page, '#c');
      ok('a ? badge, not ✓ and not !', b.length === 1 && b[0].text === '?', JSON.stringify(b));
      await (await page.$('#c .ground-truth-inline-badge')).click();
      await wait(150);
      const tip = await page.evaluate(() => {
        const t = [...document.querySelectorAll('.ground-truth-ui')].find(el => el.style.position === 'fixed' && el.style.display === 'block');
        return t ? { text: t.textContent, href: (t.querySelector('a') || {}).href, link: (t.querySelector('a') || {}).textContent } : null;
      });
      ok('tooltip says the reference check is unavailable', tip && /Reference check unavailable/.test(tip.text), tip && tip.text);
      ok('tooltip offers "Open on Sunnah.com" for the cited hadith', tip && tip.link === 'Open on Sunnah.com' && tip.href === 'https://sunnah.com/bukhari:1', JSON.stringify(tip));
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'hadith-lookup-down.png'), fullPage: true });
      await page.close();
    }

    // -------------------------------------------------------------------
    // 14b. The service answers, but not for this reference: ? badge, the
    //      reference is not asked for again on every pass, and a citation
    //      added later is still looked up.
    // -------------------------------------------------------------------
    console.log('\n[14b] Reference the service did not answer: fallback badge, no repeat requests');
    {
      const page = await newHadithPage(browser, '<!doctype html><html><body><p id="c">This is in Sahih al-Bukhari 1.</p></body></html>', 'unanswered');
      const b = await getBadges(page, '#c');
      ok('an unanswered reference gets a ? badge', b.length === 1 && b[0].text === '?', JSON.stringify(b));
      await page.evaluate(() => {
        const p = document.createElement('p');
        p.id = 'later';
        p.textContent = 'A later message cites Sahih Muslim 809a.';
        document.body.appendChild(p);
      });
      await wait(2600);
      const calls = await page.evaluate(() => window.__lookupCalls);
      ok('the unanswered reference is asked for once, not again on every pass', calls.filter(r => r === 'bukhari:1').length === 1, JSON.stringify(calls));
      const later = await getBadges(page, '#later');
      ok('a citation added later is still looked up and checked', calls.includes('muslim:809 a') && later.length === 1 && later[0].text === '✓', JSON.stringify({ calls, later }));
      await (await page.$('#c .ground-truth-inline-badge')).click();
      await wait(150);
      const tip = await page.evaluate(() => {
        const t = [...document.querySelectorAll('.ground-truth-ui')].find(el => el.style.position === 'fixed' && el.style.display === 'block');
        return t ? { text: t.textContent, link: (t.querySelector('a') || {}).textContent } : null;
      });
      ok('tooltip says the reference check is unavailable, with "Open on Sunnah.com"', tip && /Reference check unavailable/.test(tip.text) && tip.link === 'Open on Sunnah.com', JSON.stringify(tip));
      await page.close();
    }

    // -------------------------------------------------------------------
    // 15. No duplicate badges: Quran and hadith side by side, streamed
    //     content, repeated passes.
    // -------------------------------------------------------------------
    console.log('\n[15] Quran and hadith badges together, no duplicates across passes');
    {
      const page = await newHadithPage(browser, '<!doctype html><html><body><div id="chat"><p id="c">Surah Al-Hadid 57:4 and Sunan Ibn Majah 224 and Sahih Muslim 809a.</p></div></body></html>');
      await page.evaluate(() => {
        const p = document.createElement('p');
        p.textContent = 'More streamed text arrives below, with no citation.';
        document.getElementById('chat').appendChild(p);
      });
      await wait(2600);
      const badges = await getBadges(page, '#c');
      ok('exactly three badges: one Quran, two hadith', badges.length === 3, JSON.stringify(badges));
      ok('the Quran badge is still the Quran check', badges.some(b => /^57:4:/.test(b.key || '')), JSON.stringify(badges));
      ok('Muslim 809a found as Sunnah.com\'s "809 a"', badges.some(b => /^h:muslim:809a:/.test(b.key || '') && b.text === '✓'), JSON.stringify(badges));
      const text = await reconstructText(page, '#c');
      ok('text unchanged', text === 'Surah Al-Hadid 57:4 and Sunan Ibn Majah 224 and Sahih Muslim 809a.', text);
      await page.close();
    }

    // -------------------------------------------------------------------
    // 16. Grade shown with its grader, never as the verdict.
    // -------------------------------------------------------------------
    console.log('\n[16] Grade shown with the grader named, badge still about the citation');
    {
      const page = await newHadithPage(browser, '<!doctype html><html><body><p id="c">The Prophet said, "Seeking knowledge is a duty upon every Muslim." (Sunan Ibn Majah 224)</p></body></html>');
      const b = await getBadges(page, '#c');
      ok('the citation and quote check out, so ✓ despite a weak-chain grade', b.length === 1 && b[0].text === '✓', JSON.stringify(b));
      const badge = await page.$('#c .ground-truth-inline-badge');
      await badge.hover();
      await wait(150);
      const tipText = await page.evaluate(() => {
        const t = [...document.querySelectorAll('.ground-truth-ui')].find(el => el.style.position === 'fixed' && el.style.display === 'block');
        return t ? t.textContent : '';
      });
      ok("grade quoted with the grader's name", /Grade \(Darussalam\): Chain is Da'if Jaddan \(very weak\)/.test(tipText), tipText);
      ok('with the note that Ground Truth does not grade hadith', /Ground Truth does not grade hadith/.test(tipText), tipText);
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'hadith-grade-tooltip.png'), fullPage: true });
      await page.close();
    }

    // -------------------------------------------------------------------
    // 17. Right-click panel and popup with hadith citations.
    // -------------------------------------------------------------------
    console.log('\n[17] Right-click panel and popup show hadith results');
    {
      const page = await browser.newPage();
      await page.setContent('<!doctype html><html><body><p>host page</p></body></html>');
      await installLookup(page, 'up');
      for (const f of ['quran-data.js', 'checker.js', 'hadith-data.js', 'hadith-checker.js', 'hadith-view.js', 'inject-selection.js']) {
        await page.addScriptTag({ path: path.join(EXT_DIR, f) });
      }
      await page.evaluate((t) => window.__groundTruthShowSelectionResult(t), 'Quran 2:290 is fake. Sahih al-Bukhari 9999 is made up.');
      await wait(400);
      const panelText = await page.$eval('#ground-truth-selection-panel', el => el.textContent);
      ok('panel shows the Quran result', /2:290/.test(panelText) && /INVALID/.test(panelText));
      ok('panel shows the hadith result', /Sahih al-Bukhari has no hadith numbered 9999 on Sunnah\.com/.test(panelText), panelText);
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'selection-panel-hadith.png'), fullPage: true });
      await page.close();
    }
    if (extensionId) {
      // The real popup, through the real background script. The lookup
      // service may or may not be reachable from this machine; either way
      // the popup must show a hadith row with a Sunnah.com link and must
      // never show a "confirmed" verdict.
      const page = await browser.newPage();
      await page.goto(`chrome-extension://${extensionId}/popup.html`, { waitUntil: 'networkidle0' });
      const toggle = await page.$eval('#hadith-online', el => el.checked);
      ok('popup: the online hadith check is on by default', toggle === true);
      await page.type('#input', 'This is in Sahih al-Bukhari 1.');
      await page.click('#check');
      await page.waitForSelector('.hadith-row', { timeout: 15000 }).catch(() => null);
      const rowText = await page.$eval('#results', el => el.textContent);
      const href = await page.$eval('#results .hadith-row a', a => a.href).catch(() => null);
      ok('popup: a hadith row with a Sunnah.com link', href === 'https://sunnah.com/bukhari:1', `${href} | ${rowText}`);
      ok('popup: verdict is found or a plain "unavailable", never "confirmed"', /REFERENCE (FOUND|CHECK UNAVAILABLE)/.test(rowText) && !/confirmed/i.test(rowText), rowText);

      await page.click('#hadith-online');
      await wait(200);
      await page.click('#check');
      await page.waitForSelector('.hadith-row', { timeout: 5000 }).catch(() => null);
      const offText = await page.$eval('#results', el => el.textContent);
      ok('popup: switched off, the reference is not checked and says so', /NOT CHECKED \(ONLINE CHECK OFF\)/.test(offText), offText);
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'popup-hadith.png'), fullPage: true });
      await page.click('#hadith-online'); // leave the default on
      await page.close();
    }

    // -------------------------------------------------------------------
    // 18. Quote, then source, in real page layouts; never across blocks.
    // -------------------------------------------------------------------
    console.log('\n[18] Quote, then source: same line, <br> next line, list items, table rows, quote footers; paragraphs never pair');
    {
      // Real words are Sunnah.com's own English for each hadith (recorded in
      // test/fixtures/sunnah-refs.json); the "dates on Friday" saying is made up.
      const FAKE = 'Whoever eats dates on Friday will enter paradise without reckoning.';
      const QR = 'Search for the Night of Qadr in the odd nights of the last ten days of Ramadan.';
      const B1 = 'The reward of deeds depends upon the intentions and every person will get the reward';
      const M223 = 'Cleanliness is half of faith, and praise fills the scale.';
      const html = `<!doctype html><html><body>
        <p id="same">The Prophet said: "${FAKE}" Sahih al-Bukhari 1</p>
        <p id="br">"${FAKE}"<br>- Sahih al-Bukhari 1</p>
        <ul id="list"><li>"${QR}" - Sahih al-Bukhari 2017</li><li>"${FAKE}" - Sahih al-Bukhari 1</li></ul>
        <div id="blocks"><p>Intentions are discussed in Sahih al-Bukhari 1.</p><p>"${FAKE}" is a popular saying with no source.</p></div>
        <div id="nextp"><p>"${FAKE}"</p><p>Sahih al-Bukhari 1</p></div>
        <ul id="brlist"><li>(Sahih al-Bukhari 1) "${B1}"</li><li>(Sahih Muslim 223) "${M223}"</li></ul>
        <table id="row"><tr>
          <td>"${FAKE}"</td>
          <td>Sahih al-Bukhari 1</td>
        </tr>
        <tr>
          <td>"${QR}"</td>
          <td>Sahih al-Bukhari 2017</td>
        </tr></table>
        <blockquote id="bq">"${FAKE}"<footer>- Sahih al-Bukhari 1</footer></blockquote>
        <figure id="fig"><blockquote>"${FAKE}"</blockquote><figcaption>\u2014 Sahih al-Bukhari 1</figcaption></figure>
      </body></html>`;
      const page = await newHadithPage(browser, html);
      const texts = async (sel) => (await getBadges(page, sel)).map(b => b.text).join(' ');
      ok('quote then source on the same line, no brackets: made-up words get !', await texts('#same') === '!', await texts('#same'));
      ok('quote then source on the next line (<br>, dash): made-up words get !', await texts('#br') === '!', await texts('#br'));
      ok('list of quote-then-source items: each checked against its own source', await texts('#list') === '✓ !', await texts('#list'));
      ok('a quote in the next paragraph is never checked against the citation above it', await texts('#blocks') === '✓', await texts('#blocks'));
      ok('a source in the next paragraph is never paired with the quote above it', await texts('#nextp') === '✓', await texts('#nextp'));
      ok('two list items with a bracketed source before each quote: each keeps its own quote', await texts('#brlist') === '✓ ✓', await texts('#brlist'));
      ok('table rows: a quote is checked against the source in the next cell, never the next row', await texts('#row') === '! ✓', await texts('#row'));
      ok('blockquote with its own footer: made-up words get !', await texts('#bq') === '!', await texts('#bq'));
      ok('figure with a figcaption: made-up words get !', await texts('#fig') === '!', await texts('#fig'));
      await page.close();
    }
    {
      // The right-click panel: the browser passes the selected text with its
      // line breaks removed, so the two paragraphs below would run together.
      // The panel reads the page's own selection, which keeps them apart.
      const FAKE = 'Whoever eats dates on Friday will enter paradise without reckoning.';
      const page = await browser.newPage();
      await page.setContent(`<!doctype html><html><body><div id="sel"><p>Intentions are discussed in Sahih al-Bukhari 1.</p><p>"${FAKE}" is a popular saying with no source.</p></div></body></html>`);
      await installLookup(page, 'up');
      for (const f of ['quran-data.js', 'checker.js', 'hadith-data.js', 'hadith-checker.js', 'hadith-view.js', 'inject-selection.js']) {
        await page.addScriptTag({ path: path.join(EXT_DIR, f) });
      }
      await page.evaluate(() => {
        const range = document.createRange();
        range.selectNodeContents(document.getElementById('sel'));
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
      });
      await page.evaluate((t) => window.__groundTruthShowSelectionResult(t), `Intentions are discussed in Sahih al-Bukhari 1."${FAKE}" is a popular saying with no source.`);
      await wait(400);
      const panelText = await page.$eval('#ground-truth-selection-panel', el => el.textContent);
      ok('right-click panel: a quote in the next selected paragraph is never checked against the citation above it',
        /REFERENCE FOUND/.test(panelText) && !/WORDS NOT IN THIS HADITH/.test(panelText), panelText);
      await page.close();
    }
  } finally {
    await browser.close();
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  console.log(`Screenshots written to: ${SCREENSHOT_DIR}`);
  if (failures.length) {
    console.log('\nFAILURES:');
    failures.forEach(f => console.log('  -', f));
    process.exit(1);
  }
}

main().catch(e => { console.error('e2e harness crashed:', e); process.exit(1); });
