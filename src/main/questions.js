'use strict';
/**
 * Cheap local checks that run on every transcript line before anything is sent
 * to the answer model. The model makes the final call (it can reply NO_ANSWER),
 * this filter just avoids paying for small talk.
 */

const LEADING_FILLERS = new Set([
  'so', 'and', 'but', 'okay', 'ok', 'um', 'umm', 'uh', 'uhh', 'hmm', 'like', 'basically', 'actually',
  'also', 'then', 'right', 'well', 'hey', 'hi', 'hello', 'sir', 'madam', 'yeah', 'yes', 'alright',
  'now', 'just', 'one', 'quick', 'small', 'question', 'doubt', 'listen', 'see', 'bro', 'boss'
]);

const QUESTION_STARTERS = new Set([
  'what', "what's", 'whats', 'why', 'how', "how's", 'when', 'where', "where's", 'which', 'who', "who's",
  'whom', 'whose', 'can', 'could', 'would', 'will', 'should', 'shall', 'is', 'are', 'was', 'were', 'do',
  'does', 'did', 'have', 'has', 'had', 'may', 'might', "isn't", "aren't", "doesn't", "don't", "didn't",
  "won't", "can't", "couldn't", "wouldn't", "shouldn't", "wasn't", "weren't", "hasn't", "haven't"
]);

const REQUEST_PHRASES = [
  'tell me', 'tell us', 'explain', 'walk me through', 'walk us through', 'what about', 'how about',
  'any idea', 'do you know', 'is there', 'are there', 'what happens', 'what if', 'clarify', 'confirm',
  'correct me', 'i want to know', 'i wanted to know', 'wanted to check', 'want to check', 'can you',
  'could you', 'in the spec', 'in the document', 'as per the', 'according to the',
  'i have a doubt', 'my doubt is', 'not clear', 'not sure how', 'where do we', 'how do we', 'what do we',
  'describe', 'introduce yourself', 'about yourself', 'give me an example', 'give an example', 'share an example',
  'your experience', 'how would you', 'what would you', 'why should', 'walk through', 'elaborate', 'thoughts on',
  'your opinion', 'your view', 'your approach', 'talk about'
];

const HINGLISH_MARKERS = new Set([
  'kya', 'kaise', 'kyun', 'kyon', 'kab', 'kahan', 'kaha', 'kaun', 'kitna', 'kitne', 'kitni', 'konsa',
  'kaunsa', 'kaunsi', 'batao', 'bataiye', 'bataye', 'samjhao', 'samjhaiye', 'samjha'
]);

function words(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9'?\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

function isLikelyQuestion(text, { names = [] } = {}) {
  const t = String(text || '').trim();
  if (!t) return false;
  if (t.includes('?')) return true;
  const lower = ' ' + t.toLowerCase().replace(/\s+/g, ' ') + ' ';
  if (REQUEST_PHRASES.some((p) => lower.includes(' ' + p + ' ') || lower.includes(' ' + p + ','))) return true;

  const w = words(t);
  if (w.some((x) => HINGLISH_MARKERS.has(x))) return true;

  const skip = new Set([...LEADING_FILLERS, ...names.map((n) => String(n).toLowerCase())]);
  let i = 0;
  while (i < w.length && i < 4 && skip.has(w[i])) i++;
  const rest = w.slice(i);
  return rest.length >= 3 && QUESTION_STARTERS.has(rest[0]);
}

const HALLUCINATIONS = new Set([
  'thank you', 'thanks', 'thank you very much', 'thanks for watching', 'thank you for watching',
  'please subscribe', 'subscribe', 'like and subscribe', 'you', 'bye', 'bye bye', 'okay', 'ok', 'hmm',
  'uh', 'um', 'so', 'yeah', 'yes', 'no', 'right', 'oh', 'ah', 'huh', 'mm', 'mhm',
  'subtitles by the amara org community', 'transcribed by', 'music', 'applause', 'silence', 'laughter'
]);

/** Speech models invent short phrases on silence or noise. Drop them. */
function isNoise(text, { prompt = '' } = {}) {
  const norm = String(text || '').toLowerCase().replace(/[^a-z0-9' ]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!norm || norm.length < 2) return true;
  if (HALLUCINATIONS.has(norm)) return true;
  if (/^(\[.*\]|\(.*\))$/.test(String(text).trim())) return true; // [MUSIC], (inaudible)
  if (prompt) {
    const p = prompt.toLowerCase().replace(/[^a-z0-9' ]/g, ' ').replace(/\s+/g, ' ').trim();
    if (norm.length > 12 && p.includes(norm)) return true; // model echoed the vocabulary prompt
    if (norm.startsWith('terms ')) return true;
  }
  return false;
}

/* ---------------- keep only the latest question ---------------- */

const CUES = [
  'what', "what's", 'whats', 'why', 'how', "how's", 'when', 'where', 'which', 'who', 'whom', 'whose',
  'can you', 'could you', 'would you', 'will you', 'do you', 'did you', 'have you', 'are you', 'is there',
  'are there', 'tell me', 'tell us', 'explain', 'describe', 'walk me through', 'walk us through', 'define',
  'give me', 'give an', 'share', 'difference between', 'is it', 'does it', 'should we', 'kya', 'kaise',
  'kyun', 'kab', 'batao', 'samjhao'
].map((c) => c.split(' '));

const DISCOURSE = new Set([
  'ok', 'okay', 'oky', 'okk', 'okey', 'alright', 'right', 'so', 'then', 'and', 'now', 'fine', 'good', 'great',
  'next', 'cool', 'sure', 'hmm', 'um', 'uh', 'well', 'nice', 'perfect', 'achha', 'acha', 'theek', 'thik',
  'understood', 'thanks', 'yes', 'yeah', 'no'
]);
const IMPERATIVE = new Set(['tell', 'explain', 'describe', 'walk', 'define', 'give', 'share', 'batao', 'samjhao']);

const bare = (w) => String(w || '').toLowerCase().replace(/[^a-z0-9']/g, '');

function cueAt(words, i) {
  return CUES.some((c) => c.every((part, j) => bare(words[i + j]) === part));
}

/**
 * "Have you worked on Tableau or Power BI? Okay. Then what is a pivot table?" -> "What is a pivot table?"
 * Works with or without punctuation from the speech model.
 */
function extractQuestion(text) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (!t) return '';
  const sentences = (t.match(/[^.?!]+[.?!]*/g) || [t]).map((x) => x.trim()).filter(Boolean);
  let idx = sentences.length - 1;
  for (let i = sentences.length - 1; i >= 0; i--) {
    if (/\?\s*$/.test(sentences[i]) || cueAt(sentences[i].split(' '), 0)) { idx = i; break; }
  }
  const words = sentences[idx].split(' ');
  // Start at the last question word that follows a filler like "okay", "then", "so", or a comma.
  let start = 0;
  for (let i = 1; i < words.length; i++) {
    if (cueAt(words, i) && (DISCOURSE.has(bare(words[i - 1])) || /[,;:]$/.test(words[i - 1]))) start = i;
  }
  let q = words.slice(start).join(' ').replace(/^[,;:\s]+/, '').trim();
  if (!q) return '';
  q = q.charAt(0).toUpperCase() + q.slice(1);
  const asks = /\?$/.test(q) || cueAt(q.split(' '), 0);
  if (!asks) return q; // no question in it: keep the last sentence as it was said
  const end = IMPERATIVE.has(bare(q.split(' ')[0])) ? '.' : '?';
  return q.replace(/[.?!]*$/, end);
}

module.exports = { isLikelyQuestion, isNoise, extractQuestion };
