// Shared by the inline badges (content.js), the right-click panel
// (inject-selection.js) and the toolbar popup (popup.js): how a hadith
// result looks, and how a reference reaches Ground Truth's lookup service.
// The verdicts and their wording come from hadith-checker.js; this file
// only renders them.
//
// Privacy, in one place: the only thing that ever leaves the browser is the
// list of Sunnah.com references the engine asks for (for example
// ["bukhari:1", "muslim:809 a"]), sent to the background script, which asks
// the lookup service. Never page text, never a quote. Quote comparison
// happens here, in the browser, against the text the lookup returns.

window.GroundTruthHadithView = window.GroundTruthHadithView || (() => {
  const SETTING_KEY = 'hadithOnlineCheck';
  const OFF_REASON = 'the online hadith reference check is switched off in Ground Truth\'s popup.';
  const COLORS = { ok: '#3F6B52', problem: '#A85138', unknown: '#7A7468' };

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function hasRuntime() {
    return typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.sendMessage === 'function' && !!chrome.runtime.id;
  }

  // On by default. Resolves true when storage is not available (for
  // example in tests), because "on" is the default the user agreed to.
  function getOnlineSetting() {
    return new Promise(resolve => {
      try {
        if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) return resolve(true);
        chrome.storage.local.get({ [SETTING_KEY]: true }, items => {
          resolve(chrome.runtime && chrome.runtime.lastError ? true : items[SETTING_KEY] !== false);
        });
      } catch (e) { resolve(true); }
    });
  }

  function setOnlineSetting(on) {
    return new Promise(resolve => {
      try { chrome.storage.local.set({ [SETTING_KEY]: !!on }, () => resolve()); } catch (e) { resolve(); }
    });
  }

  // Asks the background script to look the references up. Rejects (and the
  // engine reports "reference check unavailable") when there is no
  // extension runtime, the background script fails, or the service is down.
  function lookup(refs) {
    return new Promise((resolve, reject) => {
      if (typeof window.__groundTruthHadithLookup === 'function') {
        // Test hook: e2e tests stand in for the lookup service here.
        Promise.resolve(window.__groundTruthHadithLookup(refs)).then(resolve, reject);
        return;
      }
      if (!hasRuntime()) return reject(new Error('the lookup service is not reachable from this page.'));
      try {
        chrome.runtime.sendMessage({ type: 'ground-truth-hadith-lookup', refs }, response => {
          const lastError = chrome.runtime.lastError;
          if (lastError) return reject(new Error('the lookup service could not be reached.'));
          if (!response || response.error) return reject(new Error((response && response.error) || 'the lookup service could not be reached.'));
          resolve({ data: response.data || [], missing: response.missing || [] });
        });
      } catch (e) {
        reject(new Error('the lookup service could not be reached.'));
      }
    });
  }

  // Full check of a piece of text (popup, right-click panel).
  async function check(text) {
    const H = window.GroundTruthHadithChecker;
    const online = await getOnlineSetting();
    return H.checkHadithText(text, online ? { lookup } : { offReason: OFF_REASON });
  }

  function shorten(s, n) {
    return s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s;
  }

  // theme 'dark' for the tooltip and the right-click panel, 'light' for the
  // popup's cream background.
  function renderHtml(r, theme) {
    const H = window.GroundTruthHadithChecker;
    const d = H.describeHadithResult(r);
    const light = theme === 'light';
    const muted = light ? '#6B6B6B' : '#AAA';
    const faint = light ? '#999' : '#777';
    const linkColor = light ? '#3F6B52' : '#8FBFA3';
    const color = COLORS[r.verdict] || COLORS.unknown;
    const title = r.collectionTitle + ' ' + (r.reference && r.reference.hadithNumber ? r.reference.hadithNumber : r.number + (r.subLetter || ''));
    const parts = [];
    parts.push(`<div style="display:flex; justify-content:space-between; gap:8px; align-items:center;">
      <span style="font-weight:600;">${esc(title)}</span>
      <span style="background:${color}; color:white; border-radius:6px; padding:2px 6px; font-size:10px; white-space:nowrap;">${esc(d.badge + ' ' + d.label)}</span>
    </div>`);
    for (const line of d.lines) parts.push(`<div style="color:${muted}; margin-top:4px; font-size:11px; line-height:1.45;">${esc(line)}</div>`);
    const q = r.quote;
    if (q && q.sourceText && (q.verdict === 'worded_differently' || q.verdict === 'not_in_hadith') && q.language === 'en') {
      parts.push(`<details style="margin-top:6px;"><summary style="cursor:pointer; color:${linkColor}; font-size:11px;">Compare with Sunnah.com's English</summary>
        <div style="font-size:11px; line-height:1.5; margin-top:4px; padding:6px; background:${light ? '#F5F1EB' : '#0000002a'}; border-radius:6px;">${esc(shorten(q.sourceText, 500))}</div></details>`);
    }
    if (q && q.wordDiff && q.verdict !== 'matches' && window.GroundTruthChecker && window.GroundTruthChecker.renderWordDiffHtml) {
      parts.push(`<details style="margin-top:6px;"><summary style="cursor:pointer; color:${linkColor}; font-size:11px;">Why? See what differs</summary>
        <div dir="rtl" style="font-size:15px; line-height:1.9; margin-top:6px; padding:6px; background:${light ? '#F5F1EB' : '#0000002a'}; border-radius:6px;">${window.GroundTruthChecker.renderWordDiffHtml(q.wordDiff, light ? 'light' : undefined)}</div>
        <div style="font-size:10px; color:${faint}; margin-top:4px;">struck-through: in Sunnah.com's text, missing from the quote. underlined: in the quote, not in Sunnah.com's text.</div></details>`);
    }
    parts.push(`<div style="margin-top:6px; font-size:11px;"><a href="${esc(d.link)}" target="_blank" rel="noopener noreferrer" style="color:${linkColor};">${esc(d.linkLabel)}</a></div>`);
    if (r.reference && r.reference.status === 'found') parts.push(`<div style="color:${faint}; font-size:9px; margin-top:2px;">source: Sunnah.com</div>`);
    return parts.join('');
  }

  // Turns renderHtml's output (every dynamic value already escaped) into
  // nodes. DOMParser never runs scripts, and keeps markup out of
  // innerHTML/outerHTML assignments.
  function toNodes(html) {
    return [...new DOMParser().parseFromString('<body>' + html + '</body>', 'text/html').body.childNodes];
  }
  function fill(el, html) { el.replaceChildren(...toNodes(html)); }
  function replaceWithHtml(el, html) { el.replaceWith(...toNodes(html)); }

  return { SETTING_KEY, OFF_REASON, COLORS, esc, getOnlineSetting, setOnlineSetting, lookup, check, renderHtml, fill, replaceWithHtml };
})();
