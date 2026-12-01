// True automatic mode: walks the page's actual text nodes (generically, not
// tied to any site's specific DOM structure), finds Quran citations, and
// splices a small inline [?] marker directly next to each one in the live
// text. Hover or tap it to see the result. No copy-paste, no clicking a
// corner panel to discover something was found.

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
    tooltip.addEventListener('mouseleave', () => { if (!pinned) hideTooltip(); });
    return tooltip;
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
    t.style.display = 'block';
    const rect = t.getBoundingClientRect();
    let left = x, top = y + 18;
    if (left + rect.width > window.innerWidth - 10) left = window.innerWidth - rect.width - 10;
    if (top + rect.height > window.innerHeight - 10) top = y - rect.height - 10;
    t.style.left = Math.max(10, left) + 'px';
    t.style.top = Math.max(10, top) + 'px';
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
    badge.addEventListener('mouseleave', () => { if (!pinned) setTimeout(() => { if (!pinned) hideTooltip(); }, 150); });
    badge.addEventListener('click', (e) => {
      e.preventDefault(); e.stopPropagation();
      pinned = true;
      renderTooltip(result, e.clientX, e.clientY);
    });
    return badge;
  }

  function walkTextNodes(root) {
    const badges = [];
    let full = '';
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (node.nodeType === Node.ELEMENT_NODE) {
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
    let node;
    while ((node = walker.nextNode())) {
      const len = node.nodeValue.length;
      map.push({ node, start: full.length, end: full.length + len });
      full += node.nodeValue;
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
    if (!window.QURAN_DATA || !document.body) return;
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
