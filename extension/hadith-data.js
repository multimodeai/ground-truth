// Canonical hadith collection name-recognition data: the six Sunni
// collections known as "Kutub al-Sittah" (Bukhari, Muslim, Abu Dawud,
// Tirmidhi, An-Nasa'i, Ibn Majah), plus three later selections whose
// Sunnah.com numbering was tested against the real API before being added
// here (Al-Adab al-Mufrad, Riyad as-Salihin, Bulugh al-Maram).
//
// This is NAME-RECOGNITION data ONLY - it exists so hadith-checker.js can
// tell "Sahih al-Bukhari 1234" apart from "Sunan Ibn Majah 1234", and so it
// can build the Sunnah.com reference ("bukhari:1234") and link
// ("https://sunnah.com/bukhari:1234") for a detected citation. It contains no
// hadith text, no numbering ranges and no grades. Whether a specific hadith
// number exists is answered by a lookup at check time (see hadith-checker.js).
//
// `id` is Sunnah.com's own collection id, used verbatim in references and
// links. Do not rename one: it is part of the URL.
//
// `name` is the short display label used in every detected citation.
//
// `title` is the collection's full English title as Sunnah.com shows it,
// used in sentences ("Sahih Muslim has no hadith numbered 5027 on
// Sunnah.com").
//
// `letteredFallback` marks a collection where Sunnah.com numbers several
// narrations of one hadith "809 a", "809 b", ... and has no plain "809" at
// all. AI text usually writes "809a" or just "809"; without trying "809 a" a
// real Muslim hadith would be reported as missing.
//
// `variants` is every spelling this project has actually seen an AI use for
// that collection, including alternate transliterations (Dawud/Dawood),
// with-and-without-"Sahih/Sunan/Jami" prefixed forms, and both straight (')
// and curly (') apostrophe variants - AI chat UIs commonly auto-curl
// straight quotes, and a literal-substring match has to cover both or it
// silently misses every curly-quoted citation. hadith-checker.js's init()
// sorts every variant across all collections by length, LONGEST FIRST,
// before building the recognition regex - the same defensive ordering
// checker.js's surah-name matching already relies on, so a longer, more
// specific variant (e.g. "Sahih al-Bukhari") is never shadowed by a shorter
// one (e.g. "Bukhari") that happens to be tried first in the same
// alternation. Matching is case-insensitive.
//
// Deliberately NOT here yet: Muwatta Malik and An-Nawawi's 40 Hadith. Both
// came back "missing" from Sunnah.com for hadith 1 even though the
// collections exist, so their numbering needs its own mapping before a
// "not found" result could be trusted. Mishkat al-Masabih is also left out:
// Sunnah.com serves only part of it so far, so a missing number there would
// often mean "not digitised yet", not "does not exist".
window.HADITH_COLLECTIONS = [
  {
    id: 'bukhari',
    name: 'Bukhari',
    title: 'Sahih al-Bukhari',
    variants: ['Sahih al-Bukhari', 'Sahih Al-Bukhari', 'Sahih Bukhari', 'Al-Bukhari', 'Bukhari'],
  },
  {
    id: 'muslim',
    name: 'Muslim',
    title: 'Sahih Muslim',
    letteredFallback: true,
    variants: ['Sahih Muslim', 'Muslim'],
  },
  {
    id: 'abudawud',
    name: 'Abu Dawud',
    title: 'Sunan Abi Dawud',
    variants: ['Sunan Abu Dawud', 'Sunan Abi Dawud', 'Abu Dawood', 'Abi Dawud', 'Abu Dawud'],
  },
  {
    id: 'tirmidhi',
    name: 'Tirmidhi',
    title: "Jami' at-Tirmidhi",
    variants: ["Jami' at-Tirmidhi", 'Jami’ at-Tirmidhi', 'Jami at-Tirmidhi', 'Sunan at-Tirmidhi', 'At-Tirmidhi', 'Al-Tirmidhi', 'Tirmidhi'],
  },
  {
    id: 'nasai',
    name: "An-Nasa'i",
    title: "Sunan an-Nasa'i",
    variants: ["Sunan an-Nasa'i", 'Sunan an-Nasa’i', 'Sunan an-Nasai', "An-Nasa'i", 'An-Nasa’i', 'An-Nasai', "Al-Nasa'i", 'Nasai'],
  },
  {
    id: 'ibnmajah',
    name: 'Ibn Majah',
    title: 'Sunan Ibn Majah',
    variants: ['Sunan Ibn Majah', 'Ibn Majah', 'Ibn Maja'],
  },
  {
    id: 'adab',
    name: 'Al-Adab al-Mufrad',
    title: 'Al-Adab al-Mufrad',
    variants: ['Al-Adab al-Mufrad', 'Al-Adab Al-Mufrad', 'Adab al-Mufrad', 'al-Adab al-Mufrad'],
  },
  {
    id: 'riyadussalihin',
    name: 'Riyad as-Salihin',
    title: 'Riyad as-Salihin',
    variants: ['Riyad as-Salihin', 'Riyad as-Saliheen', 'Riyadh as-Salihin', 'Riyadh as-Saliheen', 'Riyad us-Saliheen', 'Riyadh us-Saliheen', 'Riyad al-Salihin', 'Riyadh al-Salihin', 'Riyadus Saliheen', 'Riyadus Salihin'],
  },
  {
    id: 'bulugh',
    name: 'Bulugh al-Maram',
    title: 'Bulugh al-Maram',
    variants: ['Bulugh al-Maram', 'Bulugh al-Marām', 'Bulugh ul-Maram'],
  },
];
