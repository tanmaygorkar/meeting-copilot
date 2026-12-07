'use strict';
/**
 * Finds the document sections relevant to what was just said.
 * Small document sets are sent to the model in full (most accurate). Large ones
 * use local BM25 search, so no embedding API is needed and search is instant.
 */
const MiniSearchModule = require('minisearch');
const MiniSearch = MiniSearchModule.default || MiniSearchModule;

const STOP_WORDS = new Set(`
a about above after again against all am an and any are aren't as at be because been before being below
between both but by can can't cannot could couldn't did didn't do does doesn't doing don't down during each
few for from further had hadn't has hasn't have haven't having he he'd he'll he's her here here's hers herself
him himself his how how's i i'd i'll i'm i've if in into is isn't it it's its itself let's me more most mustn't
my myself no nor not of off on once only or other ought our ours ourselves out over own same shan't she she'd
she'll she's should shouldn't so some such than that that's the their theirs them themselves then there there's
these they they'd they'll they're they've this those through to too under until up very was wasn't we we'd we'll
we're we've were weren't what what's when when's where where's which while who who's whom why why's with won't
would wouldn't you you'd you'll you're you've your yours yourself yourselves
okay ok um umm uh uhh hmm like basically actually right yeah yes yep just also really maybe kind sort
please tell explain know want wanted wanna gonna need mean means think thought say said says saying
fs spec specs specification document doc mentioned written write wrote section part one thing things
something anything everything going get got go will shall may might must let us sir madam guys team
question questions quick check confirm clarify understand see look looking
kya hai hain ka ki ke ko se mein me toh to bhi aur ya nahi haan kaise kab kyun kahan kaun kitna
`.split(/\s+/).filter(Boolean));

function processTerm(term) {
  const t = String(term).toLowerCase();
  if (!t) return null;
  if (t.length < 2 && !/\d/.test(t)) return null;
  if (STOP_WORDS.has(t)) return null;
  return t;
}

/** "I.V.R." -> "IVR" so spoken acronyms still match. */
function normalizeQuery(q) {
  return String(q || '').replace(/\b((?:[A-Za-z]\.){2,})/g, (m) => m.replace(/\./g, ''));
}

function buildOutline(chunks, cap = 6000) {
  const lines = [];
  let lastDoc = null;
  const seen = new Set();
  for (const c of chunks) {
    if (c.docName !== lastDoc) { lines.push(`Document: ${c.docName}`); lastDoc = c.docName; }
    const key = c.docName + '|' + c.heading;
    if (seen.has(key)) continue;
    seen.add(key);
    lines.push('  ' + c.heading);
  }
  let out = lines.join('\n');
  if (out.length > cap) out = out.slice(0, cap) + '\n  (outline truncated)';
  return out;
}

function buildResumeText(chunks, cap = 15000) {
  const parts = [];
  let last = null;
  for (const c of chunks) {
    if (c.heading !== last) { parts.push(`\n## ${c.heading}`); last = c.heading; }
    parts.push(c.text);
  }
  const text = parts.join('\n').trim();
  return text.length > cap ? text.slice(0, cap) + '\n(resume truncated)' : text;
}

function buildFullText(chunks) {
  const parts = [];
  let lastDoc = null;
  let lastHeading = null;
  for (const c of chunks) {
    if (c.docName !== lastDoc) {
      parts.push(`\n===== DOCUMENT: ${c.docName} =====`);
      lastDoc = c.docName;
      lastHeading = null;
    }
    if (c.heading !== lastHeading) { parts.push(`\n## ${c.heading}`); lastHeading = c.heading; }
    parts.push(c.text);
  }
  return parts.join('\n').trim();
}

/** Names and product terms used to help speech recognition spell things correctly. */
function buildGlossary(chunks, limit = 40) {
  const counts = new Map();
  const bump = (term, n) => {
    const t = term.trim();
    if (t.length < 2 || t.length > 40 || /^\d+$/.test(t)) return;
    counts.set(t, (counts.get(t) || 0) + n);
  };
  for (const c of chunks) {
    const sample = c.heading + ' ' + c.text;
    for (const m of sample.matchAll(/\b[A-Z][A-Za-z0-9]*[A-Z][A-Za-z0-9]*\b/g)) bump(m[0], 1);
    const leaf = c.heading.split(' > ').pop().replace(/^[\d.]+\s*/, '').trim();
    if (leaf && leaf.split(' ').length <= 4 && leaf !== 'Introduction') bump(leaf, 3);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([t]) => t);
}

