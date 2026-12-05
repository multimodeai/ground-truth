// Hadith citation engine. Deliberately separate from checker.js (the Quran
// engine) - not a refactor of it, a sibling built the same way, so hadith
// checking can be loaded, tested, and switched on/off entirely independently
// of the shipped Quran path. Nothing in checker.js is modified or depended on
// by this file.
//
// Depends on window.HADITH_COLLECTIONS being loaded first (see
// hadith-data.js), exactly the way checker.js depends on window.QURAN_DATA.
//
// One engine, three callers: the browser extension (content script,
// right-click panel, popup), the command-line checker and the MCP server all
// call the functions below. None of them reimplements a verdict.
//
// ---------------------------------------------------------------------------
// HOW A HADITH CITATION IS CHECKED
//
// 1. Detection (findHadithCitations): regexes find "Sahih al-Bukhari 1234",
//    "Muslim 809a", "Tirmidhi, Hadith no. 3956" and so on, and extract the
//    collection, number, lettered sub-number and narrator.
//
// 2. Reference check (Sunnah.com): the engine turns each citation into
//    Sunnah.com references ("bukhari:1234"; "muslim:809 a" for "809a") and
//    asks a LOOKUP function the caller supplies for those references only.
//    The engine never fetches Sunnah.com itself and never holds an API key:
//      - the extension's lookup asks Ground Truth's own lookup service,
//        sending only the reference;
//      - the CLI and MCP server use the same service by default, or the
//        user's own Sunnah.com key (see mcp-server/lookup.js).
//    If no lookup is available, or it fails, the result says so plainly
//    ("reference check unavailable") and still carries the Sunnah.com link,
//    so the reader can check by hand. Never a guessed verdict.
//
// 3. Quote check (against THAT hadith): if the AI quoted the hadith's words
//    nearby, the quote is compared with the text Sunnah.com holds for the
//    cited hadith - not with whatever a search returns. Arabic is compared
//    word by word after removing diacritics. English is one translation
//    among several, so a partial overlap is reported as "worded
//    differently, compare", never as an error.
//
// 4. HadeethEnc hint (optional, CLI and MCP only): when the quote does not
//    match the cited hadith, or the reference could not be checked, the
//    quote can be searched in HadeethEnc's public encyclopedia to suggest
//    where the words may come from. That is a HINT and is labelled as one:
//    resembling some hadith in HadeethEnc is never reported as confirming
//    the citation. (An earlier version did report "confirmed" here, and
//    confirmed quotes against unrelated hadiths; see the regression tests.)
//    The extension never uses it, because it would send the quoted page text.
//
// GRADES: Sunnah.com lists grades by named scholars (Darussalam, al-Albani,
// ...) for collections outside Bukhari and Muslim. They are passed through
// only with the grader's name and in the grader's own words, e.g.
// "Grade (Darussalam): Chain is Da'if Jaddan (very weak)". In Bukhari and
// Muslim, where Sunnah.com gives "Sahih" with no grader, the collection is
// named as the source: "Grade: Sahih (al-Bukhari's own collection)". Any
// other grade with no named grader is not shown. Ground Truth never grades
// a hadith itself, and no verdict below depends on a grade.
// ---------------------------------------------------------------------------

