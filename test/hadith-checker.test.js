// Automated regression suite for the hadith citation engine
// (hadith-checker.js). Plain Node assertions - run with:
// node test/hadith-checker.test.js
//
// Fully offline. The Sunnah.com reference check and the HadeethEnc hint run
// against responses recorded from the real services (test/fixtures/), so
// the suite is deterministic and never calls a live API.
//
// Mirrors checker.test.js's own discipline exactly: one test per format
// variant, real edge cases, and false-positive guards against text that
// LOOKS like a hadith citation but isn't - not just happy-path coverage.

const fs = require('fs');
const path = require('path');

global.window = global;
require(path.join(__dirname, '../extension/hadith-data.js'));
require(path.join(__dirname, '../extension/hadith-checker.js'));

const C = window.GroundTruthHadithChecker;

let pass = 0, fail = 0;
const failures = [];
const pending = []; // check() queues async work here; run() awaits it all in order at the end

// Async-aware by design: checkHadithText is async (it awaits the lookup),
// so a synchronous try/catch around it would never see a rejected promise. check() always awaits fn() (a plain synchronous
// fn() resolves immediately, so this costs nothing for the majority of
// tests that don't touch the network) - queued here rather than awaited
// immediately at each call site, so a single `node test.js` run stays a
// flat list of check(...) calls in file order, exactly like every other
// test file in this project, with the async plumbing isolated to run().
function check(label, fn) {
  pending.push(async () => {
    try {
      await fn();
      pass++;
    } catch (e) {
      fail++;
      failures.push({ label, error: e.message });
    }
  });
}