class Retrieval {
  constructor(store) {
    this.store = store;
    this.entry = null;
  }

  invalidate() {
    this.entry = null;
  }

  get() {
    if (this.entry) return this.entry;
    const chunks = this.store.loadChunks();
    const resume = this.store.loadResume();
    const mini = new MiniSearch({
      fields: ['heading', 'text'],
      idField: 'id',
      processTerm,
      searchOptions: {
        boost: { heading: 2.5 },
        prefix: (term) => term.length > 3,
        fuzzy: (term) => (term.length > 5 ? 0.2 : false),
        combineWith: 'OR'
      }
    });
    mini.addAll(chunks.map((c) => ({ id: c.id, heading: `${c.docName} ${c.heading}`, text: c.text })));
    this.entry = {
      chunks,
      mini,
      byId: new Map(chunks.map((c) => [c.id, c])),
      totalChars: chunks.reduce((n, c) => n + c.text.length + c.heading.length + 4, 0),
      outline: buildOutline(chunks),
      glossary: buildGlossary([...resume, ...chunks]),
      resumeText: resume.length ? buildResumeText(resume) : '',
      fullText: null
    };
    return this.entry;
  }

  search(query, k = 8) {
    const idx = this.get();
    const q = normalizeQuery(query);
    if (!q.trim() || !idx.chunks.length) return [];
    return idx.mini.search(q).slice(0, k).map((r) => ({ ...idx.byId.get(r.id), score: r.score }));
  }

  glossary() {
    return this.get().glossary;
  }

  /**
   * Returns the context for one answer.
   *  resumeText: the whole resume (always sent, it is short)
   *  staticText: document content that stays the same for the whole meeting (cached by the provider)
   *  dynamicText: document excerpts picked for this specific question
   */
  buildContext(query, opts = {}) {
    const { contextMode = 'auto', fullDocCharLimit = 80000, maxExcerptChars = 9000, maxFullChars = 500000 } = opts;
    const idx = this.get();
    const base = { resumeText: idx.resumeText, hits: [] };
    if (!idx.chunks.length) return { ...base, mode: 'none', staticText: '', dynamicText: '' };

    const useFull = contextMode === 'full' || (contextMode === 'auto' && idx.totalChars <= fullDocCharLimit);
    if (useFull) {
      if (idx.fullText === null) idx.fullText = buildFullText(idx.chunks);
      let text = idx.fullText;
      if (text.length > maxFullChars) text = text.slice(0, maxFullChars) + '\n(documents truncated)';
      return { ...base, mode: 'full', staticText: 'UPLOADED DOCUMENTS (full text):\n' + text, dynamicText: '' };
    }

    const hits = this.search(query, 10);
    const picked = [];
    const used = new Set();
    let budget = maxExcerptChars;
    const add = (c) => {
      if (!c || used.has(c.id) || budget <= 0) return;
      used.add(c.id);
      picked.push(c);
      budget -= c.text.length + c.heading.length + 40;
    };
    hits.forEach((h, i) => {
      add(h);
      // Pull in the next chunk of the same section for the top hits (tables and long sections get split).
      if (i < 2) {
        const next = idx.byId.get(`${h.docId}:${h.order + 1}`);
        if (next && next.heading === h.heading) add(next);
      }
    });
    const dynamicText = picked.length
      ? picked.map((c, i) => `[${i + 1}] Document: ${c.docName} | Section: ${c.heading}\n${c.text}`).join('\n\n')
      : 'No matching document sections were found for these words.';
    return {
      ...base,
      mode: 'retrieval',
      staticText: 'UPLOADED DOCUMENTS (outline of every document and section):\n' + idx.outline,
      dynamicText,
      hits: picked.map((c) => ({ docName: c.docName, heading: c.heading }))
    };
  }
}

module.exports = { Retrieval, processTerm, normalizeQuery, buildGlossary, buildOutline, STOP_WORDS };