window.GroundTruthHadithChecker = window.GroundTruthHadithChecker || (() => {
  let COLLECTIONS = null;
  let VARIANT_TO_COLLECTION = {};
  let COLLECTION_BY_ID = {};
  let volumeRe, bookHadithRe, keywordNumberRe, bareNumberRe, bareNameRe, narratorRe;

  const SUNNAH_SOURCE = 'Sunnah.com';
  const SUNNAH_BASE = 'https://sunnah.com/';
  // Ground Truth's lookup service accepts at most this many references per
  // request. The engine batches to the same size whatever lookup it is
  // handed.
  const MAX_REFS_PER_LOOKUP = 20;

  function esc(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

  function init() {
    if (COLLECTIONS) return;
    COLLECTIONS = window.HADITH_COLLECTIONS;
    const flat = [], bare = [];
    COLLECTIONS.forEach(c => {
      COLLECTION_BY_ID[c.id] = c;
      c.variants.forEach(v => {
        VARIANT_TO_COLLECTION[v.toLowerCase()] = c;
        flat.push(v);
        // "Muslim" and "Bukhari" without "Sahih" are also ordinary words
        // ("every Muslim", "Imam al-Bukhari"); see bareNameRe below.
        if ((c.id === 'muslim' || c.id === 'bukhari') && !/^sahih\b/i.test(v)) bare.push(v);
      });
    });
    // Longest-first: see the comment on `variants` in hadith-data.js for why
    // this ordering is load-bearing rather than cosmetic.
    const longestFirst = list => list.slice().sort((a, b) => b.length - a.length).map(esc).join('|');
    const alt = longestFirst(flat);
    const fullAlt = longestFirst(flat.filter(v => !bare.includes(v)));
    const bareAlt = longestFirst(bare);

    // Four numbering styles, most specific/longest first (claimed spans
    // stop a later, shorter pattern from re-matching part of an earlier
    // match - see the ordering comment in findHadithCitations() below):
    //
    // 0. "Sahih al-Bukhari, Volume 1, Book 2, Hadith 8" - the old USC-MSA
    //    numbering. Detected so it is not silently mis-read as hadith 8;
    //    reported as a numbering that cannot be checked.
    // 1. "Sunan Abu Dawud, Book 3, Hadith 45" - collection + book + hadith
    //    no. This is an IN-BOOK reference (hadith 45 of book 3), not
    //    Sunnah.com's running hadith number, so it is never looked up as
    //    "abudawud:45".
    // 2. "Sahih al-Bukhari, Hadith 1234" / "Tirmidhi #3956" - collection +
    //    an explicit Hadith/Number/No./# keyword + number, no book.
    // 3. "Muslim 2564a" - collection directly followed by a bare number,
    //    with an optional lettered sub-hadith suffix (Sunnah.com's own
    //    convention for a hadith split across several numbered narrations).
    volumeRe = new RegExp(
      '(' + alt + ')\\b[\\s,]*Vol(?:ume|\\.)?\\s*(\\d{1,2})[\\s,]*Book\\s*(\\d{1,4})[\\s,]*(?:Hadith|Number|No\\.?)\\s*(\\d{1,5})\\b',
      'gi'
    );
    bookHadithRe = new RegExp(
      '(' + alt + ')\\b[\\s,]*Book\\s*(\\d{1,4})[\\s,]*(?:Hadith|Number|No\\.?)\\s*(\\d{1,5})([a-z])?\\b',
      'gi'
    );
    // The keyword itself can be "Hadith", "Number", "No."/"#", OR a
    // combined "Hadith No."/"Number No." - real AI output uses both the
    // single form ("Hadith 1234") and the combined form ("Hadith no.
    // 1234") interchangeably, and the combined alternatives must be listed
    // so JS regex backtracking reaches them when the single-word form's
    // downstream number match fails against a stray "no." in between.
    keywordNumberRe = new RegExp(
      '(' + alt + ')\\b[\\s,]*(?:Hadith\\s+No\\.?|Hadith|Number\\s+No\\.?|Number|No\\.?|#)\\s*[:.]?\\s*(\\d{1,5})([a-z])?\\b',
      'gi'
    );
    // Negative lookaheads guard real false-positive traps seen in ordinary
    // AI-generated prose about hadith scholars/collections:
    //   - "(?!\\s*:\\s*\\d)"  a bare "Muslim 5:3" glued next to an unrelated
    //                        surah:ayah-style reference - that colon and
    //                        second number mean this number belongs to a
    //                        DIFFERENT citation grammar entirely, not a
    //                        hadith number. A colon that introduces text
    //                        ("Sahih Muslim 5027: ...") is still a citation.
    //   - "(?!\\s*[-\\u2013\\u2014]\\s*\\d)" a birth/death year range in
    //                        parentheses, e.g. "Imam al-Bukhari (810-870 CE)",
    //                        joined by a hyphen, an en dash or an em dash (AI
    //                        answers usually write the en dash) - the
    //                        dash-joined second number means this is a date
    //                        span, not a hadith number.
    //   - "(?!\\s*\\/\\s*\\d)" a Hijri/Gregorian year pair, e.g. "Imam
    //                        al-Bukhari (194/810 - 256/870)".
    //   - "(?!\\.\\d)"       a decimal ("2.5%") is never a hadith number.
    //   - "(?!\\s*(?:AH|CE|H\\.?)\\b)" a single Hijri/Gregorian year suffix
    //                        directly after the number, e.g. "Bukhari (194
    //                        AH)" - same trap without the dash.
    //   - a count of things, on the same line as the number ("4,800 hadith",
    //                        "9 volumes", "7,563 hadiths"): it describes the
    //                        collection, not a hadith in it. A bare number is
    //                        a count only before a plural word (a singular
    //                        "Sahih Muslim 8 hadith states..." is a citation);
    //                        a thousands separator counts only before such a
    //                        word, singular included, so a compact list
    //                        "Sahih Muslim 223,224" is still read.
    const SAME_LINE_SPACE = '[^\\S\\r\\n\\u2028\\u2029]';
    const SIZE_WORD_PLURAL = '(?:hadiths|ahadith|volumes|books|narrations)\\b';
    const SIZE_WORD_AFTER_DIGIT_GROUP = '(?:hadiths?|ahadith|volumes?|books|narrations)\\b';
    const NUMBER_GUARDS = '(?!\\s*:\\s*\\d)(?!\\s*[-\\u2013\\u2014]\\s*\\d)(?!\\s*\\/\\s*\\d)(?!\\.\\d)(?!\\s*(?:AH|CE|H\\.?)\\b)' +
      '(?!' + SAME_LINE_SPACE + '+' + SIZE_WORD_PLURAL + ')(?!,\\d{3}(?!\\d)' + SAME_LINE_SPACE + '*' + SIZE_WORD_AFTER_DIGIT_GROUP + ')';
    bareNumberRe = new RegExp(
      '(' + fullAlt + ')\\b(?:' + SAME_LINE_SPACE + '|[,(\\[])*(\\d{1,5})([a-z])?\\b' + NUMBER_GUARDS,
      'gi'
    );
    // A bare "Muslim" or "Bukhari" (no "Sahih") is also an ordinary word, so
    // it counts as a citation only with the number after a single space
    // (ordinary or non-breaking) or a bracket ("Muslim 2564a", "(Muslim 5)",
    // "Bukhari (1)"), never after a comma or a line break ("every adult
    // Muslim, 5 times", "Duties of a Muslim\n1. Prayer", "Rights of the
    // Muslim\n(1)"), and not after a word that makes it a person ("every
    // Muslim 5 times a day", "the Muslim 5 times").
    bareNameRe = new RegExp(
      '(?<!\\b(?:a|an|the|every|each|any|no|one|adult|fellow|devout|good|true|practising|practicing)\\s+)(' + bareAlt + ')\\b(?:[ \\u00a0]|[ \\u00a0]?[(\\[][ \\u00a0]*)(\\d{1,5})([a-z])?\\b' + NUMBER_GUARDS,
      'gi'
    );

    // Captures the narrator named in "narrated by X", "narrated X" (no
    // "by"), "on the authority of X", "reported by X" - carried through as
    // an informational field only; it plays no part in any verdict. Note the
    // intro phrase is deliberately NOT allowed to swallow the whitespace
    // before the name itself (e.g. "narrated(?:\s+by)?" not
    // "narrated\s+(?:by\s+)?") - the mandatory \s+ right after the whole
    // alternation is what actually separates the intro phrase from the
    // name, and letting an inner optional group eat that same whitespace
    // first made the outer \s+ have nothing left to match, silently
    // failing the entire pattern on the most common phrasing ("narrated by
    // X"). Allows up to 4 space-separated capitalized words (covers names
    // like "Abd Allah ibn Umar") and both apostrophe styles plus hyphens
    // ("Abu Sa'id al-Khudri").
    // Deliberately NOT a case-insensitive ('i') regex: the capture group
    // relies on [A-Z] meaning "this word is actually capitalized, i.e.
    // plausibly a proper name" to avoid swallowing ordinary lowercase words
    // that follow the name ("...Abu Hurairah that the Prophet..." must
    // capture "Abu Hurairah", not "Abu Hurairah that"). An 'i' flag would
    // make [A-Z] match lowercase too, defeating that guard entirely. Only
    // the intro phrase's own first letter is bracketed for both cases
    // (sentence-initial "Narrated by X" vs. mid-sentence "narrated by X");
    // the rest of each intro phrase is realistically always lowercase.
    // Each name "word" optionally carries a preceding, SPACE-separated
    // "ibn"/"bin"/"bint" (e.g. "Anas ibn Malik") or a directly HYPHENATED
    // lowercase "al-" prefix with no space (e.g. "al-Khudri" in "Abu Sa'id
    // al-Khudri") before the capitalized part that actually marks it as a
    // name-word - these are two genuinely different attachment styles in
    // real names, not interchangeable, so each is matched in its own form
    // rather than both being treated as ordinary space-separated words.
    const NAME_WORD = "(?:(?:ibn|bin|bint)\\s+)?(?:al-)?[A-Z][A-Za-z'’-]*";
    narratorRe = new RegExp(
      '(?:[Nn]arrated(?:\\s+by)?|[Oo]n\\s+the\\s+authority\\s+of|[Rr]eported\\s+by)\\s+(' + NAME_WORD + '(?:\\s+' + NAME_WORD + '){0,4})',
      'g'
    );
  }

  // Looks back from a citation's start for a narrator-introducing phrase in
  // the SAME clause only - a period or newline ends whatever sentence the
  // narrator was mentioned in, and reaching back across it into an unrelated
  // earlier sentence would misattribute a narrator to the wrong citation
  // (the same "don't guess across a boundary" discipline checker.js applies
  // to assigning an Arabic quote to the nearest citation).
  function findNarratorBefore(text, start) {
    const windowStart = Math.max(0, start - 100);
    const before = text.slice(windowStart, start);
    const lastStop = Math.max(before.lastIndexOf('.'), before.lastIndexOf('\n'));
    const clause = lastStop >= 0 ? before.slice(lastStop + 1) : before;
    narratorRe.lastIndex = 0;
    let m, last = null;
    while ((m = narratorRe.exec(clause))) last = m;
    return last ? last[1].replace(/\s+/g, ' ').trim() : undefined;
  }

  // Callers (the CLI and the MCP server) hand this whatever text they are
  // given, with no page-size pre-filter of their own - exactly the
  // situation checker.js's own MAX_TEXT_LENGTH guard exists for. Guarding
  // here, at the detection entry point, means the guard is live for every
  // caller, including one that only wants detection.
  const MAX_TEXT_LENGTH = 200000;

  function HadithTextTooLongError(length) {
    this.name = 'HadithTextTooLongError';
    this.message = 'Input text is ' + length + ' characters, over the ' + MAX_TEXT_LENGTH + '-character limit.';
    this.length = length;
  }
  HadithTextTooLongError.prototype = Object.create(Error.prototype);

  function findHadithCitations(text) {
    if (text.length > MAX_TEXT_LENGTH) throw new HadithTextTooLongError(text.length);
    init();
    const found = [];
    const claimed = [];

    function tryAdd(m, collection, number, book, subLetter, numbering, volume) {
      const start = m.index, end = m.index + m[0].length;
      if (claimed.some(([a, b]) => start < b && end > a)) return;
      claimed.push([start, end]);
      const c = {
        raw: m[0],
        start,
        end,
        collectionId: collection.id,
        collection: collection.name,
        collectionTitle: collection.title,
        number,
        book,
        subLetter: subLetter ? subLetter.toLowerCase() : undefined,
        narrator: findNarratorBefore(text, start),
      };
      if (numbering) c.numbering = numbering;
      if (volume !== undefined) c.volume = volume;
      found.push(c);
    }

    let mm;
    // Volume+Book+Hadith, then Book+Hadith, MUST run before the plain
    // keyword/bare forms below - they are the longer, more specific matches,
    // and claiming their full span first stops a shorter pattern from later
    // matching just the "Hadith 45" tail as a book-less citation.
    volumeRe.lastIndex = 0;
    while ((mm = volumeRe.exec(text))) {
      tryAdd(mm, VARIANT_TO_COLLECTION[mm[1].toLowerCase()], parseInt(mm[4], 10), parseInt(mm[3], 10), undefined, 'usc-msa', parseInt(mm[2], 10));
    }

    bookHadithRe.lastIndex = 0;
    while ((mm = bookHadithRe.exec(text))) {
      tryAdd(mm, VARIANT_TO_COLLECTION[mm[1].toLowerCase()], parseInt(mm[3], 10), parseInt(mm[2], 10), mm[4], 'in-book');
    }

    keywordNumberRe.lastIndex = 0;
    while ((mm = keywordNumberRe.exec(text))) {
      tryAdd(mm, VARIANT_TO_COLLECTION[mm[1].toLowerCase()], parseInt(mm[2], 10), undefined, mm[3]);
    }

    for (const re of [bareNumberRe, bareNameRe]) {
      re.lastIndex = 0;
      while ((mm = re.exec(text))) {
        tryAdd(mm, VARIANT_TO_COLLECTION[mm[1].toLowerCase()], parseInt(mm[2], 10), undefined, mm[3]);
      }
    }

    found.sort((a, b) => a.start - b.start);
    return found;
  }

  // ---------------------------------------------------------------------
  // Sunnah.com references and links
  // ---------------------------------------------------------------------

  // A direct Sunnah.com link, in the pattern Sunnah.com asks tools to use
  // (https://sunnah.com/{collection}:{hadithNumber}). Their hadith numbers
  // can carry a spaced letter ("809 a"); their links write it joined
  // ("muslim:809a").
  function sunnahLink(collectionId, hadithNumber) {
    return SUNNAH_BASE + collectionId + ':' + String(hadithNumber).replace(/\s+/g, '');
  }

  // The link to show for a detected citation before (or without) any
  // lookup. For an in-book "Book 3, Hadith 45" reference the hadith number
  // is not Sunnah.com's, so link the book page instead of a wrong hadith.
  function citationLink(c) {
    if (c.numbering === 'usc-msa') return SUNNAH_BASE + c.collectionId;
    if (c.numbering === 'in-book') return SUNNAH_BASE + c.collectionId + '/' + c.book;
    return sunnahLink(c.collectionId, c.number + (c.subLetter || ''));
  }

  // The Sunnah.com references worth asking for, most likely first. An empty
  // list means the citation's numbering cannot be looked up.
  function referenceCandidates(c) {
    if (c.numbering) return [];
    const coll = COLLECTION_BY_ID[c.collectionId] || {};
    const n = String(c.number);
    if (c.subLetter) return [c.collectionId + ':' + n + ' ' + c.subLetter];
    const out = [c.collectionId + ':' + n];
    if (coll.letteredFallback) out.push(c.collectionId + ':' + n + ' a');
    return out;
  }

  function recordKey(rec) { return rec.collection + ':' + rec.hadithNumber; }

  // ---------------------------------------------------------------------
  // Text helpers
  // ---------------------------------------------------------------------

  const ENTITIES = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ' };

  // Sunnah.com bodies are small HTML fragments. Strip markup and decode the
  // handful of entities that appear, so text compares and displays cleanly.
  function cleanBody(html) {
    return String(html || '')
      .replace(/<br\s*\/?>/gi, ' ')
      .replace(/<\/p>/gi, ' ')
      .replace(/<[^>]*>/g, ' ')
      .replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (m, e) => {
        if (e[0] === '#') {
          const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
          return Number.isFinite(code) ? String.fromCodePoint(code) : ' ';
        }
        return ENTITIES[e.toLowerCase()] || m;
      })
      .replace(/[‎‏]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function bodyFor(rec, lang) {
    const h = (rec.hadith || []).find(x => x.lang === lang);
    return h ? cleanBody(h.body) : '';
  }

  // Sunnah.com lists every hadith in Bukhari and Muslim as "Sahih" with no
  // grader named: the grade is the collection's own (each compiler
  // included only what he judged authentic). Shown naming that source, as
  // "Grade: Sahih (al-Bukhari's own collection)".
  const COLLECTION_GRADE_SOURCE = {
    bukhari: "al-Bukhari's own collection",
    muslim: "Muslim's own collection",
  };

  // Grades that name their grader, quoted as Sunnah.com gives them, plus
  // the collection-sourced grade above. Any other grade with no named
  // grader is left out.
  function gradesFor(rec) {
    const h = (rec.hadith || []).find(x => x.lang === 'en');
    let grades = h && h.grades;
    if (typeof grades === 'string') {
      try { grades = JSON.parse(grades); } catch (e) { grades = []; }
    }
    if (!Array.isArray(grades)) return [];
    const out = [];
    for (const g of grades) {
      if (!g || typeof g.grade !== 'string' || !g.grade.trim()) continue;
      const grader = typeof g.graded_by === 'string' ? g.graded_by.trim() : '';
      if (grader) out.push({ gradedBy: grader, grade: g.grade.trim() });
      else if (COLLECTION_GRADE_SOURCE[rec.collection]) out.push({ gradedBy: null, source: COLLECTION_GRADE_SOURCE[rec.collection], grade: g.grade.trim() });
    }
    return out;
  }

  function formatGrade(g) {
    return g.gradedBy ? 'Grade (' + g.gradedBy + '): ' + g.grade : 'Grade: ' + g.grade + ' (' + g.source + ')';
  }
  const GRADES_NOTE = 'Grades are quoted from Sunnah.com, with the grader or source named. Ground Truth does not grade hadith.';

  function detectLanguage(phrase) {
    return /[؀-ۿ]/.test(phrase) ? 'ar' : 'en';
  }

  // Same normalisation the Quran check uses (diacritics, alef forms, alef
  // maqsura, ta marbuta), plus dropping punctuation and anything that is not
  // an Arabic letter, so a quote compares by its words alone.
  function normalizeArabicWords(s) {
    return String(s)
      .normalize('NFC')
      .replace(/[ً-ٰٟۖ-ۭـ]/g, '')
      .replace(/[آأإٱ]/g, 'ا')
      .replace(/ى/g, 'ي')
      .replace(/ة/g, 'ه')
      .replace(/[^ء-ي\s]/g, ' ')
      .split(/\s+/)
      .filter(Boolean);
  }

  // Pure linguistic function words, filtered out of a QUOTED English phrase
  // before scoring. Found necessary during manual QA, not speculative: a
  // real 15-word quote ("Actions are but by intentions, and every man shall
  // have only that which he intended.") scored 87% overlap against a
  // completely unrelated, much longer hadith purely on words like "are",
  // "but", "by", "which". Deliberately English-only: no stopword list here
  // has been verified against real Arabic hadith text.
  const ENGLISH_STOPWORDS = new Set([
    'a', 'an', 'the', 'and', 'but', 'or', 'if', 'so', 'as', 'at', 'by', 'for', 'from',
    'in', 'into', 'of', 'on', 'to', 'with', 'is', 'was', 'were', 'are', 'be', 'been',
    'being', 'has', 'have', 'had', 'do', 'does', 'did', 'i', 'you', 'he', 'she', 'it',
    'we', 'they', 'me', 'him', 'her', 'us', 'them', 'my', 'your', 'his', 'its', 'our',
    'their', 'this', 'that', 'these', 'those', 'who', 'whom', 'which', 'what', 'when',
    'where', 'why', 'how', 'not', 'no', 'only', 'than', 'then', 'there', 'here',
    'shall', 'will', 'would', 'should', 'can', 'could', 'may', 'might', 'must', 'every',
    'each', 'all', 'any', 'some', 'one',
  ]);

  // Narration boilerplate nearly every hadith repeats ("the Messenger of
  // Allah (peace be upon him) said"). Real content words in the ordinary
  // sense, but they do not tell one hadith from another.
  const HADITH_BOILERPLATE_WORDS = new Set([
    'prophet', 'messenger', 'allah', 'said', 'reported', 'narrated',
    'peace', 'blessings', 'upon', 'him',
  ]);

  // Below this many CONTENT words a quote carries too little signal to
  // compare against anything.
  const MIN_CONTENT_WORDS = 2;

  function normalizeWords(s) {
    return String(s)
      .toLowerCase()
      .replace(/<[^>]*>/g, ' ') // strip HTML (Sunnah.com bodies, HadeethEnc <mark> highlights)
      .replace(/[’'`]/g, '') // "Qur'an" and "Qur’an" compare equal
      .replace(/[^\p{L}\p{N}\s]/gu, ' ') // punctuation-insensitive, Unicode-aware
      .split(/\s+/)
      .filter(Boolean);
  }

  // A light plural fold so "intention"/"intentions" and "duty"/"duties"
  // compare equal. Translations vary far more than this; it only stops the
  // most trivial differences from looking like different words.
  function fold(w) {
    if (w.length > 4 && w.endsWith('ies')) return w.slice(0, -3) + 'y';
    if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) return w.slice(0, -1);
    return w;
  }

  function englishContentWords(s) {
    return normalizeWords(s).filter(w => !ENGLISH_STOPWORDS.has(w) && !HADITH_BOILERPLATE_WORDS.has(w));
  }

  // Finds every quoted phrase (straight or curly double quotes, or
  // guillemets) in the text.
  //
  // Quotes are paired by scanning from the START of the text, never from a
  // window cut out around the citation: a window that begins inside one
  // quotation would pair its closing mark with the next quotation's opening
  // mark, and the "quote" would be the prose between two real quotes (seen
  // in the e2e suite with two hadith citations a paragraph apart). The scan
  // is cached for the last text, since every citation in it asks again.
  // Every pair of marks is matched, whatever its length (never across a blank
  // line), and only then are too-short and too-long phrases dropped: a short
  // pair like "purity" is used up instead of lending its closing mark to the
  // next quote as an opening mark.
  const QUOTE_RE = /[“"«]((?:(?!\n[ \t]*\n)[^”"«»“])*)[”"»]/g;
  const QUOTE_SPAN = 250;
  let quoteCache = { text: null, quotes: [], byCitation: null };
  function quotesIn(text) {
    if (quoteCache.text === text) return quoteCache.quotes;
    const quotes = [];
    let m;
    QUOTE_RE.lastIndex = 0;
    while ((m = QUOTE_RE.exec(text))) {
      const phrase = m[1].trim();
      if (phrase.length >= 15 && phrase.length <= 400) quotes.push({ start: m.index, end: m.index + m[0].length, text: phrase });
    }
    quoteCache = { text, quotes, byCitation: null };
    return quotes;
  }

  // Where sentences end: a line break, or . ! ? (also as the last character
  // inside a quote) followed by a space and a capital letter or an opening
  // quote. Other punctuation inside a quote does not end a sentence.
  const SENTENCE_END_RE = /\n|[.!?]["”»]?(?=\s+["“«A-Z\u0600-\u06FF])/g;
  function sentenceEnds(text, quotes) {
    const ends = [];
    let m;
    SENTENCE_END_RE.lastIndex = 0;
    while ((m = SENTENCE_END_RE.exec(text))) {
      const at = m.index;
      if (!quotes.some(q => at > q.start && at < q.end - 2)) ends.push(at + m[0].length);
    }
    return ends;
  }

  // Which citation a quote belongs to is decided by position only, never by
  // whether its words match a hadith (that would always pick the reading
  // most favourable to the text being checked).
  //   1. Quote, then source (the way people usually write it): a citation
  //      that comes right after a quote belongs to that quote, bracketed or
  //      not: "Q" (Bukhari 1), "Q." Sahih al-Bukhari 1, "Q" - Sahih
  //      al-Bukhari 1, "Q" - (Bukhari 1), "Q" *(Bukhari 1)*, "Q" -
  //      [Sahih al-Bukhari 1](link), or the citation on the next line, with
  //      or without a dash. Only markdown emphasis (* or _) mixed with
  //      spaces, closing punctuation, at most one line break (with a
  //      markdown "> " after it) and one dash may sit between them; a blank
  //      line (a paragraph or page block) never does. After the line break,
  //      emphasis counts only when it touches the citation ("**Sahih
  //      al-Bukhari 1**"): "* " or "+ " there is a list bullet, so the next
  //      item's source never takes the quote above it. A bracketed citation
  //      on the next line after a dash ("- (Bukhari 1)") counts only when no
  //      quote follows it on that line, so a "- (A) "Q"" list keeps each
  //      quote with its own source. Citations joined to it ("(Bukhari 1;
  //      Muslim 1907)") share the quote. This always wins: the words are
  //      checked against the citation that follows them.
  //   2. Source says quote: otherwise, a quote introduced by a speech verb
  //      belongs to the last citation before the verb in that sentence, with
  //      any citations joined to it by "and", "&" or a comma ("A and B both
  //      report: "Q"" is both; "A is about X, while B says: "Q"" is B only).
  //      A citation inside brackets is an attribution, not a speaker, so it
  //      is never the one that "says".
  //   3. Otherwise the nearest citation in the same sentence, within
  //      QUOTE_SPAN characters, leaving out citations rules 1 and 2 already
  //      tie to a quote. With one on each side, the quote goes to both,
  //      marked unclear.
  // A citation followed on the same line by a speech verb, a colon or a dash
  // and then a quote introduces that next quote ("A says: "Q1" B says:
  // "Q2"", "- A: "Q1"\n- B: "Q2""), so it never takes the quote before it
  // under rule 1 or 3. A citation alone on its own line above its quote (a
  // heading) is a known limitation: rule 1 reads it as the source of the
  // quote before it. See the README's known limitations.
  // A quote is unclear only between citations naming different hadiths: the
  // same hadith cited twice around one quote is clear. Each citation keeps a
  // clear quote over an unclear one, and otherwise the nearest. An unclear
  // quote stops being unclear for a citation once every other citation it
  // might belong to holds a clear quote of its own.
  // Returns citation start -> { text, dist, clear, others }, where `others`
  // lists the other citations an unclear quote may belong to.
  const afterQuoteRe = (punct, tail) =>
    new RegExp('^[*_ \\t]*' + punct + '?[*_ \\t]*(\\r?\\n[ \\t]*(?:>[ \\t]*)?)?(?:([-\\u2013\\u2014])[*_ \\t]*)?[*_]*' + tail);
  const TRAIL_RE = afterQuoteRe('[.,]', '');
  const BRACKET_RE = afterQuoteRe('[.,;:]', '([(\\[])');
  const CHAIN_RE = /^[*_ \t]*(?:;|,|&|and|,[ \t]*and)[*_ \t]*$/i;
  const SPEECH_VERBS = '(?:says?|said|reports?|reported|adds?|added|narrates?|narrated|states?|stated|records?|recorded|relates?|related|mentions?|mentioned|reads?)';
  const SPEECH_RE = new RegExp('\\b' + SPEECH_VERBS + '\\s*[:,]?\\s*$', 'i');
  const LEADS_RE = new RegExp('^[*_]*[ \\t]*(?:' + SPEECH_VERBS + '[ \\t]*[:,]?|[:\\-\\u2013\\u2014])[ \\t]*[*_]*$', 'i');
  const JOINED_RE = /^\s*(?:,|&|and|,\s*and)?\s*$/i;
  const refOf = c => [c.collectionId, c.numbering, c.volume, c.book, c.number, c.subLetter].join(':');
  function assignQuotes(text) {
    const citations = findHadithCitations(text);
    const quotes = quotesIn(text);
    const ends = sentenceEnds(text, quotes);
    const sentenceStart = p => ends.reduce((s, e) => (e <= p ? e : s), 0);
    const sentenceEnd = p => { const e = ends.find(x => x >= p); return e === undefined ? text.length : e; };
    const inBrackets = c => {
      const lead = text.slice(Math.max(0, c.start - 60), c.start);
      return lead.lastIndexOf('(') > lead.lastIndexOf(')') || lead.lastIndexOf('[') > lead.lastIndexOf(']');
    };
    const leadsNext = c => {
      const next = quotes.find(q => q.start >= c.end);
      return !!next && LEADS_RE.test(text.slice(c.end, next.start));
    };
    const owners = quotes.map(() => null);
    const tied = new Set();
    const introFrom = quotes.map(q => q.end);

    const bracketed = quotes.map((q, i) => {
      const m = BRACKET_RE.exec(text.slice(q.end, q.end + 20));
      if (!m) return [];
      const open = q.end + m[0].length - 1;
      const close = text.indexOf(m[3] === '(' ? ')' : ']', open);
      if (close === -1 || close - open > 200) return [];
      if (m[1] && m[2]) {
        const lineEnd = text.indexOf('\n', close);
        if (quotes.some(o => o.start > close && (lineEnd === -1 || o.start < lineEnd))) return [];
      }
      const inside = citations.filter(c => c.start > open && c.start < close);
      if (inside.length) introFrom[i] = close + 1;
      return inside;
    });

    // Rule 1, unbracketed form: the citation starting right after the quote,
    // plus any citations chained to it.
    const trailing = quotes.map((q, i) => {
      const gap = TRAIL_RE.exec(text.slice(q.end, q.end + 40))[0];
      const first = citations.find(c => c.start === q.end + gap.length);
      if (!first || leadsNext(first)) return [];
      const list = [first];
      for (const c of citations) {
        if (c.start <= list[list.length - 1].start) continue;
        if (!CHAIN_RE.test(text.slice(list[list.length - 1].end, c.start)) || leadsNext(c)) break;
        list.push(c);
      }
      introFrom[i] = Math.max(introFrom[i], list[list.length - 1].end);
      return list;
    });

    quotes.forEach((q, i) => {
      const after = bracketed[i].concat(trailing[i].filter(c => !bracketed[i].includes(c)));
      if (after.length) {
        owners[i] = { list: after, unclear: false };
        after.forEach(c => tied.add(c.start));
        return;
      }
      const segStart = Math.max(sentenceStart(q.start), i ? introFrom[i - 1] : 0);
      if (!SPEECH_RE.test(text.slice(segStart, q.start))) return;
      const before = citations.filter(c => c.start >= segStart && c.end <= q.start && !inBrackets(c) && !tied.has(c.start));
      const intro = [];
      for (let k = before.length - 1; k >= 0; k--) {
        if (intro.length && !JOINED_RE.test(text.slice(before[k].end, intro[0].start))) break;
        intro.unshift(before[k]);
      }
      if (!intro.length) return;
      owners[i] = { list: intro, unclear: false };
      intro.forEach(c => tied.add(c.start));
    });

    quotes.forEach((q, i) => {
      if (owners[i]) return;
      const from = sentenceStart(q.start), to = sentenceEnd(q.end);
      const free = citations.filter(c => !tied.has(c.start) && c.start >= from && c.end <= to);
      const before = free.filter(c => c.end <= q.start && q.start - c.end <= QUOTE_SPAN).pop();
      const next = free.find(c => c.start >= q.end && c.start - q.end <= QUOTE_SPAN);
      const after = next && !leadsNext(next) ? next : null;
      const list = [before, after].filter(Boolean);
      if (list.length) owners[i] = { list, unclear: list.length === 2 };
    });

    const byCitation = new Map();
    quotes.forEach((q, i) => {
      if (!owners[i]) return;
      for (const c of owners[i].list) {
        const dist = q.end <= c.start ? c.start - q.end : q.start - c.end;
        const others = owners[i].unclear ? owners[i].list.filter(o => refOf(o) !== refOf(c)) : [];
        const clear = !others.length;
        const held = byCitation.get(c.start);
        if (held && (held.clear !== clear ? held.clear : held.dist <= dist)) continue;
        byCitation.set(c.start, { text: q.text, dist, clear, others });
      }
    });
    for (const held of byCitation.values()) {
      if (!held.clear) held.others = held.others.filter(o => !(byCitation.get(o.start) || {}).clear);
    }
    return byCitation;
  }

  function quoteFor(text, c) {
    quotesIn(text);
    if (!quoteCache.byCitation) quoteCache.byCitation = assignQuotes(text);
    return quoteCache.byCitation.get(c.start) || null;
  }

  // ---------------------------------------------------------------------
  // Comparing a quote with the cited hadith's text
  // ---------------------------------------------------------------------

  const ENGLISH_MATCH = 0.8;
  const ENGLISH_PARTIAL = 0.2;

  function compareEnglish(quote, rec, label) {
    const source = bodyFor(rec, 'en');
    const q = englishContentWords(quote);
    if (q.length < MIN_CONTENT_WORDS) {
      return { language: 'en', verdict: 'too_short', detail: 'The quote has too few distinctive words to compare.' };
    }
    if (!source) {
      return { language: 'en', verdict: 'no_source_text', detail: 'Sunnah.com has no English text for ' + label + ' to compare with.' };
    }
    const srcSet = new Set(normalizeWords(source).map(fold));
    const missing = q.filter(w => !srcSet.has(fold(w)));
    const score = (q.length - missing.length) / q.length;
    const pct = Math.round(score * 100);
    const base = { language: 'en', score: Math.round(score * 100) / 100, sourceText: source };
    if (score >= ENGLISH_MATCH) {
      return { ...base, verdict: 'matches', detail: 'The quoted words match Sunnah.com\'s English for ' + label + ' (' + pct + '% of the key words).' };
    }
    if (score >= ENGLISH_PARTIAL) {
      return { ...base, verdict: 'worded_differently', missingWords: missing,
        detail: 'Worded differently from Sunnah.com\'s English for ' + label + ' (' + pct + '% of the key words). Probably another translation: compare the wording.' };
    }
    return { ...base, verdict: 'not_in_hadith', missingWords: missing,
      detail: 'These words are not in ' + label + ' on Sunnah.com (' + (q.length - missing.length) + ' of ' + q.length + ' key words found). The quote may come from a different hadith.' };
  }

  // LCS word diff between the quote and a stretch of the source, in the same
  // shape checker.js uses ({type: same|missing|extra, word}) so the
  // extension can render it with the same "why" view as the Quran check.
  function lcsDiff(srcWords, srcNorm, qWords, qNorm) {
    const n = srcWords.length, m = qWords.length;
    const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
    for (let i = 1; i <= n; i++)
      for (let j = 1; j <= m; j++)
        dp[i][j] = srcNorm[i - 1] === qNorm[j - 1] ? dp[i - 1][j - 1] + 1 : Math.max(dp[i - 1][j], dp[i][j - 1]);
    const out = [];
    let i = n, j = m;
    while (i > 0 && j > 0) {
      if (srcNorm[i - 1] === qNorm[j - 1]) { out.unshift({ type: 'same', word: srcWords[i - 1] }); i--; j--; }
      else if (dp[i - 1][j] >= dp[i][j - 1]) { out.unshift({ type: 'missing', word: srcWords[i - 1] }); i--; }
      else { out.unshift({ type: 'extra', word: qWords[j - 1] }); j--; }
    }
    while (i > 0) out.unshift({ type: 'missing', word: srcWords[--i] });
    while (j > 0) out.unshift({ type: 'extra', word: qWords[--j] });
    // Source words before the quote starts or after it ends are just the
    // rest of the hadith, not something the quote left out.
    while (out.length && out[0].type === 'missing') out.shift();
    while (out.length && out[out.length - 1].type === 'missing') out.pop();
    return out;
  }

  function compareArabic(quote, rec, label) {
    const source = bodyFor(rec, 'ar');
    const qNorm = normalizeArabicWords(quote);
    if (qNorm.length < MIN_CONTENT_WORDS) {
      return { language: 'ar', verdict: 'too_short', detail: 'The quote has too few words to compare.' };
    }
    if (!source) {
      return { language: 'ar', verdict: 'no_source_text', detail: 'Sunnah.com has no Arabic text for ' + label + ' to compare with.' };
    }
    const sNorm = normalizeArabicWords(source);
    // Find the stretch of the hadith that shares the most words with the
    // quote (a little longer than the quote, so one inserted or dropped
    // word does not push the real match out of the window).
    const width = Math.min(sNorm.length, qNorm.length + 2);
    const qSet = new Set(qNorm);
    let bestAt = 0, bestHits = -1;
    for (let i = 0; i + width <= sNorm.length; i++) {
      let hits = 0;
      for (let k = i; k < i + width; k++) if (qSet.has(sNorm[k])) hits++;
      if (hits > bestHits) { bestHits = hits; bestAt = i; }
    }
    const winNorm = sNorm.slice(bestAt, bestAt + width);
    const diff = lcsDiff(winNorm, winNorm, qNorm, qNorm);
    const extra = diff.filter(d => d.type === 'extra').length;
    const missingInside = diff.filter(d => d.type === 'missing').length;
    const sameCount = diff.filter(d => d.type === 'same').length;
    const allSrc = new Set(sNorm);
    const anywhere = qNorm.filter(w => allSrc.has(w)).length / qNorm.length;
    const base = { language: 'ar', sourceText: source, wordDiff: diff };
    if (!extra && !missingInside) {
      return { ...base, verdict: 'matches', score: 1, detail: 'The quoted Arabic matches Sunnah.com\'s Arabic for ' + label + ': all ' + qNorm.length + ' words, in order (diacritics ignored).' };
    }
    const changes = diff.filter(d => d.type !== 'same');
    const pairs = [];
    for (let k = 0; k < diff.length; k++) {
      if (diff[k].type === 'missing' && diff[k + 1] && diff[k + 1].type === 'extra') { pairs.push('the quote has "' + diff[k + 1].word + '" where Sunnah.com has "' + diff[k].word + '"'); k++; }
      else if (diff[k].type === 'extra' && diff[k + 1] && diff[k + 1].type === 'missing') { pairs.push('the quote has "' + diff[k].word + '" where Sunnah.com has "' + diff[k + 1].word + '"'); k++; }
      else if (diff[k].type === 'extra') pairs.push('"' + diff[k].word + '" is not in Sunnah.com\'s text');
      else if (diff[k].type === 'missing') pairs.push('"' + diff[k].word + '" is missing from the quote');
    }
    const score = Math.round((sameCount / qNorm.length) * 100) / 100;
    if (anywhere >= ENGLISH_PARTIAL && changes.length <= Math.max(2, Math.floor(qNorm.length / 4))) {
      return { ...base, verdict: 'arabic_differs', score, detail: 'The quoted Arabic differs from Sunnah.com\'s Arabic for ' + label + ': ' + pairs.join('; ') + '.' };
    }
    return { ...base, verdict: 'not_in_hadith', score, detail: 'This Arabic is not in ' + label + ' on Sunnah.com (' + sameCount + ' of ' + qNorm.length + ' words line up). The quote may come from a different hadith.' };
  }

  function compareQuote(quote, rec, label) {
    return detectLanguage(quote) === 'ar' ? compareArabic(quote, rec, label) : compareEnglish(quote, rec, label);
  }

  // ---------------------------------------------------------------------
  // HadeethEnc: a hint about where quoted words may come from, never a
  // confirmation of the citation.
  //
  // Source: hadeethenc.com's public, keyless JSON API. Its search is a loose
  // keyword match, not phrase search, and it holds about 2,000 to 3,000
  // selected hadiths with no collection numbers. So a high word overlap
  // with its best result means only "similar wording exists somewhere in
  // HadeethEnc". Previously this was reported as "confirmed", which
  // "confirmed" quotes against unrelated hadiths (a quote of Ibn Majah 224
  // against HadeethEnc's "Whoever relieves a believer..."; Muslim 223's
  // words cited as Bukhari 1). It is now a separately labelled hint.
  // ---------------------------------------------------------------------

  const HADEETH_ENC_SOURCE = 'HadeethEnc.com (Hadith Encyclopedia)';
  const HADEETH_ENC_API = 'https://hadeethenc.com/api/v1/hadeeths/';
  const PHRASE_MATCH_THRESHOLD = 0.6;

  function overlapScore(quotedWords, candidateWords) {
    if (!quotedWords.length) return 0;
    const candidateSet = new Set(candidateWords);
    const hits = quotedWords.filter(w => candidateSet.has(w)).length;
    return hits / quotedWords.length;
  }

  // Shortens at a word boundary, so a long title never ends mid-word.
  function clip(s, n) {
    if (s.length <= n) return s;
    const cut = s.slice(0, n);
    const at = cut.lastIndexOf(' ');
    return (at > n / 2 ? cut.slice(0, at) : cut).replace(/[\s,;:(]+$/, '') + '…';
  }

  function stripMarks(s) {
    return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  }

  // Which known collections an attribution line ("Narrated by Al-Bukhāri",
  // "Agreed upon", "Narrated by Abu Dawud and At-Tirmidhi") names.
  function collectionsInAttribution(attribution) {
    init();
    const a = stripMarks(attribution);
    const ids = new Set();
    if (/agreed upon|muttafaq/.test(a)) { ids.add('bukhari'); ids.add('muslim'); }
    for (const c of COLLECTIONS) {
      for (const v of c.variants) {
        const core = stripMarks(v).replace(/^(sahih|sunan|jami['’]?)\s+/, '').replace(/^(al|an|at|abi)-/, '');
        if (core.length >= 4 && a.includes(core)) { ids.add(c.id); break; }
      }
    }
    return [...ids];
  }

  async function verifyQuotedPhrase(phrase, options) {
    const opts = options || {};
    const doFetch = opts.fetch || (typeof fetch === 'function' ? fetch : null);
    const language = detectLanguage(phrase);
    const quotedWords = language === 'en' ? englishContentWords(phrase) : normalizeWords(phrase);
    const out = { quotedPhrase: phrase, source: HADEETH_ENC_SOURCE };
    if (quotedWords.length < MIN_CONTENT_WORDS) {
      return { ...out, status: 'no_confident_match', reason: 'This quote has too few distinctive words (after removing ordinary grammar like "the"/"and"/"which") to search for reliably.' };
    }
    let results;
    try {
      if (!doFetch) throw new Error('no fetch available');
      const res = await doFetch(HADEETH_ENC_API + 'search/?phrase=' + encodeURIComponent(phrase) + '&language=' + language);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      results = Array.isArray(data) ? data : []; // a non-array shape ({suggestions:{...}}) means no real matches
    } catch (e) {
      return { ...out, source: null, status: 'lookup_failed', reason: 'Could not reach ' + HADEETH_ENC_SOURCE + ' (' + e.message + '). Not a negative result: the search simply did not run.' };
    }
    if (!results.length) {
      return { ...out, status: 'no_match', reason: 'No hadith with this wording was found in ' + HADEETH_ENC_SOURCE + '. That alone does not mean it is fabricated: HadeethEnc holds only a selection of hadiths.' };
    }
    let best = null, bestScore = -1;
    for (const r of results) {
      const candidateWords = normalizeWords((r.hadith_text || r.hadeeth || '') + ' ' + (r.title || ''));
      const score = overlapScore(quotedWords, candidateWords);
      if (score > bestScore) { bestScore = score; best = r; }
    }
    const matchScore = Math.round(bestScore * 100) / 100;
    if (bestScore < PHRASE_MATCH_THRESHOLD) {
      return { ...out, status: 'no_confident_match', matchScore,
        reason: HADEETH_ENC_SOURCE + ' returned results for related words, but none closely matched this quote (best overlap ' + Math.round(bestScore * 100) + '%).' };
    }
    const hint = {
      ...out,
      status: 'similar_wording_found',
      matchScore,
      matchedTitle: best.title,
      hadeethEncId: best.id,
      link: best.id ? 'https://hadeethenc.com/en/browse/hadith/' + encodeURIComponent(best.id) : undefined,
    };
    // The search result carries no attribution; one more request fetches it
    // for the best match only. Failing that is not an error.
    try {
      const res = await doFetch(HADEETH_ENC_API + 'one/?language=en&id=' + encodeURIComponent(best.id));
      if (res.ok) {
        const one = await res.json();
        if (one && typeof one.attribution === 'string' && one.attribution.trim()) hint.attribution = one.attribution.trim();
      }
    } catch (e) { /* attribution is optional */ }
    if (hint.attribution && opts.citedCollectionId) {
      const named = collectionsInAttribution(hint.attribution);
      if (named.length && !named.includes(opts.citedCollectionId)) hint.collectionMismatch = true;
    }
    hint.reason = 'Similar wording appears in ' + HADEETH_ENC_SOURCE + ': "' + clip(String(best.title || ''), 120) + '"' +
      (hint.attribution ? ' (' + hint.attribution + ')' : '') + '. This is a hint about where the words may come from, not a check of the citation.' +
      (hint.collectionMismatch && opts.citedCollectionTitle ? ' HadeethEnc does not attribute it to ' + opts.citedCollectionTitle + '.' : '');
    return hint;
  }

  // ---------------------------------------------------------------------
  // Building a result
  // ---------------------------------------------------------------------

  // `lookup` describes what the reference check could use:
  //   { status: 'ok', records: Map(ref -> record), missing: Set(ref) }
  //   { status: 'unavailable', reason }   the lookup failed or is not configured
  //   { status: 'off', reason }           the user switched online checks off
  // A ref that is in neither `records` nor `missing` (for example a batch
  // that failed while others succeeded) counts as unavailable.
  // The quote compared is the one assignQuotes ties to this citation.
  function buildHadithResult(c, text, lookup) {
    const label = c.collectionTitle + ' ' + c.number + (c.subLetter || '');
    const result = {
      ...c,
      link: citationLink(c),
      reference: null,
      quote: null,
      grades: [],
      verdict: 'unknown',
    };
    const quote = quoteFor(text, c);
    if (quote) result.quotedPhrase = quote.text;

    if (c.numbering === 'usc-msa') {
      result.reference = { status: 'not_checkable', source: null,
        reason: 'This is the old USC-MSA numbering (Volume ' + c.volume + ', Book ' + c.book + ', Hadith ' + c.number + '), which Sunnah.com no longer uses for citations, so it cannot be checked automatically. Look it up on Sunnah.com.' };
      return result;
    }
    if (c.numbering === 'in-book') {
      result.reference = { status: 'not_checkable', source: null,
        reason: 'This is an in-book reference (Book ' + c.book + ', Hadith ' + c.number + '). Sunnah.com\'s hadith numbers run through the whole collection, so this form cannot be checked automatically. The link opens that book on Sunnah.com.' };
      return result;
    }

    const candidates = referenceCandidates(c);
    if (!lookup || lookup.status !== 'ok') {
      const why = String(lookup && lookup.reason ? lookup.reason : 'no reference lookup is configured.').replace(/\.?\s*$/, '.');
      const off = !!lookup && lookup.status === 'off';
      result.reference = { status: off ? 'off' : 'unavailable', source: null,
        reason: (off ? 'Reference not checked: ' : 'Reference check unavailable: ') + why + ' Open it on Sunnah.com to check by hand.' };
      return result;
    }

    let rec = null, foundAs = null, anyUnknown = false;
    for (const ref of candidates) {
      if (lookup.records.has(ref)) { rec = lookup.records.get(ref); foundAs = ref; break; }
      if (!lookup.missing.has(ref)) anyUnknown = true;
    }
    if (!rec && anyUnknown) {
      result.reference = { status: 'unavailable', source: null,
        reason: 'Reference check unavailable: the lookup did not answer for this reference. Open it on Sunnah.com to check by hand.' };
      return result;
    }
    if (!rec) {
      const tried = candidates.map(r => '"' + r.split(':')[1] + '"').join(' or ');
      result.reference = { status: 'not_found', source: SUNNAH_SOURCE, asked: candidates,
        reason: c.collectionTitle + ' has no hadith numbered ' + c.number + (c.subLetter || '') + ' on Sunnah.com' + (candidates.length > 1 ? ' (tried ' + tried + ')' : '') + '.' };
      // A link to a number that does not exist would open an error page;
      // the collection's own page is the useful place to go instead.
      result.link = SUNNAH_BASE + c.collectionId;
      result.verdict = 'problem';
      return result;
    }

    const hadithNumber = rec.hadithNumber;
    result.link = sunnahLink(rec.collection, hadithNumber);
    const foundLabel = c.collectionTitle + ' ' + hadithNumber;
    result.reference = {
      status: 'found',
      source: SUNNAH_SOURCE,
      ref: foundAs,
      hadithNumber,
      bookNumber: rec.bookNumber,
      fetchedAt: rec.fetchedAt,
      reason: 'Found on Sunnah.com: ' + foundLabel + (rec.bookNumber ? (/^\d+$/.test(rec.bookNumber) ? ' (book ' + rec.bookNumber + ')' : ' (' + rec.bookNumber + ')') : '') + '.' +
        (foundAs !== candidates[0] ? ' Sunnah.com numbers this narration "' + hadithNumber + '"; the citation wrote "' + c.number + (c.subLetter || '') + '".' : ''),
    };
    result.grades = gradesFor(rec);
    result.verdict = 'ok';

    if (quote) {
      result.quote = { text: quote.text, ...compareQuote(quote.text, rec, foundLabel) };
      const v = result.quote.verdict;
      if (quote.others.length) {
        result.quote.unclear = true;
        result.quote.detail = 'It is unclear whether this quote belongs to ' + label + ' or to ' +
          [...new Set(quote.others.map(o => o.collectionTitle + ' ' + o.number + (o.subLetter || '')))].join(' or ') +
          ', so it is checked against each. ' + result.quote.detail;
        result.verdict = 'unknown';
      } else if (v === 'not_in_hadith' || v === 'arabic_differs') result.verdict = 'problem';
      else if (v === 'worded_differently') result.verdict = 'unknown';
    }
    return result;
  }

  // Runs every lookup the citations need, in batches of at most
  // MAX_REFS_PER_LOOKUP, and returns one lookup state for buildHadithResult.
  async function runLookup(citations, lookupFn) {
    const refs = [...new Set(citations.flatMap(referenceCandidates))];
    const state = { status: 'ok', records: new Map(), missing: new Set() };
    if (!refs.length) return state;
    let failures = 0, lastError = null;
    for (let i = 0; i < refs.length; i += MAX_REFS_PER_LOOKUP) {
      const chunk = refs.slice(i, i + MAX_REFS_PER_LOOKUP);
      try {
        const res = await lookupFn(chunk);
        for (const rec of (res && res.data) || []) state.records.set(recordKey(rec), rec);
        for (const ref of (res && res.missing) || []) state.missing.add(ref);
      } catch (e) {
        failures++;
        lastError = e;
      }
    }
    if (failures && failures * MAX_REFS_PER_LOOKUP >= refs.length) {
      return { status: 'unavailable', reason: (lastError && lastError.message) || 'the lookup failed.' };
    }
    return state;
  }

  // Shared by every caller.
  //   options.lookup      async (refs: string[]) => ({ data, missing }); omit
  //                       for no reference check.
  //   options.offReason   when set and no lookup is given, the reference
  //                       check reports "off" with this reason.
  //   options.hadeethEnc  true to add the HadeethEnc hint where useful
  //                       (CLI/MCP default). The extension never sets it.
  //   options.fetch       fetch implementation for HadeethEnc (tests pass a
  //                       recorded one).
  async function checkHadithText(text, options) {
    const opts = options || {};
    const citations = findHadithCitations(text);
    if (!citations.length) return [];
    let lookup;
    if (typeof opts.lookup === 'function') lookup = await runLookup(citations, opts.lookup);
    else if (opts.offReason) lookup = { status: 'off', reason: opts.offReason };
    else lookup = { status: 'unavailable', reason: 'no reference lookup is configured.' };

    const results = citations.map(c => buildHadithResult(c, text, lookup));
    if (opts.hadeethEnc) {
      for (const r of results) {
        if (!r.quotedPhrase) continue;
        const matched = r.reference.status === 'found' && r.quote && r.quote.verdict === 'matches';
        if (matched) continue;
        r.hadeethEnc = await verifyQuotedPhrase(r.quotedPhrase, { fetch: opts.fetch, citedCollectionId: r.collectionId, citedCollectionTitle: r.collectionTitle });
      }
    }
    return results;
  }

  // One plain-language summary of a result, shared by every surface so the
  // extension, the CLI and the MCP server word the same verdict the same way.
  function describeHadithResult(r) {
    const ref = r.reference || {};
    const badge = r.verdict === 'ok' ? '✓' : r.verdict === 'problem' ? '!' : '?';
    let label;
    if (ref.status === 'not_found') label = 'NOT FOUND ON SUNNAH.COM';
    else if (ref.status === 'found') {
      const v = r.quote && r.quote.verdict;
      label = r.quote && r.quote.unclear ? 'UNCLEAR WHICH CITATION IS QUOTED'
        : v === 'matches' ? (r.quote.language === 'ar' ? 'ARABIC MATCHES' : 'WORDING MATCHES')
        : v === 'worded_differently' ? 'WORDED DIFFERENTLY'
        : v === 'not_in_hadith' ? 'WORDS NOT IN THIS HADITH'
        : v === 'arabic_differs' ? 'ARABIC DIFFERS'
        : 'REFERENCE FOUND';
    } else if (ref.status === 'not_checkable') label = 'CANNOT CHECK THIS NUMBERING';
    else if (ref.status === 'off') label = 'NOT CHECKED (ONLINE CHECK OFF)';
    else label = 'REFERENCE CHECK UNAVAILABLE';
    const lines = [ref.reason];
    if (r.quote) lines.push(r.quote.detail);
    for (const g of r.grades || []) lines.push(formatGrade(g));
    if ((r.grades || []).length) lines.push(GRADES_NOTE);
    if (r.hadeethEnc && r.hadeethEnc.status === 'similar_wording_found') lines.push(r.hadeethEnc.reason);
    const linkLabel = ref.status === 'found' ? 'View on Sunnah.com' : ref.status === 'not_found' ? 'Open ' + r.collectionTitle + ' on Sunnah.com' : 'Open on Sunnah.com';
    return { badge, label, lines: lines.filter(Boolean), link: r.link, linkLabel };
  }

  return {
    findHadithCitations,
    checkHadithText,
    buildHadithResult,
    runLookup,
    referenceCandidates,
    sunnahLink,
    citationLink,
    compareQuote,
    verifyQuotedPhrase,
    describeHadithResult,
    formatGrade,
    GRADES_NOTE,
    collectionsInAttribution,
    cleanBody,
    SUNNAH_SOURCE,
    HADEETH_ENC_SOURCE,
    MAX_REFS_PER_LOOKUP,
    init,
    HadithTextTooLongError,
    MAX_TEXT_LENGTH,
    get ready() { return !!window.HADITH_COLLECTIONS; },
  };
})();
