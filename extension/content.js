// True automatic mode: walks the page's actual text nodes (generically, not
// tied to any site's specific DOM structure), finds Quran and hadith
// citations, and splices a small inline marker directly next to each one in
// the live text. Hover or tap it to see the result. No copy-paste, no
// clicking a corner panel to discover something was found.
//
// Quran citations are checked entirely in the browser. Hadith references
// are checked on Sunnah.com through Ground Truth's lookup service: only the
// reference (for example "bukhari:1") is sent, via the background script,
// and only while the popup's online check is on (the default). The quoted
// words are compared here, in the browser, never sent.

(function () {
  // Unconditional, before the injection guard: proves this script actually
  // ran on this page at all, independent of whether citation detection or
  // badge insertion works. Check the PAGE's own DevTools console for this,
  // not the extension's service worker console - content scripts log there.
  console.log('[GROUND TRUTH] content.js executing', { href: location.href, time: new Date().toISOString() });

  if (window.__groundTruthInjected) return;
  window.__groundTruthInjected = true;

  console.log('[GROUND TRUTH] dependencies present?', {
    quranData: !!window.QURAN_DATA,
    checker: !!window.GroundTruthChecker,
    hadithChecker: !!window.GroundTruthHadithChecker,
  });

  const EXCLUDE_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA', 'INPUT']);
  const EXCLUDE_CLASS = 'ground-truth-ui';

  let tooltip = null;
  let pinned = false;

  function ensureTooltip() {
    if (tooltip) return tooltip;
    tooltip = document.createElement('div');
    tooltip.className = EXCLUDE_CLASS;
    tooltip.style.cssText = `
      position: fixed; z-index: 2147483647; display: none;
      background:#1A1A1A; color:#FAF9F6; border-radius:12px; padding:12px 14px;
      box-shadow:0 4px 20px rgba(0,0,0,0.35); font-family:-apple-system,system-ui,sans-serif;
      font-size:12px; max-width:320px; pointer-events:auto;
    `;
    document.documentElement.appendChild(tooltip);
    // Moving the pointer from a badge onto the tooltip (to click its
    // Sunnah.com link, say) must not let the badge's hide timer close it.
    tooltip.addEventListener('mouseenter', () => { overTooltip = true; });
    tooltip.addEventListener('mouseleave', () => { overTooltip = false; if (!pinned) hideTooltip(); });
    return tooltip;
  }

  let overTooltip = false;

  function positionTooltip(t, x, y) {
    t.style.display = 'block';
    const rect = t.getBoundingClientRect();
    let left = x, top = y + 18;
    if (left + rect.width > window.innerWidth - 10) left = window.innerWidth - rect.width - 10;
    if (top + rect.height > window.innerHeight - 10) top = y - rect.height - 10;
    t.style.left = Math.max(10, left) + 'px';
    t.style.top = Math.max(10, top) + 'px';
  }

  function hideTooltip() { if (tooltip) tooltip.style.display = 'none'; pinned = false; }

  function renderTooltip(result, x, y) {
    const esc = window.GroundTruthChecker.escapeHtml;
    const t = ensureTooltip();
    const color = !result.valid ? '#E8927A' : result.nameNumberMismatch ? '#E0C070' : (result.arabicCheck && result.arabicCheck.verdict === 'mismatch') ? '#E8927A' : (result.arabicCheck && result.arabicCheck.verdict === 'partial') ? '#E0C070' : '#8FBFA3';
    const label = !result.valid ? 'INVALID REFERENCE' : result.nameNumberMismatch ? 'NAME/NUMBER MISMATCH' : result.arabicCheck ? (result.arabicCheck.verdict === 'exact' ? 'ARABIC MATCHES' : result.arabicCheck.verdict === 'partial' ? 'PARTIAL MATCH' : 'ARABIC MISMATCH') : 'REFERENCE VALID';
    const mismatchBlock = result.nameNumberMismatch
      ? `<div style="color:#E0C070; margin-top:6px; font-size:11px;">${esc(result.nameNumberMismatch.detail)}</div>`
      : '';
    const whyBlock = (result.arabicCheck && result.arabicCheck.wordDiff)
      ? `<details style="margin-top:8px;">
           <summary style="cursor:pointer; color:#8FBFA3; font-size:11px;">Why? See what differs</summary>
           <div dir="rtl" style="font-size:15px; line-height:1.9; margin-top:6px; padding:8px; background:#0000002a; border-radius:8px;">${window.GroundTruthChecker.renderWordDiffHtml(result.arabicCheck.wordDiff)}</div>
           <div style="font-size:10px; color:#777; margin-top:4px;">struck-through: in the real ayah, missing from the quote. underlined: in the quote, not in the real ayah.</div>
         </details>`
      : '';
    t.innerHTML = !result.valid
      ? `<div style="color:${color}; font-weight:600; margin-bottom:4px;">${label}</div><div style="color:#CCC;">${esc(result.reason)}</div>`
      : `<div style="color:${color}; font-weight:600; margin-bottom:4px;">${label}</div>
         <div style="color:#999; margin-bottom:2px;">${esc(result.surah.translit)}, ayah ${result.ayah} of ${result.surah.count}</div>
         <div style="color:#666; font-size:10px; margin-bottom:6px;">source: ${esc(result.source)}</div>
         <div dir="rtl" style="font-size:15px; line-height:1.7;">${esc(result.canonicalText)}</div>
         ${result.arabicCheck ? `<div style="color:#999; margin-top:6px; font-size:11px;">${esc(result.arabicCheck.detail)}</div>` : `<div style="color:#777; margin-top:6px; font-size:11px;">Only an English paraphrase was found nearby, not compared automatically, no translation is canonical.</div>`}
         ${mismatchBlock}
         ${whyBlock}`;
    positionTooltip(t, x, y);
  }

  function makeBadge(result, key) {
    const badge = document.createElement('span');
    badge.className = 'ground-truth-inline-badge ' + EXCLUDE_CLASS;
    badge.dataset.groundTruthKey = key;
    const ok = result.valid && !result.nameNumberMismatch && (!result.arabicCheck || result.arabicCheck.verdict === 'exact');
    const warn = result.valid && result.nameNumberMismatch;
    badge.textContent = ok ? '✓' : warn ? '!' : '?';
    badge.style.cssText = `
      display:inline-flex; align-items:center; justify-content:center;
      width:15px; height:15px; border-radius:50%; margin:0 2px; cursor:pointer;
      font-size:10px; font-weight:700; line-height:1; vertical-align:super;
      background:${ok ? '#3F6B52' : warn ? '#B08900' : '#A85138'}; color:white; user-select:none;
    `;
    badge.title = 'Ground Truth';
    badge.addEventListener('mouseenter', (e) => renderTooltip(result, e.clientX, e.clientY));
    badge.addEventListener('mouseleave', () => { if (!pinned) setTimeout(() => { if (!pinned && !overTooltip) hideTooltip(); }, 150); });
    badge.addEventListener('click', (e) => {
      e.preventDefault(); e.stopPropagation();
      pinned = true;
      renderTooltip(result, e.clientX, e.clientY);
    });
    return badge;
  }

  // ---------------------------------------------------------------------
  // Hadith badges
  // ---------------------------------------------------------------------

  function renderHadithTooltip(result, x, y) {
    const t = ensureTooltip();
    window.GroundTruthHadithView.fill(t, window.GroundTruthHadithView.renderHtml(result, 'dark'));
    positionTooltip(t, x, y);
  }

  function makeHadithBadge(result, key, stateKey) {
    const d = window.GroundTruthHadithChecker.describeHadithResult(result);
    const badge = document.createElement('span');
    badge.className = 'ground-truth-inline-badge ground-truth-hadith-badge ' + EXCLUDE_CLASS;
    badge.dataset.groundTruthKey = key;
    badge.dataset.groundTruthState = stateKey;
    badge.textContent = d.badge;
    const bg = window.GroundTruthHadithView.COLORS[result.verdict] || window.GroundTruthHadithView.COLORS.unknown;
    badge.style.cssText = `
      display:inline-flex; align-items:center; justify-content:center;
      width:15px; height:15px; border-radius:50%; margin:0 2px; cursor:pointer;
      font-size:10px; font-weight:700; line-height:1; vertical-align:super;
      background:${bg}; color:white; user-select:none;
    `;
    badge.title = 'Ground Truth: ' + d.label.toLowerCase();
    badge.addEventListener('mouseenter', (e) => renderHadithTooltip(result, e.clientX, e.clientY));
    badge.addEventListener('mouseleave', () => { if (!pinned) setTimeout(() => { if (!pinned && !overTooltip) hideTooltip(); }, 150); });
    badge.addEventListener('click', (e) => {
      e.preventDefault(); e.stopPropagation();
      pinned = true;
      renderHadithTooltip(result, e.clientX, e.clientY);
    });
    return badge;
  }

  // What the lookup service said, per reference, for the life of the page:
  // ref -> { record } or { missing: true }. Each reference is asked for once.
  // A reference the service answered neither way waits in hadithUnanswered
  // until its own retry time; a lookup that fails outright holds back every
  // request until hadithRetryAt.
  const hadithAnswers = new Map();
  const hadithUnanswered = new Map(); // ref -> when it may be asked again
  const hadithPending = new Set();
  let hadithLookupError = null; // set when the last lookup failed
  let hadithRetryAt = 0; // after a failure, wait before asking again
  let hadithOnline = true;
  const HADITH_RETRY_MS = 5 * 60 * 1000;

  if (window.GroundTruthHadithView) {
    window.GroundTruthHadithView.getOnlineSetting().then(on => { hadithOnline = on; scheduleAnnotate(); });
    try {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area === 'local' && changes[window.GroundTruthHadithView.SETTING_KEY]) {
          hadithOnline = changes[window.GroundTruthHadithView.SETTING_KEY].newValue !== false;
          hadithRetryAt = 0;
          hadithUnanswered.clear();
          scheduleAnnotate();
        }
      });
    } catch (e) { /* no extension storage on this page (tests): the default stays on */ }
  }

  function requestHadithRefs(refs) {
    const H = window.GroundTruthHadithChecker;
    refs.forEach(r => hadithPending.add(r));
    const chunks = [];
    for (let i = 0; i < refs.length; i += H.MAX_REFS_PER_LOOKUP) chunks.push(refs.slice(i, i + H.MAX_REFS_PER_LOOKUP));
    Promise.all(chunks.map(chunk => window.GroundTruthHadithView.lookup(chunk).then(res => {
      for (const rec of res.data) hadithAnswers.set(rec.collection + ':' + rec.hadithNumber, { record: rec });
      for (const ref of res.missing) hadithAnswers.set(ref, { missing: true });
      const retryAt = Date.now() + HADITH_RETRY_MS;
      for (const r of chunk) if (!hadithAnswers.has(r)) hadithUnanswered.set(r, retryAt);
    }, e => {
      hadithLookupError = e && e.message ? e.message : 'the lookup failed.';
      hadithRetryAt = Date.now() + HADITH_RETRY_MS;
    }))).then(() => {
      refs.forEach(r => hadithPending.delete(r));
      scheduleAnnotate();
    });
  }

  function hadithLookupState() {
    if (!hadithOnline) return { status: 'off', reason: window.GroundTruthHadithView.OFF_REASON };
    const records = new Map(), missing = new Set();
    for (const [ref, a] of hadithAnswers) {
      if (a.missing) missing.add(ref);
      else records.set(ref, a.record);
    }
    return { status: 'ok', records, missing };
  }

  function annotateHadith() {
    const H = window.GroundTruthHadithChecker;
    if (!H || !window.HADITH_COLLECTIONS || !window.GroundTruthHadithView || !document.body) return;
    const { map, full, badges } = walkTextNodes(document.body);
    if (full.length > 200000) return;
    const citations = H.findHadithCitations(full);
    if (!citations.length) return;

    if (hadithOnline) {
      const now = Date.now();
      const needed = [...new Set(citations.flatMap(H.referenceCandidates))].filter(r => !hadithAnswers.has(r) && !hadithPending.has(r) && !(hadithUnanswered.get(r) > now));
      if (needed.length && now >= hadithRetryAt) {
        hadithLookupError = null;
        requestHadithRefs(needed);
      }
    }
    const state = hadithLookupState();

    for (let i = citations.length - 1; i >= 0; i--) {
      const c = citations[i];
      const refs = H.referenceCandidates(c);
      // Still waiting for the lookup: badge it once the answer is in.
      if (state.status === 'ok' && refs.some(r => hadithPending.has(r))) continue;
      let cState = state;
      if (state.status === 'ok' && refs.some(r => !hadithAnswers.has(r) && !hadithUnanswered.has(r))) {
        cState = { status: 'unavailable', reason: hadithLookupError || 'the lookup service could not be reached.' };
      }
      const result = H.buildHadithResult(c, full, cState);
      const stateKey = result.reference.status + ':' + result.verdict + ':' + (result.quote ? result.quote.verdict : '');
      const target = findNodeForOffset(map, c.end);
      if (!target) continue;
      const citationId = 'h:' + c.collectionId + ':' + c.number + (c.subLetter || '');
      const existing = badges.find(b => b.offset === c.end && b.node.dataset.groundTruthCitation === citationId);
      if (existing) {
        // Same citation already badged. Replace it only if its verdict has
        // changed (for example the lookup service came back after a
        // failure, or the online check was switched off).
        if (existing.node.dataset.groundTruthState === stateKey) continue;
        const fresh = makeHadithBadge(result, existing.node.dataset.groundTruthKey, stateKey);
        fresh.dataset.groundTruthCitation = citationId;
        try { existing.node.replaceWith(fresh); existing.node = fresh; } catch (e) { /* detached by a re-render */ }
        continue;
      }
      try {
        const afterNode = target.node.splitText(target.localOffset);
        const badge = makeHadithBadge(result, citationId + ':' + target.localOffset, stateKey);
        badge.dataset.groundTruthCitation = citationId;
        target.node.parentNode.insertBefore(badge, afterNode);
        badges.push({ node: badge, offset: c.end });
      } catch (e) { /* node may have been detached by the page's own re-render mid-pass, skip */ }
    }
  }

  // Elements that start a new block of text on the page. The page text is
  // built from text nodes; between two blocks (paragraphs, list items, chat
  // messages) it gets a blank line, and a <br> inside a block becomes one
  // line break. The hadith check never pairs a quote with a citation across
  // a blank line, so a quote in one paragraph is never checked against a
  // citation at the end of the paragraph before it, while "quote, then the
  // source on the next line" inside one block still works. The cells of one
  // table row, and a quote with its own FOOTER or FIGCAPTION, are one unit:
  // between them the page text gets one line break, not a blank line.
  // Whitespace-only text between blocks is not shown by the browser, so it
  // starts no block and its line breaks are written as spaces (same length,
  // so every offset into the page text stays the same).
  const BLOCK_TAGS = new Set(['P', 'DIV', 'LI', 'UL', 'OL', 'DL', 'DT', 'DD', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
    'BLOCKQUOTE', 'PRE', 'TABLE', 'THEAD', 'TBODY', 'TFOOT', 'TR', 'TD', 'TH', 'SECTION', 'ARTICLE', 'HEADER',
    'FOOTER', 'MAIN', 'ASIDE', 'NAV', 'FIGURE', 'FIGCAPTION', 'HR', 'ADDRESS', 'DETAILS', 'SUMMARY', 'FORM', 'FIELDSET']);
  function blockOf(node, root) {
    let el = node.parentElement;
    while (el && el !== root && !BLOCK_TAGS.has(el.tagName)) el = el.parentElement;
    return el || root;
  }
  function rowOf(el, root) {
    for (; el && el !== root; el = el.parentElement) if (el.tagName === 'TR') return el;
    return null;
  }
  function oneUnit(prev, block, root) {
    const row = rowOf(block, root);
    if (row && row === rowOf(prev, root)) return true;
    const owner = block.parentElement;
    return (block.tagName === 'FOOTER' || block.tagName === 'FIGCAPTION') && !!owner &&
      (owner.tagName === 'BLOCKQUOTE' || owner.tagName === 'FIGURE') && owner.contains(prev);
  }

  function walkTextNodes(root) {
    const badges = [];
    let full = '';
    let pendingBreak = false;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (node.nodeType === Node.ELEMENT_NODE) {
          if (node.tagName === 'BR') { pendingBreak = true; return NodeFilter.FILTER_SKIP; }
          if (EXCLUDE_TAGS.has(node.tagName)) return NodeFilter.FILTER_REJECT;
          if (node.classList?.contains(EXCLUDE_CLASS)) {
            // Record the badge's position in the page text before skipping its
            // own UI text. This remains stable if the host page inserts a
            // wrapper or another node between the citation and its badge.
            if (node.classList.contains('ground-truth-inline-badge')) {
              badges.push({ node, offset: full.length });
            }
            return NodeFilter.FILTER_REJECT;
          }
          return NodeFilter.FILTER_SKIP;
        }
        // Accept ANY non-empty text node, including whitespace-only ones. A
        // splitText() from a prior annotate() pass can leave a whitespace-
        // only fragment behind (e.g. a lone space); excluding it here would
        // silently shorten the reconstructed `full` string on the NEXT pass
        // relative to this one, drifting every absolute offset after it.
        // (The dedup key itself is anchored to a node-local offset - see
        // annotate() - so this kind of drift can no longer duplicate a
        // badge, but it would still desync `full` from the live DOM and
        // corrupt offset-based matching for citations further along.)
        return node.nodeValue ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
      }
    });
    const map = [];
    let node, prevBlock = null;
    while ((node = walker.nextNode())) {
      const blank = !/\S/.test(node.nodeValue);
      if (!blank) {
        const block = blockOf(node, root);
        if (prevBlock && block !== prevBlock) full += oneUnit(prevBlock, block, root) ? '\n' : '\n\n';
        else if (pendingBreak) full += '\n';
        pendingBreak = false;
        prevBlock = block;
      }
      const len = node.nodeValue.length;
      map.push({ node, start: full.length, end: full.length + len });
      full += blank ? node.nodeValue.replace(/[\r\n]/g, ' ') : node.nodeValue;
    }
    return { map, full, badges };
  }

  function findNodeForOffset(map, offset) {
    for (const entry of map) {
      if (offset > entry.start && offset <= entry.end) return { node: entry.node, localOffset: offset - entry.start };
    }
    return null;
  }

  // Only treat a position as already annotated if a badge for THIS SPECIFIC
  // citation (same surah, ayah, and text offset) is already present. Checking
  // the text position instead of only node.nextSibling matters because host
  // pages can insert wrappers or other inline nodes around existing content.
  // Multiple distinct citations remain independent because their page-text
  // offsets differ, even when they share a text node or have identical refs.
  function alreadyBadged(badges, offset, citationId) {
    return badges.some(({ node, offset: badgeOffset }) => {
      const badgeCitationId = node.dataset.groundTruthCitation || (node.dataset.groundTruthKey || '').split(':').slice(0, 2).join(':');
      return badgeOffset === offset && badgeCitationId === citationId;
    });
  }

  function annotate() {
    annotateQuran();
    annotateHadith();
  }

  function annotateQuran() {
    if (!window.QURAN_DATA || !window.GroundTruthChecker || !document.body) return;
    const { map, full, badges } = walkTextNodes(document.body);
    if (full.length > 200000) return; // guard against pathological pages
    const results = window.GroundTruthChecker.checkText(full);
    // Process from the end of the text backward: splitting a node for one match
    // shortens/replaces it, which would invalidate the stale start/end offsets
    // of any match still to come if processed in forward order. Working
    // backward means every remaining offset is still ahead of any edit made
    // so far, so the original map stays valid for the rest of the pass.
    for (let i = results.length - 1; i >= 0; i--) {
      const r = results[i];
      const target = findNodeForOffset(map, r.end);
      if (!target) continue;
      // Keep the debug key anchored to target.localOffset so it remains stable
      // when unrelated content earlier in the page grows. The actual dedup
      // check uses r.end, the citation's current offset in the page text, so
      // it still works when the host page replaces or reshapes the text node.
      // Distinct citations in one pass retain distinct local offsets in this
      // key, while the citation id and page-text offset identify the rendered
      // occurrence for deduplication.
      const citationId = r.surahId + ':' + r.ayah;
      const key = citationId + ':' + target.localOffset;
      if (alreadyBadged(badges, r.end, citationId)) continue;
      try {
        const afterNode = target.node.splitText(target.localOffset);
        const badge = makeBadge(r, key);
        badge.dataset.groundTruthCitation = citationId;
        target.node.parentNode.insertBefore(badge, afterNode);
        badges.push({ node: badge, offset: r.end });
      } catch (e) { /* node may have been detached by the page's own re-render mid-pass, skip */ }
    }
  }

  document.addEventListener('click', (e) => {
    if (!tooltip || tooltip.contains(e.target) || (e.target.classList && e.target.classList.contains('ground-truth-inline-badge'))) return;
    hideTooltip();
  });

  let debounceTimer = null;
  function scheduleAnnotate() {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(annotate, 900);
  }

  const observer = new MutationObserver(scheduleAnnotate);
  observer.observe(document.body || document.documentElement, { childList: true, subtree: true, characterData: true });

  scheduleAnnotate();
})();