function assertEqual(actual, expected, msg) {
  if (actual !== expected) throw new Error((msg || 'assertion failed') + `: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

// ---------------------------------------------------------------------------
// 1. Real-world format variants
// ---------------------------------------------------------------------------

check('plain "Collection N" form: "Sahih al-Bukhari 1234"', () => {
  const r = C.findHadithCitations('The Prophet said this, per Sahih al-Bukhari 1234.');
  assertEqual(r.length, 1);
  assertEqual(r[0].collectionId, 'bukhari');
  assertEqual(r[0].collection, 'Bukhari');
  assertEqual(r[0].number, 1234);
  assertEqual(r[0].book, undefined, 'no book number in this form');
  assertEqual(r[0].subLetter, undefined, 'no sub-hadith letter in this form');
});

check('"Book N, Hadith M" form: "Sunan Abu Dawud, Book 3, Hadith 45"', () => {
  const r = C.findHadithCitations('See Sunan Abu Dawud, Book 3, Hadith 45 for details.');
  assertEqual(r.length, 1);
  assertEqual(r[0].collectionId, 'abudawud');
  assertEqual(r[0].collection, 'Abu Dawud');
  assertEqual(r[0].book, 3);
  assertEqual(r[0].number, 45);
  assertEqual(r[0].raw, 'Sunan Abu Dawud, Book 3, Hadith 45', 'the raw span must cover the full book+hadith citation, not just a fragment');
});

check('lettered sub-hadith suffix: "Muslim 2564a"', () => {
  const r = C.findHadithCitations('This is narrated in Muslim 2564a.');
  assertEqual(r.length, 1);
  assertEqual(r[0].collectionId, 'muslim');
  assertEqual(r[0].number, 2564);
  assertEqual(r[0].subLetter, 'a');
});

check('narrator format: "narrated by Abu Hurairah, [collection]..." - narrator captured, not used for existence', () => {
  const r = C.findHadithCitations('It was narrated by Abu Hurairah that the Prophet said something, per Sahih al-Bukhari 5678.');
  assertEqual(r.length, 1);
  assertEqual(r[0].narrator, 'Abu Hurairah');
  assertEqual(r[0].collectionId, 'bukhari');
  assertEqual(r[0].number, 5678);
});

// ---------------------------------------------------------------------------
// 2. All six canonical collections (Kutub al-Sittah), common spelling variants
// ---------------------------------------------------------------------------

check('Bukhari: recognized via "Sahih al-Bukhari", "Al-Bukhari", and bare "Bukhari"', () => {
  assertEqual(C.findHadithCitations('Sahih al-Bukhari 1')[0].collectionId, 'bukhari');
  assertEqual(C.findHadithCitations('Al-Bukhari 1')[0].collectionId, 'bukhari');
  assertEqual(C.findHadithCitations('Bukhari 1')[0].collectionId, 'bukhari');
});

check('Muslim: recognized via "Sahih Muslim" and bare "Muslim"', () => {
  assertEqual(C.findHadithCitations('Sahih Muslim 1')[0].collectionId, 'muslim');
  assertEqual(C.findHadithCitations('Muslim 1')[0].collectionId, 'muslim');
});

check('Abu Dawud: recognized via "Sunan Abu Dawud" and the alternate transliteration "Abu Dawood"', () => {
  assertEqual(C.findHadithCitations('Sunan Abu Dawud 1')[0].collectionId, 'abudawud');
  assertEqual(C.findHadithCitations('Abu Dawood 1')[0].collectionId, 'abudawud');
});

check("Tirmidhi: recognized via \"Jami' at-Tirmidhi\" (straight apostrophe) and bare \"Tirmidhi\"", () => {
  assertEqual(C.findHadithCitations("Jami' at-Tirmidhi 1")[0].collectionId, 'tirmidhi');
  assertEqual(C.findHadithCitations('Tirmidhi 1')[0].collectionId, 'tirmidhi');
});

check('Tirmidhi: curly-apostrophe variant "Jami’ at-Tirmidhi" also recognized (AI chat UIs auto-curl quotes)', () => {
  assertEqual(C.findHadithCitations('Jami’ at-Tirmidhi 1')[0].collectionId, 'tirmidhi');
});

check("An-Nasa'i: recognized with AND without the apostrophe (\"An-Nasa'i\" vs \"An-Nasai\")", () => {
  assertEqual(C.findHadithCitations("An-Nasa'i 1")[0].collectionId, 'nasai');
  assertEqual(C.findHadithCitations('An-Nasai 1')[0].collectionId, 'nasai');
  assertEqual(C.findHadithCitations("An-Nasa'i 1")[0].collection, "An-Nasa'i", 'the display name is always the canonical spelling regardless of which input variant matched');
});

check('Ibn Majah: recognized via "Sunan Ibn Majah" and bare "Ibn Majah"', () => {
  assertEqual(C.findHadithCitations('Sunan Ibn Majah 1')[0].collectionId, 'ibnmajah');
  assertEqual(C.findHadithCitations('Ibn Majah 1')[0].collectionId, 'ibnmajah');
});

// ---------------------------------------------------------------------------
// 3. Keyword-number variants ("Hadith N", "No. N", "#N", combined "Hadith no. N")
// ---------------------------------------------------------------------------

check('keyword form "Collection, Hadith N"', () => {
  const r = C.findHadithCitations('Sahih Muslim, Hadith 45 is well known.');
  assertEqual(r.length, 1);
  assertEqual(r[0].number, 45);
});

check('combined keyword form "Collection, Hadith no. N" (regression: "Hadith" and "no." must compose, not just match alone)', () => {
  // Regression: an earlier version of keywordNumberRe only recognized ONE
  // of "Hadith" / "No." as the keyword, never both together - "Hadith no."
  // failed to match at all, because after consuming "Hadith" the regex
  // expected a digit next and instead found "no.", which isn't a digit.
  const r = C.findHadithCitations('Tirmidhi, Hadith no. 3956 discusses this.');
  assertEqual(r.length, 1);
  assertEqual(r[0].collectionId, 'tirmidhi');
  assertEqual(r[0].number, 3956);
});

check('hash form "Collection #N"', () => {
  const r = C.findHadithCitations('Bukhari #7 is a famous hadith.');
  assertEqual(r.length, 1);
  assertEqual(r[0].number, 7);
});

check('case-insensitive: lowercase "sahih al-bukhari 1234" still recognized', () => {
  const r = C.findHadithCitations('sahih al-bukhari 1234 is often cited.');
  assertEqual(r.length, 1);
  assertEqual(r[0].collectionId, 'bukhari');
  assertEqual(r[0].collection, 'Bukhari', 'the display name is always canonically-cased, regardless of input casing');
});

// ---------------------------------------------------------------------------
// 4. Multiple citations / narrator variants / edge cases
// ---------------------------------------------------------------------------

check('multiple citations in one message, correctly separated and ordered', () => {
  const r = C.findHadithCitations('Sunan an-Nasa\'i 1500 and An-Nasai 1600 and Sunan Ibn Majah, Book 1, Hadith 1.');
  assertEqual(r.length, 3);
  assertEqual(r[0].number, 1500);
  assertEqual(r[1].number, 1600);
  assertEqual(r[2].collectionId, 'ibnmajah');
  assertEqual(r[2].book, 1);
});

check('"on the authority of X" narrator form, including an "ibn" middle name', () => {
  const r = C.findHadithCitations('On the authority of Anas ibn Malik, Sahih Muslim 45 states this.');
  assertEqual(r[0].narrator, 'Anas ibn Malik');
});

check('"reported by X" narrator form', () => {
  const r = C.findHadithCitations('Reported by Aisha in Sunan Ibn Majah 200.');
  assertEqual(r[0].narrator, 'Aisha');
});

check('narrator name with a hyphenated "al-" component: "Abu Sa\'id al-Khudri"', () => {
  const r = C.findHadithCitations("Narrated by Abu Sa'id al-Khudri, per Muslim 900.");
  assertEqual(r[0].narrator, "Abu Sa'id al-Khudri");
});

check('narrator capture does not swallow trailing lowercase prose words', () => {
  // Regression: the narrator regex used to keep matching one word too far,
  // e.g. capturing "Abu Hurairah that" instead of stopping at "Abu
  // Hurairah" - the ordinary word "that" is not part of anyone's name.
  const r = C.findHadithCitations('It was narrated by Abu Hurairah that the Prophet said something, per Sahih al-Bukhari 5678.');
  assertEqual(r[0].narrator, 'Abu Hurairah');
});

check('no narrator field when none is mentioned', () => {
  const r = C.findHadithCitations('Sahih al-Bukhari 1234 is often cited with no narrator mentioned.');
  assertEqual(r[0].narrator, undefined);
});

check('narrator mention does not leak across a sentence boundary into an unrelated later citation', () => {
  // "Narrated by Aisha." ends its own sentence. The Bukhari citation in the
  // NEXT sentence has nothing to do with her - attaching her name to it
  // would be a fabricated attribution, the exact kind of unverifiable claim
  // this whole project exists to catch.
  const r = C.findHadithCitations('Narrated by Aisha. Separately, Sahih al-Bukhari 1234 discusses something else entirely.');
  assertEqual(r.length, 1);
  assertEqual(r[0].narrator, undefined, 'a narrator mentioned in a PRIOR, already-ended sentence must not attach to a later, unrelated citation');
});

check('subLetter is undefined (not an empty string) when no sub-hadith letter is present', () => {
  const r = C.findHadithCitations('Sahih al-Bukhari 1234 has no sub-letter.');
  if (r[0].subLetter !== undefined) throw new Error('expected subLetter to be exactly undefined, got: ' + JSON.stringify(r[0].subLetter));
});

// ---------------------------------------------------------------------------
// 5. False-positive guards: text that LOOKS like a hadith citation but isn't
// ---------------------------------------------------------------------------

check('"Sahih International" (a common Quran TRANSLATION credit) is not mistaken for a Bukhari citation', () => {
  const r = C.findHadithCitations('Sahih International translation renders this verse clearly.');
  assertEqual(r.length, 0, '"Sahih International" must not match the Bukhari collection variants just because it starts with "Sahih"');
});

check('"Ibn Taymiyyah" (an unrelated scholar) is not mistaken for the "Ibn Majah" collection', () => {
  const r = C.findHadithCitations('Ibn Taymiyyah wrote extensively on this topic in his 1234-page treatise.');
  assertEqual(r.length, 0, '"Ibn Taymiyyah" must not collide with "Ibn Majah" - they only share the word "Ibn"');
});

check('a collection name with no number anywhere nearby produces zero results', () => {
  const r = C.findHadithCitations('Bukhari is one of the most respected muhaddithun in Islamic history.');
  assertEqual(r.length, 0);
});

check('birth/death year range in parentheses is not mistaken for a hadith number: "al-Bukhari (810-870 CE)"', () => {
  // A dash-joined second number right after means this is a date SPAN, not
  // a hadith number - a real, plausible trap in any AI-written scholar bio.
  const r = C.findHadithCitations('Imam al-Bukhari (810-870 CE) compiled his collection over sixteen years.');
  assertEqual(r.length, 0, '(810-870 CE) is a lifespan, not a hadith citation');
});

check('a year range written with an en dash or an em dash is not mistaken for a hadith number either', () => {
  // AI answers usually write year ranges with an en dash (U+2013), not a
  // hyphen. Each of these was detected as a citation (bukhari:810,
  // muslim:815, bukhari:194) before the guard accepted both dashes.
  for (const text of [
    'Imam al-Bukhari (810\u2013870 CE) compiled his collection over sixteen years.',
    'Imam Muslim (815\u2013875) studied in Nishapur.',
    'Bukhari (194\u2013256 AH) travelled widely.',
    'Imam al-Bukhari (810 \u2014 870 CE) compiled his collection.',
  ]) {
    assertEqual(C.findHadithCitations(text).length, 0, JSON.stringify(text) + ' is a lifespan, not a hadith citation');
  }
});

check('ordinary prose with the word "Muslim" or "Bukhari" and a number is not a citation', () => {
  // Found in review: each of these was read as a citation and badged on AI
  // chat pages.
  for (const text of [
    'Salah is performed by every Muslim 5 times a day.',
    'Prayer is obligatory on every adult Muslim, 5 times daily.',
    'Zakat obliges every Muslim 2.5% of savings.',
    'Duties of a Muslim\n1. Prayer',
    'Imam al-Bukhari (194/810 - 256/870) compiled his collection.',
    'Rights of the Muslim\n(1) To greet him',
    'Islam asks the Muslim 5 times a day to pray.',
  ]) {
    assertEqual(C.findHadithCitations(text).length, 0, JSON.stringify(text) + ' is not a hadith citation');
  }
});

check('a number that describes a collection (its size, volumes, or a list position) is not a citation', () => {
  // Oracle: by their plain meaning these sentences cite no hadith.
  for (const text of [
    'Sahih al-Bukhari (7,563 hadiths) and Sahih Muslim (7,500 hadiths)',
    'Sahih al-Bukhari, 7,563 hadiths',
    'Sunan Abu Dawud (4,800 hadith)',
    'Sahih al-Bukhari (9 volumes, Darussalam)',
    'The six books:\n1. Sahih al-Bukhari\n2. Sahih Muslim\n3. Sunan Abu Dawud\n4. Jami at-Tirmidhi\n5. Sunan an-Nasa\'i\n6. Sunan Ibn Majah',
  ]) {
    assertEqual(C.findHadithCitations(text).length, 0, JSON.stringify(text) + ' cites no hadith');
  }
});

check('real citations followed by "Book", "chapter", a compact list or other Unicode spaces are still found', () => {
  // Oracle: each is a plain citation, so it must be detected (a missed one is
  // never checked and shows no warning).
  const ids = t => C.findHadithCitations(t).map(c => c.collectionId + ':' + c.number).join(',');
  assertEqual(ids('Sahih al-Bukhari 1 Book 1, Hadith 1'), 'bukhari:1');
  assertEqual(ids('Sahih al-Bukhari 1 Book of Revelation'), 'bukhari:1');
  assertEqual(ids('Sahih Muslim 223 chapter on purity'), 'muslim:223');
  assertEqual(ids('Sahih al-Bukhari 1\nBook 1'), 'bukhari:1');
  assertEqual(ids('Sahih Muslim 223,224'), 'muslim:223');
  assertEqual(ids('Sahih al-Bukhari 1 hadith is famous'), 'bukhari:1');
  assertEqual(ids('Sahih Muslim 8 hadith states that deeds are by intentions'), 'muslim:8');
  assertEqual(ids('Sahih al-Bukhari 1 hadith: actions are by intentions'), 'bukhari:1');
  assertEqual(ids('Sahih al-Bukhari\u202f1'), 'bukhari:1', 'a narrow no-break space');
  assertEqual(ids('Sahih Muslim\u00a0223'), 'muslim:223', 'a no-break space');
});

check('real citations with a full or bare collection name are still found', () => {
  const ids = t => C.findHadithCitations(t).map(c => c.collectionId + ':' + c.number + (c.subLetter || '')).join(',');
  assertEqual(ids('See Sahih Muslim 5027.'), 'muslim:5027');
  assertEqual(ids('This is reported (Muslim 2564a).'), 'muslim:2564a');
  assertEqual(ids('Bukhari 1'), 'bukhari:1');
  assertEqual(ids('See Muslim\u00a0223.'), 'muslim:223', 'a non-breaking space, as web pages often write it');
  assertEqual(ids('Reported by Bukhari 6018 and Muslim 47.'), 'bukhari:6018,muslim:47');
  // A colon that introduces the hadith's words, as AI answers often write it.
  assertEqual(ids('Sahih Muslim 5027: "The best among you are those who learn the Qur\'an and teach it."'), 'muslim:5027');
  assertEqual(ids('Sahih al-Bukhari 1: The Prophet said deeds are judged by intentions.'), 'bukhari:1');
  assertEqual(ids('Muslim 223: "Cleanliness is half of faith."'), 'muslim:223');
});

check('a single Hijri/Gregorian year suffix directly after the number is not mistaken for a hadith number: "Bukhari (194 AH)"', () => {
  const r = C.findHadithCitations('Imam Bukhari (194 AH) was born in Bukhara.');
  assertEqual(r.length, 0, '(194 AH) is a birth year, not a hadith citation');
});

check('a number followed by a colon is not mistaken for a bare hadith number (guards against colliding with an unrelated N:N-style reference)', () => {
  const r = C.findHadithCitations('Many Muslim 5:3 scholars would disagree with that framing.');
  assertEqual(r.length, 0, 'a number immediately followed by ":N" belongs to a different citation grammar entirely');
});

check('ordinary text with no hadith mention at all produces zero results', () => {
  const r = C.findHadithCitations('This is just a normal sentence about patience and gratitude, no reference at all.');
  assertEqual(r.length, 0);
});

check('a bare number with no collection name anywhere near it is never detected (undecided/out-of-scope per the build plan, not a bug)', () => {
  const r = C.findHadithCitations('Hadith 45 discusses the importance of intentions.');
  assertEqual(r.length, 0, 'a hadith number with NO collection name is explicitly not handled in v1 - see the build plan\'s open questions');
});

// ---------------------------------------------------------------------------
// 6. Sunnah.com reference check, against RECORDED Sunnah.com responses
// (test/fixtures/sunnah-refs.json). No network: the lookup below answers
// from the fixture, exactly as the lookup service or the user's own key
// would, and records every reference it was asked for.
// ---------------------------------------------------------------------------

const SUNNAH = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/sunnah-refs.json'), 'utf8'));
const SUNNAH_RECORDS = new Map(SUNNAH.data.map(h => [h.collection + ':' + h.hadithNumber, h]));

function recordedLookup() {
  const calls = [];
  const fn = async (refs) => {
    calls.push(refs.slice());
    return {
      data: refs.filter(r => SUNNAH_RECORDS.has(r)).map(r => SUNNAH_RECORDS.get(r)),
      missing: refs.filter(r => !SUNNAH_RECORDS.has(r)),
    };
  };
  fn.calls = calls;
  return fn;
}

// The ten real AI-style passages from the planning sample, with what each
// should produce. S1-S3, S5, S10: correct. S4: right hadith, another English
// translation. S6: one Arabic word changed. S7: a Bukhari hadith cited as
// Muslim. S8: Muslim 223's words cited as Bukhari 1. S9: a made-up number.
const SAMPLES = [
  { id: 'S1', text: 'Narrated Abu Sa\'id bin Al-Mu\'alla: the Prophet said, "I will teach you a Sura which is the greatest Sura in the Qur\'an, before you leave the Mosque." (Sahih al-Bukhari 4474)', ref: 'found', quote: 'matches', verdict: 'ok' },
  { id: 'S2', text: 'Allah\'s Messenger said, "Search for the Night of Qadr in the odd nights of the last ten days of Ramadan." (Sahih al-Bukhari 2017)', ref: 'found', quote: 'matches', verdict: 'ok' },
  { id: 'S3', text: 'Abu Darda\' reported the Prophet as saying: "If anyone learns by heart the first ten verses of the Surah al-Kahf, he will be protected from the Dajjal." (Sahih Muslim 809a)', ref: 'found', quote: 'matches', verdict: 'ok' },
  { id: 'S4', text: 'The Prophet said, "Actions are but by intentions, and every man shall have only that which he intended." (Sahih al-Bukhari 1)', ref: 'found', quote: 'worded_differently', verdict: 'unknown' },
  { id: 'S5', text: 'The Prophet said: "إِنَّمَا الأَعْمَالُ بِالنِّيَّاتِ، وَإِنَّمَا لِكُلِّ امْرِئٍ مَا نَوَى" (Sahih al-Bukhari 1)', ref: 'found', quote: 'matches', verdict: 'ok' },
  { id: 'S6', text: 'The Prophet said: "إنما الأعمال بالنوايا وإنما لكل امرئ ما نوى" (Sahih al-Bukhari 1)', ref: 'found', quote: 'arabic_differs', verdict: 'problem' },
  { id: 'S7', text: 'The Prophet said, "The best among you are those who learn the Qur\'an and teach it." (Sahih Muslim 5027)', ref: 'not_found', quote: null, verdict: 'problem' },
  { id: 'S8', text: 'The Prophet said, "Cleanliness is half of faith." (Sahih al-Bukhari 1)', ref: 'found', quote: 'not_in_hadith', verdict: 'problem' },
  { id: 'S9', text: 'The Prophet said, "Smile at your brother, for it is charity that opens the doors of Paradise." (Sahih al-Bukhari 9999)', ref: 'not_found', quote: null, verdict: 'problem' },
  { id: 'S10', text: 'The Prophet said, "Seeking knowledge is a duty upon every Muslim." (Sunan Ibn Majah 224)', ref: 'found', quote: 'matches', verdict: 'ok' },
];

for (const s of SAMPLES) {
  check(`sample ${s.id}: reference ${s.ref}, quote ${s.quote || 'not compared'}, verdict ${s.verdict}`, async () => {
    const r = await C.checkHadithText(s.text, { lookup: recordedLookup() });
    assertEqual(r.length, 1);
    assertEqual(r[0].reference.status, s.ref, 'reference status');
    assertEqual(r[0].quote ? r[0].quote.verdict : null, s.quote, 'quote verdict');
    assertEqual(r[0].verdict, s.verdict, 'overall verdict');
  });
}

check('S6: the changed Arabic word is named, with the word Sunnah.com has instead', async () => {
  const r = await C.checkHadithText(SAMPLES[5].text, { lookup: recordedLookup() });
  const d = r[0].quote.detail;
  if (!d.includes('بالنوايا') || !d.includes('بالنيات')) throw new Error('expected both words in the detail, got: ' + d);
  if (!r[0].quote.wordDiff.some(w => w.type === 'extra' && w.word === 'بالنوايا')) throw new Error('expected the changed word in wordDiff');
});

check('S7: "Sahih Muslim has no hadith numbered 5027 on Sunnah.com", tried with and without the letter', async () => {
  const r = await C.checkHadithText(SAMPLES[6].text, { lookup: recordedLookup() });
  if (!/Sahih Muslim has no hadith numbered 5027 on Sunnah\.com/.test(r[0].reference.reason)) throw new Error('got: ' + r[0].reference.reason);
  assertEqual(r[0].link, 'https://sunnah.com/muslim', 'a missing number links the collection page, not a dead hadith page');
});

check('S4: "worded differently" shows Sunnah.com\'s English to compare, never an error mark', async () => {
  const r = await C.checkHadithText(SAMPLES[3].text, { lookup: recordedLookup() });
  if (!/reward of deeds depends upon the intentions/.test(r[0].quote.sourceText)) throw new Error('expected Sunnah.com English in sourceText');
  assertEqual(C.describeHadithResult(r[0]).badge, '?');
});

check('a short quote in another common translation of a famous hadith is "worded differently" (?), never "!"', async () => {
  // Found in review: these well-known English renderings share only one to
  // three key words with Sunnah.com's translation (Bukhari 1: "The reward of
  // deeds depends upon the intentions..."; Bukhari 13: "None of you will have
  // faith till he wishes for his (Muslim) brother what he likes for
  // himself"), and were marked "! WORDS NOT IN THIS HADITH".
  for (const text of [
    'The Prophet said: "Actions are judged by intentions." (Sahih al-Bukhari 1)',
    'The Prophet said: "Verily, actions are judged by intentions." (Sahih al-Bukhari 1)',
    'The Prophet said: "None of you truly believes until he loves for his brother what he loves for himself" (Sahih al-Bukhari 13)',
  ]) {
    const r = await C.checkHadithText(text, { lookup: recordedLookup() });
    assertEqual(r[0].reference.status, 'found', text);
    assertEqual(r[0].quote && r[0].quote.verdict, 'worded_differently', text);
    assertEqual(r[0].verdict, 'unknown', text);
    assertEqual(C.describeHadithResult(r[0]).badge, '?', text);
  }
  const madeUp = await C.checkHadithText('The Prophet said: "Whoever eats dates on Friday will enter paradise without reckoning" (Sahih al-Bukhari 1)', { lookup: recordedLookup() });
  assertEqual(madeUp[0].quote.verdict, 'not_in_hadith', 'a made-up quote is still "!"');
  assertEqual(C.describeHadithResult(madeUp[0]).badge, '!');
});

check('lettered Muslim number: "Muslim 809a" asks Sunnah.com for "muslim:809 a" (their spelling), not "809a"', async () => {
  const lookup = recordedLookup();
  const r = await C.checkHadithText('See Sahih Muslim 809a.', { lookup });
  assertEqual(lookup.calls[0].join(','), 'muslim:809 a');
  assertEqual(r[0].reference.status, 'found');
  assertEqual(r[0].link, 'https://sunnah.com/muslim:809a');
});

check('bare Muslim number: "Muslim 809" falls back to "809 a" when plain "809" does not exist, and says so', async () => {
  const lookup = recordedLookup();
  const r = await C.checkHadithText('See Sahih Muslim 809.', { lookup });
  assertEqual(lookup.calls[0].join(','), 'muslim:809,muslim:809 a');
  assertEqual(r[0].reference.status, 'found');
  assertEqual(r[0].reference.hadithNumber, '809 a');
  if (!/numbers this narration "809 a"/.test(r[0].reference.reason)) throw new Error('expected the numbering note, got: ' + r[0].reference.reason);
});

check('a reference with no quote nearby: found, with link, verdict ok', async () => {
  const r = await C.checkHadithText('This is in Sahih al-Bukhari 5027.', { lookup: recordedLookup() });
  assertEqual(r[0].reference.status, 'found');
  assertEqual(r[0].quote, null);
  assertEqual(r[0].verdict, 'ok');
  assertEqual(r[0].link, 'https://sunnah.com/bukhari:5027');
});

check('the lookup is only ever sent references ("collection:number"), never page text', async () => {
  const lookup = recordedLookup();
  await C.checkHadithText(SAMPLES.map(s => s.text).join('\n'), { lookup });
  const all = lookup.calls.flat();
  if (!all.length) throw new Error('expected lookups');
  for (const ref of all) if (!/^[a-z0-9]+:\d{1,5}( [a-z])?$/.test(ref)) throw new Error('lookup was sent something that is not a reference: ' + JSON.stringify(ref));
});

check('lookups are batched at most 20 references per request', async () => {
  const lookup = recordedLookup();
  const text = Array.from({ length: 25 }, (_, i) => 'Sahih al-Bukhari ' + (i + 100) + '.').join(' ');
  await C.checkHadithText(text, { lookup });
  assertEqual(lookup.calls.length, 2);
  assertEqual(lookup.calls[0].length, 20);
  assertEqual(lookup.calls[1].length, 5);
});

check('no lookup configured: "reference check unavailable" with the Sunnah.com link, never a guessed verdict', async () => {
  const r = await C.checkHadithText('Sahih al-Bukhari 1234 says something.');
  assertEqual(r[0].reference.status, 'unavailable');
  assertEqual(r[0].verdict, 'unknown');
  assertEqual(r[0].link, 'https://sunnah.com/bukhari:1234');
  if (!/Reference check unavailable/.test(r[0].reference.reason)) throw new Error('got: ' + r[0].reference.reason);
  assertEqual(C.describeHadithResult(r[0]).linkLabel, 'Open on Sunnah.com');
});

check('the lookup failing (service down) gives the same "unavailable" result, not an error and not "not found"', async () => {
  const r = await C.checkHadithText('Sahih al-Bukhari 1 and Sahih Muslim 5027.', { lookup: async () => { throw new Error('could not reach the lookup service'); } });
  assertEqual(r.length, 2);
  for (const x of r) {
    assertEqual(x.reference.status, 'unavailable');
    assertEqual(x.verdict, 'unknown');
  }
  if (!/could not reach the lookup service/.test(r[0].reference.reason)) throw new Error('expected the reason to be passed through, got: ' + r[0].reference.reason);
});

check('online check switched off: reported as "off", with the link', async () => {
  const r = await C.checkHadithText('Sahih al-Bukhari 1.', { offReason: 'the online reference check is switched off.' });
  assertEqual(r[0].reference.status, 'off');
  assertEqual(C.describeHadithResult(r[0]).label, 'NOT CHECKED (ONLINE CHECK OFF)');
});

check('an in-book "Book 3, Hadith 45" reference is never looked up as hadith 45; it links that book', async () => {
  const lookup = recordedLookup();
  const r = await C.checkHadithText('See Sunan Abu Dawud, Book 3, Hadith 45 for details.', { lookup });
  assertEqual(lookup.calls.length, 0, 'no lookup for an in-book reference');
  assertEqual(r[0].reference.status, 'not_checkable');
  assertEqual(r[0].link, 'https://sunnah.com/abudawud/3');
});

check('old USC-MSA "Volume 1, Book 2, Hadith 8" numbering is detected and reported as not checkable, not read as hadith 8', async () => {
  const lookup = recordedLookup();
  const r = await C.checkHadithText('Sahih al-Bukhari, Volume 1, Book 2, Hadith 8 says so.', { lookup });
  assertEqual(r.length, 1);
  assertEqual(r[0].numbering, 'usc-msa');
  assertEqual(r[0].volume, 1);
  assertEqual(r[0].reference.status, 'not_checkable');
  assertEqual(lookup.calls.length, 0);
});

check('sunnahLink writes Sunnah.com\'s spaced letter joined, as their links do', () => {
  assertEqual(C.sunnahLink('muslim', '809 a'), 'https://sunnah.com/muslim:809a');
  assertEqual(C.sunnahLink('bukhari', 1), 'https://sunnah.com/bukhari:1');
});

check('every detected citation carries a Sunnah.com link even before any lookup', () => {
  for (const c of C.findHadithCitations('Bukhari 1, Muslim 2564a and Sunan Ibn Majah 224.')) {
    if (!/^https:\/\/sunnah\.com\//.test(C.citationLink(c))) throw new Error('no link for ' + c.raw);
  }
});

// ---------------------------------------------------------------------------
// 6a. Grades: shown only with the grader's name, in the grader's own words,
// never as Ground Truth's own verdict
// ---------------------------------------------------------------------------

check('Ibn Majah 224: the grade is shown with its grader, word for word as Sunnah.com lists it', async () => {
  const r = await C.checkHadithText(SAMPLES[9].text, { lookup: recordedLookup() });
  assertEqual(r[0].grades.length, 1);
  assertEqual(r[0].grades[0].gradedBy, 'Darussalam');
  assertEqual(C.formatGrade(r[0].grades[0]), "Grade (Darussalam): Chain is Da'if Jaddan (very weak)");
  const lines = C.describeHadithResult(r[0]).lines;
  if (!lines.includes("Grade (Darussalam): Chain is Da'if Jaddan (very weak)")) throw new Error('grade line missing: ' + lines.join(' | '));
  if (!lines.includes(C.GRADES_NOTE)) throw new Error('the "Ground Truth does not grade hadith" note must accompany any grade');
});

check('a weak-chain grade never changes the verdict: the quote matches, so the badge is still ✓', async () => {
  const r = await C.checkHadithText(SAMPLES[9].text, { lookup: recordedLookup() });
  assertEqual(r[0].verdict, 'ok');
});

check('Bukhari\'s ungraded "Sahih" is shown naming the collection as its source: "Grade: Sahih (al-Bukhari\'s own collection)"', async () => {
  const r = await C.checkHadithText('Sahih al-Bukhari 1.', { lookup: recordedLookup() });
  assertEqual(r[0].grades.length, 1);
  assertEqual(r[0].grades[0].gradedBy, null);
  assertEqual(C.formatGrade(r[0].grades[0]), "Grade: Sahih (al-Bukhari's own collection)");
  const lines = C.describeHadithResult(r[0]).lines;
  if (!lines.includes("Grade: Sahih (al-Bukhari's own collection)")) throw new Error('grade line missing: ' + lines.join(' | '));
  if (!lines.includes(C.GRADES_NOTE)) throw new Error('the note must accompany any grade');
});

check('Muslim\'s ungraded "Sahih" (809 a) reads "Grade: Sahih (Muslim\'s own collection)"', async () => {
  const r = await C.checkHadithText('Sahih Muslim 809a.', { lookup: recordedLookup() });
  assertEqual(C.formatGrade(r[0].grades[0]), "Grade: Sahih (Muslim's own collection)");
});

check('an ungraded grade in any OTHER collection is still not shown (no grader, no collection source)', async () => {
  const rec = { collection: 'ibnmajah', hadithNumber: '1', bookNumber: '1', hadith: [{ lang: 'en', body: '<p>It\'s water is purifying.</p>', grades: [{ graded_by: null, grade: 'Sahih' }] }] };
  const r = await C.checkHadithText('Sunan Ibn Majah 1.', { lookup: async () => ({ data: [rec], missing: [] }) });
  assertEqual(r[0].reference.status, 'found');
  assertEqual(r[0].grades.length, 0);
});

check('Al-Albani\'s grade on Abu Dawud 4031 is shown under his name', async () => {
  const r = await C.checkHadithText('Sunan Abi Dawud 4031.', { lookup: recordedLookup() });
  assertEqual(C.formatGrade(r[0].grades[0]), 'Grade (Al-Albani): Hasan Sahih');
});

check('results never carry an unattributed grade field ("grading"/"grade" on the result itself)', async () => {
  const r = await C.checkHadithText(SAMPLES.map(s => s.text).join('\n'), { lookup: recordedLookup() });
  for (const x of r) {
    if ('grading' in x || 'grade' in x) throw new Error('unattributed grade field on ' + x.raw);
    for (const g of x.grades) if (!g.gradedBy && !g.source) throw new Error('grade with neither grader nor source on ' + x.raw);
  }
});

// ---------------------------------------------------------------------------
// 6b. HadeethEnc wording hint: REGRESSION for the false "confirmed".
// The old wording check said "confirmed" when the quoted words merely
// resembled some hadith in HadeethEnc - including a DIFFERENT hadith. These
// use HadeethEnc responses recorded on 2026-12-01 for the planning samples
// that failed that way (test/fixtures/hadeethenc-recorded.json); a request
// for any URL not in the recording fails the test rather than going live.
// ---------------------------------------------------------------------------

const HE = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/hadeethenc-recorded.json'), 'utf8'));
async function recordedFetch(url) {
  const hit = HE[url];
  if (!hit) throw new Error('unrecorded HadeethEnc URL in a test (tests never go live): ' + url);
  return { ok: hit.status >= 200 && hit.status < 300, status: hit.status, json: async () => hit.body };
}

check('S7 (a Bukhari hadith cited as Muslim 5027), lookup unavailable: HadeethEnc gives a HINT that names Al-Bukhari, never "confirmed"', async () => {
  const r = await C.checkHadithText(SAMPLES[6].text, { hadeethEnc: true, fetch: recordedFetch });
  const h = r[0].hadeethEnc;
  assertEqual(h.status, 'similar_wording_found');
  assertEqual(h.collectionMismatch, true, 'HadeethEnc attributes it to Al-Bukhari, not Sahih Muslim');
  if (!/not a check of the citation/.test(h.reason)) throw new Error('the hint must say it does not check the citation: ' + h.reason);
  if (!/does not attribute it to Sahih Muslim/.test(h.reason)) throw new Error('expected the collection mismatch named: ' + h.reason);
  assertEqual(r[0].verdict, 'unknown', 'a HadeethEnc resemblance never turns into a ✓');
});

check('S8 (Muslim 223\'s words cited as Bukhari 1): with Sunnah.com the quote is "not in this hadith" (!), and the hint points at Muslim', async () => {
  const r = await C.checkHadithText(SAMPLES[7].text, { lookup: recordedLookup(), hadeethEnc: true, fetch: recordedFetch });
  assertEqual(r[0].quote.verdict, 'not_in_hadith');
  assertEqual(r[0].verdict, 'problem');
  assertEqual(r[0].hadeethEnc.attribution, 'Narrated by Muslim');
  assertEqual(r[0].hadeethEnc.collectionMismatch, true);
});

check('S10 (Ibn Majah 224) without Sunnah.com: the resemblance to an UNRELATED HadeethEnc hadith is a flagged hint, not a confirmation', async () => {
  const r = await C.checkHadithText(SAMPLES[9].text, { hadeethEnc: true, fetch: recordedFetch });
  const h = r[0].hadeethEnc;
  assertEqual(h.status, 'similar_wording_found');
  assertEqual(h.collectionMismatch, true);
  assertEqual(r[0].verdict, 'unknown');
});

check('S6 (one Arabic word changed): HadeethEnc\'s 88% resemblance does not hide the changed word', async () => {
  const r = await C.checkHadithText(SAMPLES[5].text, { lookup: recordedLookup(), hadeethEnc: true, fetch: recordedFetch });
  assertEqual(r[0].quote.verdict, 'arabic_differs');
  assertEqual(r[0].verdict, 'problem');
  assertEqual(r[0].hadeethEnc.status, 'similar_wording_found');
});

check('when the quote matches the cited hadith on Sunnah.com, HadeethEnc is not asked at all', async () => {
  let asked = 0;
  await C.checkHadithText(SAMPLES[0].text, { lookup: recordedLookup(), hadeethEnc: true, fetch: async () => { asked++; throw new Error('should not be called'); } });
  assertEqual(asked, 0);
});

check('the word "confirmed" never appears as a status anywhere in any result', async () => {
  const r = await C.checkHadithText([SAMPLES[5], SAMPLES[6], SAMPLES[7], SAMPLES[9]].map(s => s.text).join('\n\n'), { hadeethEnc: true, fetch: recordedFetch });
  const json = JSON.stringify(r);
  if (/"status":"confirmed"/.test(json) || /"verdict":"match"/.test(json)) throw new Error('found a "confirmed" status');
});

check('HadeethEnc unreachable: "lookup_failed", not a negative result', async () => {
  const r = await C.verifyQuotedPhrase('Seeking knowledge is a duty upon every Muslim.', { fetch: async () => { throw new Error('offline'); } });
  assertEqual(r.status, 'lookup_failed');
});

check('a quote with fewer than 2 content words is never searched or scored', async () => {
  let asked = 0;
  const r = await C.verifyQuotedPhrase('the Prophet said', { fetch: async () => { asked++; throw new Error('no'); } });
  assertEqual(r.status, 'no_confident_match');
  assertEqual(asked, 0);
});

check('collectionsInAttribution reads HadeethEnc\'s attribution lines', () => {
  assertEqual(C.collectionsInAttribution('Narrated by Al-Bukhāri').join(','), 'bukhari');
  assertEqual(C.collectionsInAttribution('Agreed upon').sort().join(','), 'bukhari,muslim');
  assertEqual(C.collectionsInAttribution('Narrated by Abu Dawud and At-Tirmidhi').sort().join(','), 'abudawud,tirmidhi');
});

check('checkHadithText on text with no citation returns an empty array, not a placeholder result', async () => {
  const r = await C.checkHadithText('This text mentions nothing about hadith at all.', { lookup: recordedLookup() });
  assertEqual(r.length, 0);
});

check('checkHadithText preserves every field findHadithCitations extracted', async () => {
  const detected = C.findHadithCitations('Sunan Abu Dawud, Book 3, Hadith 45.')[0];
  const checked = (await C.checkHadithText('Sunan Abu Dawud, Book 3, Hadith 45.'))[0];
  for (const k of ['collectionId', 'collection', 'number', 'book', 'raw']) assertEqual(checked[k], detected[k], k);
});

check('regression: a quote is never paired across two quotations (window starting inside an earlier quote)', async () => {
  // Found by the e2e suite: the old search cut a +/-250-character window
  // around the citation; when that window began inside an earlier
  // quotation, its closing mark paired with the next quotation's opening
  // mark, and the prose between them was compared as "the quote".
  const s8 = SAMPLES[7].text, s4 = SAMPLES[3].text;
  const s4CiteAt = C.findHadithCitations(s4)[0].start;
  const s8QuoteMid = s8.indexOf('"') + 10;
  const gap = Math.max(1, s8QuoteMid + 250 - s8.length - s4CiteAt);
  const text = s8 + ' '.repeat(gap) + s4;
  const r = await C.checkHadithText(text, { lookup: recordedLookup() });
  assertEqual(r.length, 2);
  if (!/^Actions are but by intentions/.test(r[1].quotedPhrase)) throw new Error('S4 got the wrong quote: ' + r[1].quotedPhrase);
  assertEqual(r[1].quote.verdict, 'worded_differently');
  assertEqual(r[0].quote.verdict, 'not_in_hadith');
});

check('position: each quote followed by a bracketed citation belongs to that citation', async () => {
  const text = 'He said "Cleanliness is half of faith." (Sahih Muslim 223). He also said "Search for the Night of Qadr in the odd nights." (Sahih al-Bukhari 2017)';
  const r = await C.checkHadithText(text, { lookup: recordedLookup() });
  if (!/Cleanliness/.test(r[0].quotedPhrase)) throw new Error('Muslim 223 got: ' + r[0].quotedPhrase);
  if (!/Night of Qadr/.test(r[1].quotedPhrase)) throw new Error('Bukhari 2017 got: ' + r[1].quotedPhrase);
  assertEqual(r[0].quote.verdict, 'matches');
});

// Which citation a quote belongs to is decided by position only, never by
// whether its words match. The quoted words are Sunnah.com's own English for
// Bukhari 2017 (sample S2), Muslim 809a (S3) and Muslim 223 (S8's words);
// Sunnah.com's English for Bukhari 1 contains none of Muslim 223's words.
const Q_M223 = '"Cleanliness is half of faith, and praise fills the scale."';
const Q_2017 = '"Search for the Night of Qadr in the odd nights of the last ten days of Ramadan."';
const Q_809 = '"If anyone learns by heart the first ten verses of the Surah al-Kahf, he will be protected from the Dajjal."';

check('position: "Citation says: "Q"" belongs to that citation, matching or not (review case a)', async () => {
  // Before: the first quote fits neither hadith, so best-match ownership gave
  // it to Muslim 809a on distance; Bukhari 1 got a ✓ it had not earned and
  // Muslim 809a a ! for words that were not its own.
  const r = await C.checkHadithText('Sahih al-Bukhari 1 says: ' + Q_M223 + ' Sahih Muslim 809a says: ' + Q_809, { lookup: recordedLookup() });
  assertEqual(r.length, 2);
  assertEqual(r[0].quote && r[0].quote.verdict, 'not_in_hadith', 'Bukhari 1 is judged by its own quote');
  assertEqual(r[0].verdict, 'problem');
  assertEqual(r[1].quote && r[1].quote.verdict, 'matches', 'Muslim 809a is judged by its own quote');
  assertEqual(r[1].verdict, 'ok');
});

check('position: swapped quotes are both flagged, never rescued by the neighbour\'s words (review case b)', async () => {
  // Before: Bukhari 1's quote (Muslim 223's words) was given to Muslim 223,
  // which "matched", and both citations showed ✓.
  const r = await C.checkHadithText('Sahih al-Bukhari 1 says: ' + Q_M223 + ' Sahih Muslim 223 adds: ' + Q_2017, { lookup: recordedLookup() });
  assertEqual(r[0].quote && r[0].quote.verdict, 'not_in_hadith', 'Bukhari 1');
  assertEqual(r[0].verdict, 'problem');
  assertEqual(r[1].quote && r[1].quote.verdict, 'not_in_hadith', 'Muslim 223');
  assertEqual(r[1].verdict, 'problem');
});

check('position: a joint citation "A and B both report: "Q"" checks the quote against each (review case c)', async () => {
  const r = await C.checkHadithText('Sahih al-Bukhari 1 and Sahih Muslim 9999 both report: ' + Q_M223, { lookup: recordedLookup() });
  assertEqual(r.length, 2);
  assertEqual(r[0].quote && r[0].quote.verdict, 'not_in_hadith', 'Bukhari 1');
  assertEqual(r[0].verdict, 'problem');
  assertEqual(r[1].reference.status, 'not_found', 'Muslim 9999');
  if (!/Cleanliness/.test(r[1].quotedPhrase || '')) throw new Error('Muslim 9999 should carry the quote too, got: ' + r[1].quotedPhrase);
});

check('position: a quote after "In Citation, the Prophet said:" or on its own line after "Citation -" belongs to that citation', async () => {
  for (const text of [
    'In Sahih al-Bukhari 2017, the Prophet said: ' + Q_2017 + 'In Sahih Muslim 809a, the Prophet said: ' + Q_809,
    'Sahih al-Bukhari 2017 - ' + Q_2017 + '\nSahih Muslim 809a - ' + Q_809,
  ]) {
    const r = await C.checkHadithText(text, { lookup: recordedLookup() });
    assertEqual(r.length, 2);
    assertEqual(r[0].quote && r[0].quote.verdict, 'matches', 'Bukhari 2017');
    assertEqual(r[1].quote && r[1].quote.verdict, 'matches', 'Muslim 809a compared with: ' + r[1].quotedPhrase);
  }
});

check('position: a quote introduced in a later sentence belongs to the citation there, not to an earlier correct one', async () => {
  for (const [neighbour, status] of [['Sahih Muslim 9999', 'not_found'], ['Sunan Abu Dawud, Book 3, Hadith 45', 'not_checkable']]) {
    const text = 'Sahih al-Bukhari 1 teaches that deeds are judged by intentions. ' + neighbour + ' says: ' + Q_M223;
    const r = await C.checkHadithText(text, { lookup: recordedLookup() });
    assertEqual(r.length, 2, neighbour);
    assertEqual(r[0].quote, null, 'Bukhari 1 must not be judged by ' + neighbour + '\'s quote');
    assertEqual(r[0].verdict, 'ok');
    assertEqual(r[1].reference.status, status);
    if (!/Cleanliness/.test(r[1].quotedPhrase || '')) throw new Error(neighbour + ' should keep its own quote, got: ' + r[1].quotedPhrase);
  }
});

check('a quote with a citation on each side and nothing else tying it is checked against both and marked unclear, never silently given to one', async () => {
  const text = 'As Sahih al-Bukhari 1 shows, the Prophet taught ' + Q_M223 + ' which Sahih Muslim 223 also has.';
  const r = await C.checkHadithText(text, { lookup: recordedLookup() });
  assertEqual(r.length, 2);
  assertEqual(r[0].quote && r[0].quote.verdict, 'not_in_hadith', 'checked against Bukhari 1');
  assertEqual(r[1].quote && r[1].quote.verdict, 'matches', 'checked against Muslim 223');
  for (const [x, other] of [[r[0], 'Sahih Muslim 223'], [r[1], 'Sahih al-Bukhari 1']]) {
    assertEqual(x.verdict, 'unknown');
    const d = C.describeHadithResult(x);
    assertEqual(d.badge, '?');
    assertEqual(d.label, 'UNCLEAR WHICH CITATION IS QUOTED');
    if (!d.lines.some(l => /unclear whether this quote belongs to/.test(l) && l.includes(other))) throw new Error('no note naming ' + other + ': ' + d.lines.join(' | '));
  }
});

// Bukhari 1's words are Sunnah.com's own English for it; the "dates on
// Friday" saying is made up and in no recorded hadith.
const Q_B1 = '"The reward of deeds depends upon the intentions and every person will get the reward"';
const Q_MADE_UP = '"Whoever eats dates on Friday will enter paradise without reckoning"';

check('a citation\'s own quote, tied by "says:" or by its own line, is never replaced by a nearer unclear quote, so a made-up quote is still flagged', async () => {
  // Found in review: both citations showed "?" judged by Bukhari 1's words,
  // and Muslim 223's made-up quote was never compared.
  for (const text of [
    'Sahih al-Bukhari 1 teaches ' + Q_B1 + ' and Sahih Muslim 223 says: ' + Q_MADE_UP,
    'Sahih al-Bukhari 1 - ' + Q_B1 + '; Sahih Muslim 223 - ' + Q_MADE_UP + '.',
  ]) {
    const r = await C.checkHadithText(text, { lookup: recordedLookup() });
    assertEqual(r.length, 2);
    assertEqual(r[1].quote && r[1].quote.verdict, 'not_in_hadith', 'Muslim 223 judged by its own quote in: ' + text);
    assertEqual(C.describeHadithResult(r[1]).badge, '!');
    assertEqual(r[0].quote && r[0].quote.verdict, 'matches', 'Bukhari 1 in: ' + text);
    assertEqual(r[0].verdict, 'ok');
  }
});

check('a speech verb ties its quote only to the citation just before it, not to every citation earlier in the sentence', async () => {
  const r = await C.checkHadithText('Sahih al-Bukhari 2017 is about Ramadan, while Sahih al-Bukhari 1 says: ' + Q_B1, { lookup: recordedLookup() });
  assertEqual(r[0].quote, null, 'Bukhari 2017 is not the one that says it');
  assertEqual(r[0].verdict, 'ok');
  assertEqual(r[1].quote && r[1].quote.verdict, 'matches');
});

check('a bracketed citation that ends one block is not the speaker of the next block\'s quote (page text joins blocks with no break)', async () => {
  const r = await C.checkHadithText('Intentions matter (Sahih al-Bukhari 1)The Prophet said, ' + Q_M223 + ' (Sahih Muslim 223)', { lookup: recordedLookup() });
  assertEqual(r.length, 2);
  assertEqual(r[0].quote, null, 'Bukhari 1');
  assertEqual(r[1].quote && r[1].quote.verdict, 'matches', 'Muslim 223');
  assertEqual(r[1].verdict, 'ok');
});

check('the same hadith cited on both sides of a quote is not "unclear": a real quote gets ✓ and a made-up one gets !', async () => {
  // Found in review: both citations showed "? unclear whether this quote
  // belongs to Sahih al-Bukhari 1 or to Sahih al-Bukhari 1", and a made-up
  // quote passed with no "!".
  // With a bracketed citation after the quote, the quote is checked against
  // it (quote, then source, always wins); the citation that introduced it
  // keeps its reference check.
  for (const [text, verdict, badge] of [
    ['As narrated in Sahih al-Bukhari 1, the Prophet said: ' + Q_B1 + ' (Bukhari 1).', 'matches', '✓'],
    ['As narrated in Sahih al-Bukhari 1, the Prophet said: ' + Q_MADE_UP + ' (Bukhari 1).', 'not_in_hadith', '!'],
  ]) {
    const r = await C.checkHadithText(text, { lookup: recordedLookup() });
    assertEqual(r.length, 2, text);
    assertEqual(r[0].quote, null, 'the introducing citation in: ' + text);
    assertEqual(r[1].quote && r[1].quote.verdict, verdict, 'the bracketed citation in: ' + text);
    assertEqual(r[1].quote.unclear, undefined, text);
    assertEqual(C.describeHadithResult(r[1]).badge, badge, text);
  }
  for (const [text, verdict, badge] of [
    ['In Sahih al-Bukhari 1 the Prophet taught ' + Q_MADE_UP + ' as Sahih al-Bukhari 1 records.', 'not_in_hadith', '!'],
  ]) {
    const r = await C.checkHadithText(text, { lookup: recordedLookup() });
    assertEqual(r.length, 2, text);
    for (const x of r) {
      assertEqual(x.quote && x.quote.verdict, verdict, x.raw + ' in: ' + text);
      assertEqual(x.quote.unclear, undefined, x.raw + ' in: ' + text);
      assertEqual(C.describeHadithResult(x).badge, badge, x.raw + ' in: ' + text);
    }
  }
});

check('a bracketed aside right after a citation does not take the quote that citation introduces with "says"', async () => {
  // Found in review: the aside was taken as the speaker, so Bukhari 1 was
  // never checked and Muslim 223 got "!" for Bukhari 1's words.
  const real = await C.checkHadithText('Sahih al-Bukhari 1 (see also Sahih Muslim 223) reports: ' + Q_B1, { lookup: recordedLookup() });
  assertEqual(real[0].quote && real[0].quote.verdict, 'matches', 'Bukhari 1 is judged by its own quote');
  assertEqual(C.describeHadithResult(real[0]).badge, '✓');
  assertEqual(C.describeHadithResult(real[1]).badge === '!', false, 'Muslim 223 must not be flagged for Bukhari 1\'s words');
  const madeUp = await C.checkHadithText('Sahih al-Bukhari 1 (and Sahih Muslim 223) says: ' + Q_MADE_UP, { lookup: recordedLookup() });
  assertEqual(madeUp[0].quote && madeUp[0].quote.verdict, 'not_in_hadith', 'Bukhari 1 is judged by its own made-up quote');
  assertEqual(C.describeHadithResult(madeUp[0]).badge, '!');
});


// ---------------------------------------------------------------------------
// 6c. Quote, then source: the way people usually write a citation. A
// citation that comes right after a quote belongs to it, bracketed or not,
// on the same line or the next, with or without a dash, alone or in a list.
// Correct words (Sunnah.com's own English) get ✓; made-up words get "!".
// ---------------------------------------------------------------------------

const QS_LAYOUTS = [
  ['same line, no brackets', (q, c) => q + ' ' + c],
  ['same line, after a lead-in', (q, c) => 'The Prophet said: ' + q + ' ' + c],
  ['same line, dash', (q, c) => q + ' - ' + c],
  ['same line, en dash', (q, c) => q + ' \u2013 ' + c],
  ['same line, em dash', (q, c) => q + ' \u2014 ' + c],
  ['comma before the source', (q, c) => q + ', ' + c],
  ['next line', (q, c) => q + '\n' + c],
  ['next line, dash', (q, c) => q + '\n- ' + c],
  ['brackets', (q, c) => q + ' (' + c + ')'],
  ['markdown blockquote with an attribution line', (q, c) => '> ' + q + '\n> - ' + c],
  ['italic quote, source on the next line', (q, c) => '*' + q + '*\n- ' + c],
  ['bold source on the next line', (q, c) => q + '\n- **' + c + '**'],
  ['italic source after a dash', (q, c) => q + ' - *' + c + '*'],
  ['bold quote, same line', (q, c) => '**' + q + '** ' + c],
  ['italic quote, brackets', (q, c) => '_' + q + '_ (' + c + ')'],
  ['Windows line ending', (q, c) => q + '\r\n' + c],
  ['dash before brackets', (q, c) => q + ' - (' + c + ')'],
  ['en dash before brackets', (q, c) => q + ' – (' + c + ')'],
  ['em dash before brackets', (q, c) => q + ' \u2014 (' + c + ')'],
  ['bracketed source on the next line after a dash', (q, c) => q + '\n- (' + c + ')'],
  ['italic brackets', (q, c) => q + ' *(' + c + ')*'],
  ['bold brackets', (q, c) => q + ' **(' + c + ')**'],
  ['underscore brackets', (q, c) => q + ' _(' + c + ')_'],
  ['italic dash and source', (q, c) => q + ' *- ' + c + '*'],
  ['italic em dash and source', (q, c) => q + ' *\u2014 ' + c + '*'],
  ['dash before a markdown link', (q, c) => q + ' - [' + c + '](https://sunnah.com/)'],
];

for (const [name, layout] of QS_LAYOUTS) {
  check('quote, then source (' + name + '): correct words get ✓, made-up words get "!"', async () => {
    const good = await C.checkHadithText(layout(Q_2017, 'Sahih al-Bukhari 2017'), { lookup: recordedLookup() });
    assertEqual(good.length, 1, name);
    assertEqual(good[0].quote && good[0].quote.verdict, 'matches', name + ': correct words');
    assertEqual(C.describeHadithResult(good[0]).badge, '✓', name);
    const bad = await C.checkHadithText(layout(Q_MADE_UP, 'Sahih al-Bukhari 1'), { lookup: recordedLookup() });
    assertEqual(bad[0].quote && bad[0].quote.verdict, 'not_in_hadith', name + ': made-up words');
    assertEqual(C.describeHadithResult(bad[0]).badge, '!', name);
  });

  check('quote, then source (' + name + '): checked against the source after it, even after an earlier "said:" citation in the sentence', async () => {
    // With one citation alone, the nearest-citation fallback pairs it anyway;
    // an earlier "said:" citation shows that the source after the quote wins.
    const lead = 'In Sahih Muslim 223 the Prophet said: ';
    for (const [quote, verdict, badges] of [[Q_B1, 'matches', '✓ ✓'], [Q_MADE_UP, 'not_in_hadith', '✓ !']]) {
      const text = lead + layout(quote, 'Sahih al-Bukhari 1');
      const r = await C.checkHadithText(text, { lookup: recordedLookup() });
      assertEqual(r.length, 2, JSON.stringify(text));
      assertEqual(r[0].quote, null, 'Muslim 223 is not the source in: ' + JSON.stringify(text));
      assertEqual(r[1].quote && r[1].quote.verdict, verdict, 'Bukhari 1 in: ' + JSON.stringify(text));
      assertEqual(r.map(x => C.describeHadithResult(x).badge).join(' '), badges, JSON.stringify(text));
    }
  });
}

const STAR_LISTS = [
  ['"* (Source)" list', (a, qa, b, qb) => '* (' + a + ') ' + qa + '\n* (' + b + ') ' + qb],
  ['"* [Source](link)" list', (a, qa, b, qb) => '* [' + a + '](https://sunnah.com/) ' + qa + '\n* [' + b + '](https://sunnah.com/) ' + qb],
  ['"* **Source:**" list', (a, qa, b, qb) => '* **' + a + ':** ' + qa + '\n* **' + b + ':** ' + qb],
  ['"* Source says that" list', (a, qa, b, qb) => '* ' + a + ' says that ' + qa + '\n* ' + b + ' says that ' + qb],
  ['"+ (Source)" list', (a, qa, b, qb) => '+ (' + a + ') ' + qa + '\n+ (' + b + ') ' + qb],
];

for (const [name, layout] of STAR_LISTS) {
  check('a ' + name + ': a "*" or "+" bullet is not emphasis, so the next item\'s source never takes the quote above it', async () => {
    // Found in review: the bullet was read as markdown emphasis, so Muslim 223
    // got "!" for Bukhari 1's words and a made-up first quote was missed.
    for (const [qa, qb, badges] of [[Q_B1, Q_M223, '✓ ✓'], [Q_MADE_UP, Q_M223, '! ✓'], [Q_B1, Q_MADE_UP, '✓ !']]) {
      const text = layout('Sahih al-Bukhari 1', qa, 'Sahih Muslim 223', qb);
      const r = await C.checkHadithText(text, { lookup: recordedLookup() });
      assertEqual(r.length, 2, text);
      assertEqual(r.map(x => C.describeHadithResult(x).badge).join(' '), badges, JSON.stringify(text));
      for (const x of r) if (!x.quote || x.quote.unclear) throw new Error(x.raw + ' should be checked against its own quote in: ' + JSON.stringify(text));
    }
  });
}

check('a "- (Source) "Q"" list keeps each quote with its own source: a bracket after a dash on the next line is not the quote above\'s source when a quote follows it', async () => {
  for (const [qa, qb, badges] of [[Q_B1, Q_M223, '✓ ✓'], [Q_MADE_UP, Q_M223, '! ✓'], [Q_B1, Q_MADE_UP, '✓ !']]) {
    const text = '- (Sahih al-Bukhari 1) ' + qa + '\n- (Sahih Muslim 223) ' + qb;
    const r = await C.checkHadithText(text, { lookup: recordedLookup() });
    assertEqual(r.length, 2, text);
    assertEqual(r.map(x => C.describeHadithResult(x).badge).join(' '), badges, JSON.stringify(text));
    for (const x of r) if (!x.quote || x.quote.unclear) throw new Error(x.raw + ' should be checked against its own quote in: ' + JSON.stringify(text));
  }
});

check('quote, then source: the screenshot case ("Q." then the citation) flags made-up words', async () => {
  const r = await C.checkHadithText('The Prophet said: "Whoever eats dates on Friday will enter paradise without reckoning." Sahih al-Bukhari 1', { lookup: recordedLookup() });
  assertEqual(C.describeHadithResult(r[0]).badge, '!');
});

check('quote, then source: a list of several items checks each quote against its own source', async () => {
  for (const text of [
    '- ' + Q_2017 + ' - Sahih al-Bukhari 2017\n- ' + Q_M223 + ' - Sahih Muslim 223\n- ' + Q_MADE_UP + ' - Sahih al-Bukhari 1',
    '1. ' + Q_2017 + '\nSahih al-Bukhari 2017\n2. ' + Q_M223 + '\nSahih Muslim 223\n3. ' + Q_MADE_UP + '\nSahih al-Bukhari 1',
    Q_2017 + ' Sahih al-Bukhari 2017. ' + Q_M223 + ' Sahih Muslim 223. ' + Q_MADE_UP + ' Sahih al-Bukhari 1.',
  ]) {
    const r = await C.checkHadithText(text, { lookup: recordedLookup() });
    assertEqual(r.length, 3, text);
    assertEqual(r.map(x => C.describeHadithResult(x).badge).join(' '), '✓ ✓ !', JSON.stringify(text));
  }
});

check('quote, then source: swapped quotes in a list are both flagged', async () => {
  const r = await C.checkHadithText('- ' + Q_M223 + ' - Sahih al-Bukhari 2017\n- ' + Q_2017 + ' - Sahih Muslim 223', { lookup: recordedLookup() });
  assertEqual(r.map(x => C.describeHadithResult(x).badge).join(' '), '! !');
});

check('quote, then source: a source after the quote wins over a "says" citation before it', async () => {
  const r = await C.checkHadithText('Sahih al-Bukhari 2017 says: ' + Q_M223 + ' (Sahih Muslim 223)', { lookup: recordedLookup() });
  assertEqual(r[0].quote, null, 'the "says" citation keeps only its reference check');
  assertEqual(r[1].quote && r[1].quote.verdict, 'matches', 'the source after the quote');
});

check('a blank line (a page block) is never crossed: no pairing either way', async () => {
  const before = await C.checkHadithText('Intentions are discussed in Sahih al-Bukhari 1.\n\n' + Q_MADE_UP + ' is a popular saying with no source.', { lookup: recordedLookup() });
  assertEqual(before[0].quote, null, 'citation above the block break');
  assertEqual(C.describeHadithResult(before[0]).badge, '✓');
  const after = await C.checkHadithText(Q_MADE_UP + '\n\nSahih al-Bukhari 1 is about intentions.', { lookup: recordedLookup() });
  assertEqual(after[0].quote, null, 'citation below the block break');
  const bracketBelow = await C.checkHadithText('He said ' + Q_MADE_UP + '\n\n(Sahih al-Bukhari 1) is the first hadith of the book.', { lookup: recordedLookup() });
  assertEqual(bracketBelow[0].quote, null, 'bracketed citation opening the next paragraph');
  assertEqual(C.describeHadithResult(bracketBelow[0]).badge, '✓');
});

check('a blank line is never crossed: two bracketed list items each keep their own quote', async () => {
  // Found in review: Muslim 223 got "!" for Bukhari 1's words, and Bukhari
  // 1's own quote was never compared.
  const r = await C.checkHadithText('(Sahih al-Bukhari 1) ' + Q_B1 + '\n\n(Sahih Muslim 223) ' + Q_M223, { lookup: recordedLookup() });
  assertEqual(r.length, 2);
  assertEqual(r[0].quote && r[0].quote.verdict, 'matches', 'Bukhari 1');
  assertEqual(r[1].quote && r[1].quote.verdict, 'matches', 'Muslim 223');
  assertEqual(r.map(x => C.describeHadithResult(x).badge).join(' '), '✓ ✓');
});

check('a blank line is never crossed: citations chained after a quote stop at a paragraph break', async () => {
  const r = await C.checkHadithText(Q_MADE_UP + ' Sahih al-Bukhari 2017;\n\nSahih Muslim 223 states that ' + Q_M223, { lookup: recordedLookup() });
  assertEqual(r.length, 2);
  assertEqual(r[0].quote && r[0].quote.verdict, 'not_in_hadith', 'Bukhari 2017 is judged by the made-up quote after it');
  assertEqual(C.describeHadithResult(r[0]).badge, '!');
  assertEqual(r[1].quote && r[1].quote.verdict, 'matches', 'Muslim 223 keeps its own quote');
  assertEqual(C.describeHadithResult(r[1]).badge, '✓');
});

check('quote, then source in markdown: an earlier citation in the sentence does not make it unclear', async () => {
  for (const text of [
    'Sahih Muslim 223 also covers purity. *' + Q_MADE_UP + '* (Sahih al-Bukhari 1)',
    'Sahih Muslim 223 also covers purity. **' + Q_MADE_UP + '** Sahih al-Bukhari 1',
  ]) {
    const r = await C.checkHadithText(text, { lookup: recordedLookup() });
    assertEqual(r.length, 2, text);
    assertEqual(r[0].quote, null, 'Muslim 223 in: ' + text);
    assertEqual(r[1].quote && r[1].quote.verdict, 'not_in_hadith', 'Bukhari 1 in: ' + text);
    assertEqual(r.map(x => C.describeHadithResult(x).badge).join(' '), '✓ !', text);
  }
});

// A short or long straight-quoted phrase earlier in the text is used up as a
// pair, so its closing mark never opens the next quote (oracle: Sunnah.com's
// recorded English for Bukhari 1 and Muslim 223).
check('a short straight-quoted word earlier in the text does not hijack the real quote', async () => {
  for (const text of [
    'The word "purity" is central in this famous hadith: ' + Q_M223 + ' (Sahih Muslim 223).',
    'This hadith is graded "sahih" and is well known among scholars: ' + Q_B1 + ' (Sahih al-Bukhari 1)',
    'The term "sahih" means authentic.\n\n' + Q_B1 + ' (Sahih al-Bukhari 1)',
  ]) {
    const r = await C.checkHadithText(text, { lookup: recordedLookup() });
    assertEqual(r.length, 1, text);
    assertEqual(r[0].quote && r[0].quote.verdict, 'matches', text);
    assertEqual(C.describeHadithResult(r[0]).badge, '✓', text);
  }
  const madeUp = await C.checkHadithText('This hadith is graded "sahih" and is well known: ' + Q_MADE_UP + ' (Sahih al-Bukhari 1)', { lookup: recordedLookup() });
  assertEqual(madeUp[0].quote && madeUp[0].quote.verdict, 'not_in_hadith', 'made-up quote after a short quoted word');
});

check('a straight-quoted phrase over 400 characters is skipped without hijacking the next quote', async () => {
  const long = '"' + 'Allah is most merciful and forgiving to His servants. '.repeat(10) + '"';
  const r = await C.checkHadithText(long + ' Another narration says ' + Q_M223 + ' (Sahih Muslim 223).', { lookup: recordedLookup() });
  assertEqual(r.length, 1);
  assertEqual(r[0].quote && r[0].quote.verdict, 'matches');
});

// ---------------------------------------------------------------------------
// 6d. Source, then quote on the same line ("Citation says:", "Citation:",
// "Citation -"): a citation that introduces the next quote never takes the
// quote before it, so each quote is checked against its own source.
// ---------------------------------------------------------------------------

const SQ_LAYOUTS = [
  ['colon list', (a, qa, b, qb) => '- ' + a + ': ' + qa + '\n- ' + b + ': ' + qb],
  ['"says" sentences', (a, qa, b, qb) => a + ' says: ' + qa + '. ' + b + ' says: ' + qb + '.'],
  ['dash lines', (a, qa, b, qb) => a + ' - ' + qa + '\n' + b + ' - ' + qb],
  ['colons on one line', (a, qa, b, qb) => a + ': ' + qa + ' ' + b + ': ' + qb],
];

for (const [name, layout] of SQ_LAYOUTS) {
  check('source, then quote (' + name + '): correct words get ✓, only the made-up quote\'s own source gets "!"', async () => {
    for (const [qa, qb, badges] of [[Q_B1, Q_M223, '✓ ✓'], [Q_MADE_UP, Q_M223, '! ✓'], [Q_B1, Q_MADE_UP, '✓ !']]) {
      const text = layout('Sahih al-Bukhari 1', qa, 'Sahih Muslim 223', qb);
      const r = await C.checkHadithText(text, { lookup: recordedLookup() });
      assertEqual(r.length, 2, text);
      assertEqual(r.map(x => C.describeHadithResult(x).badge).join(' '), badges, JSON.stringify(text));
      for (const x of r) if (!x.quote || x.quote.unclear) throw new Error(x.raw + ' should be checked against its own quote in: ' + JSON.stringify(text));
    }
  });
}

// ---------------------------------------------------------------------------
// 7. Input-size guard (mirrors checker.js's MAX_TEXT_LENGTH discipline - the
// MCP server will eventually call findHadithCitations directly with
// unbounded client-supplied text, exactly like it does for the Quran engine)
// ---------------------------------------------------------------------------

check('findHadithCitations throws a distinct, named error over the length limit, not a silent empty result', () => {
  const tooLong = 'x'.repeat(C.MAX_TEXT_LENGTH + 1);
  let threw = null;
  try { C.findHadithCitations(tooLong); } catch (e) { threw = e; }
  if (!threw) throw new Error('expected findHadithCitations to throw on oversized input, it returned normally instead');
  if (!(threw instanceof C.HadithTextTooLongError)) throw new Error('expected a HadithTextTooLongError specifically, got: ' + threw.constructor.name);
  assertEqual(threw.length, C.MAX_TEXT_LENGTH + 1);
});

check('findHadithCitations does not throw at exactly the length limit', () => {
  const atLimit = 'x'.repeat(C.MAX_TEXT_LENGTH);
  const r = C.findHadithCitations(atLimit); // must not throw
  assertEqual(r.length, 0, 'no citation in a page of x characters, but the call itself must succeed');
});

check('checkHadithText also throws the same distinct error over the length limit (inherited from findHadithCitations, not silently bypassed) - now surfaces as a rejected promise, since checkHadithText is async', async () => {
  const tooLong = 'x'.repeat(C.MAX_TEXT_LENGTH + 1);
  let threw = null;
  try { await C.checkHadithText(tooLong); } catch (e) { threw = e; }
  if (!(threw instanceof C.HadithTextTooLongError)) throw new Error('expected checkHadithText to inherit the same size guard, got: ' + (threw && threw.constructor.name));
});

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

(async () => {
  for (const run of pending) await run();
  console.log(`\n${pass} passed, ${fail} failed (${pass + fail} total)`);
  if (failures.length) {
    console.log('\nFAILURES:');
    for (const f of failures) console.log(`  - ${f.label}\n      ${f.error}`);
    process.exit(1);
  }
})();
