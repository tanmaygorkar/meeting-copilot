'use strict';
/**
 * Tests against the real AI services, run in GitHub Actions before every release.
 * Keys come from the environment (repository secrets), any that are set:
 *   OPENAI_API_KEY, GROQ_API_KEY, GEMINI_API_KEY, ANTHROPIC_API_KEY
 * Writes test/real/out/report.md, report.json and the speech files used by test/e2e/real-e2e.js.
 * Exits 1 if a core check fails. Problems with one account (bad key, no credit) are warnings,
 * because the app switches to another service by itself.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { AI, ENGINES, detectEngine } = require('../../src/main/ai');
const P = require('../../src/main/providers');
const { pcm16ToWav } = require('../../src/main/audio-utils');
const { Store } = require('../../src/main/store');
const { ingestFile } = require('../../src/main/ingest');
const { Retrieval } = require('../../src/main/retrieval');
const { Copilot } = require('../../src/main/copilot');

const OUT = path.join(__dirname, 'out');
fs.mkdirSync(OUT, { recursive: true });
const FIX = path.join(__dirname, '..', 'fixtures');
const ENV = { openai: 'OPENAI_API_KEY', groq: 'GROQ_API_KEY', gemini: 'GEMINI_API_KEY', anthropic: 'ANTHROPIC_API_KEY' };
const KEYS = Object.fromEntries(Object.entries(ENV).map(([e, v]) => [e, String(process.env[v] || '').trim()]).filter(([, k]) => k));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------- report ---------------- */

const rows = [];
const tables = {};
function record(section, name, status, detail = '') {
  const full = String(detail).replace(/\s+/g, ' ');
  // Errors, warnings and model lists are kept whole: they are what gets fixed next.
  const keep = status === 'fail' || status === 'warn' || section === 'models' || section === 'keys' ? 2000 : 400;
  rows.push({ section, name, status, detail: full.slice(0, keep) });
  const mark = { pass: 'ok  ', fail: 'FAIL', warn: 'WARN', info: 'info', skip: 'skip' }[status];
  console.log(`  ${mark} [${section}] ${name}${full ? '  ' + full.slice(0, keep) : ''}`);
}
function tableRow(name, cells) { (tables[name] = tables[name] || []).push(cells); }
async function check(section, name, fn, { core = true } = {}) {
  try {
    const r = await fn();
    const ok = r === true || (r && r.ok);
    record(section, name, ok ? 'pass' : core ? 'fail' : 'warn', r && r.detail !== undefined ? r.detail : '');
  } catch (e) {
    record(section, name, core ? 'fail' : 'warn', e.message);
  }
}

/* ---------------- helpers ---------------- */

function memStore(keys, extra = {}) {
  let s = { keys: { ...keys }, engines: { stt: 'auto', answers: 'auto' }, models: {}, resolved: {}, language: 'en', ...extra };
  return {
    getSettings: () => JSON.parse(JSON.stringify(s)),
    saveSettings: (p) => { s = { ...s, ...p, resolved: { ...s.resolved, ...(p.resolved || {}) } }; return s; }
  };
}
const timeout = (ms = 30000) => AbortSignal.timeout(ms);

function words(t) {
  return String(t || '').toLowerCase().replace(/power\s*bi/g, 'powerbi').replace(/\bok\b/g, 'okay')
    .replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean);
}
function wer(ref, hyp) {
  const r = words(ref);
  const h = words(hyp);
  const d = Array.from({ length: r.length + 1 }, (_, i) => [i, ...Array(h.length).fill(0)]);
  for (let j = 1; j <= h.length; j++) d[0][j] = j;
  for (let i = 1; i <= r.length; i++) {
    for (let j = 1; j <= h.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (r[i - 1] === h[j - 1] ? 0 : 1));
    }
  }
  return r.length ? d[r.length][h.length] / r.length : 0;
}

/** 24 kHz to 16 kHz, linear interpolation. */
function resample(pcm, from, to) {
  const n = Math.floor(pcm.length * to / from);
  const out = new Int16Array(n);
  const step = from / to;
  for (let i = 0; i < n; i++) {
    const x = i * step;
    const i0 = Math.floor(x);
    const f = x - i0;
    const a = pcm[i0] || 0;
    const b = pcm[Math.min(i0 + 1, pcm.length - 1)] || 0;
    out[i] = Math.round(a + (b - a) * f);
  }
  return out;
}

const UTTERANCES = [
  { id: 'smalltalk', text: 'Hi, thanks for joining. Can you hear me clearly?' },
  { id: 'pivot', text: 'Have you worked on Tableau or Power BI? Okay. Then what is a pivot table?' },
  { id: 'resume', text: 'Tell me about a project where you wrote the functional specifications yourself.' },
  { id: 'docs', text: 'In the scheduled callback feature, what is the maximum number of retry attempts?' }
];

/* Speech for the tests. OpenAI's voice is the most natural; if that account cannot be used,
   Piper (a free voice that runs on the test machine) and then eSpeak are used instead. */
const { execFileSync } = require('child_process');
function readWav(file) {
  const b = fs.readFileSync(file);
  let o = 12;
  let rate = 16000;
  let data = null;
  while (o + 8 <= b.length) {
    const id = b.toString('ascii', o, o + 4);
    const size = b.readUInt32LE(o + 4);
    if (id === 'fmt ') rate = b.readUInt32LE(o + 12);
    if (id === 'data') { data = b.subarray(o + 8, o + 8 + size); break; }
    o += 8 + size + (size % 2);
  }
  const pcm = new Int16Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.length - (data.length % 2)));
  return rate === 16000 ? pcm : resample(pcm, rate, 16000);
}
function localTts(text) {
  const out = path.join(os.tmpdir(), `tts-${Date.now()}.wav`);
  const errors = [];
  if (process.env.PIPER_VOICE && fs.existsSync(process.env.PIPER_VOICE)) {
    try {
      execFileSync('python3', ['-m', 'piper', '-m', process.env.PIPER_VOICE, '-f', out], { input: text, stdio: ['pipe', 'ignore', 'pipe'] });
      return { pcm: readWav(out), model: 'Piper (local voice)' };
    } catch (e) { errors.push('piper: ' + String(e.stderr || e.message).slice(0, 200)); }
  }
  try {
    execFileSync('espeak-ng', ['-v', 'en-us', '-s', '150', '-w', out, text]);
    return { pcm: readWav(out), model: 'eSpeak (local voice)' };
  } catch (e) { errors.push('espeak: ' + e.message); }
  throw new Error(errors.join(' | '));
}

let openaiTtsError = null;
async function tts(text) {
  if (KEYS.openai && !openaiTtsError) {
    try { return await openaiTts(text); } catch (e) {
      openaiTtsError = e;
      record('speech', 'OpenAI voice for the test speech', 'warn', `${e.message}. Using a local voice instead.`);
    }
  }
  return localTts(text);
}

async function openaiTts(text) {
  const attempts = [
    { model: 'gpt-4o-mini-tts', voice: 'alloy', instructions: 'Speak in a natural Indian English accent, like an interviewer on a video call. Normal pace.' },
    { model: 'tts-1', voice: 'alloy' }
  ];
  let last;
  for (const a of attempts) {
    try {
      const res = await fetch('https://api.openai.com/v1/audio/speech', {
        method: 'POST',
        headers: { Authorization: `Bearer ${KEYS.openai}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...a, input: text, response_format: 'pcm' }),
        signal: timeout(60000)
      });
      if (!res.ok) throw new Error(`${a.model} ${res.status}: ${(await res.text()).slice(0, 160)}`);
      const buf = Buffer.from(await res.arrayBuffer());
      const pcm24 = new Int16Array(buf.buffer, buf.byteOffset, Math.floor(buf.length / 2));
      return { pcm: resample(pcm24, 24000, 16000), model: a.model };
    } catch (e) { last = e; }
  }
  throw last;
}

/* Direct calls to one model, so the report shows which default models work on these accounts. */
async function chatModel(engine, model, endpoint, { user, images = [] }) {
  const ai = new AI({ store: memStore({ [engine]: KEYS[engine] }), fetchImpl: fetch });
  let text = '';
  const t0 = Date.now();
  let first = 0;
  for await (const piece of ai.chatOnce(engine, model, KEYS[engine], {
    systemBlocks: [{ text: 'You are a helpful assistant in a job interview. Answer in at most two short sentences.' }],
    user, images, maxTokens: 200, signal: timeout(), endpoint
  })) {
    if (!first) first = Date.now() - t0;
    text += piece;
  }
  return { text: text.trim(), first, ms: Date.now() - t0 };
}
async function sttModel(engine, model, endpoint, wav) {
  const t0 = Date.now();
  const text = engine === 'gemini'
    ? await P.geminiTranscribe({ endpoint, apiKey: KEYS[engine], model, wav, language: 'en', fetchImpl: fetch, signal: timeout() })
    : await P.openaiTranscribe({ baseUrl: ENGINES[engine].baseUrl, apiKey: KEYS[engine], model, language: 'en', wav, fetchImpl: fetch, signal: timeout(), label: ENGINES[engine].label });
  return { text: String(text).trim(), ms: Date.now() - t0 };
}

/** Finds which Gemini endpoint accepts this key. */
async function geminiEndpoint() {
  const ai = new AI({ store: memStore({ gemini: KEYS.gemini }), fetchImpl: fetch });
  const errors = [];
  for (const ep of ai.geminiEndpoints(KEYS.gemini)) {
    for (const model of ENGINES.gemini.chat) {
      try {
        await chatModel('gemini', model, ep, { user: 'Reply with OK.' });
        return { endpoint: ep, errors };
      } catch (e) {
        errors.push(`${ep}/${model}: ${e.message}`);
        if (e.kind === 'auth') break;
      }
    }
  }
  return { endpoint: null, errors };
}

const accountProblem = (e) => ['auth', 'quota'].includes(e && e.kind);

/* ---------------- the tests ---------------- */

async function main() {
  console.log('Real AI tests\n');
  const have = Object.keys(KEYS);
  record('keys', 'keys available', have.length ? 'info' : 'fail', have.map((e) => ENGINES[e].label).join(', ') || 'none');
  if (!have.length) return finish();
  for (const [engine, key] of Object.entries(KEYS)) {
    const got = detectEngine(key);
    record('keys', `${ENV[engine]} is recognised as ${ENGINES[engine].label}`, got === engine ? 'pass' : 'fail', got ? `detected ${got}` : 'prefix not recognised');
  }

  /* model lists, to keep the defaults current */
  const geminiEp = KEYS.gemini ? await geminiEndpoint() : null;
  if (geminiEp) record('keys', 'Gemini key works on', geminiEp.endpoint ? 'pass' : 'warn', geminiEp.endpoint || geminiEp.errors.join(' | '));
  for (const engine of have) {
    try {
      let ids = [];
      if (engine === 'openai' || engine === 'groq') ids = await P.openaiListModels({ baseUrl: ENGINES[engine].baseUrl, apiKey: KEYS[engine], fetchImpl: fetch });
      else if (engine === 'gemini') {
        for (const ep of geminiEp && geminiEp.endpoint ? [geminiEp.endpoint] : ['studio', 'vertex']) {
          try {
            ids = ids.concat(await P.geminiListModels({ endpoint: ep, apiKey: KEYS.gemini, fetchImpl: fetch }));
          } catch (e) {
            record('models', `Google Gemini model list on ${ep}`, 'info', e.message);
          }
        }
        if (!ids.length) continue;
      } else continue;
      const wanted = [...new Set([...ENGINES[engine].chat, ...ENGINES[engine].vision, ...ENGINES[engine].stt])];
      const missing = wanted.filter((m) => !ids.includes(m));
      const interesting = ids.filter((m) => /gpt-4\.1|gpt-4o|gpt-5|transcribe|whisper|llama|gpt-oss|gemini-[23]|qwen|kimi|scout|maverick/i.test(m)).sort();
      record('models', `${ENGINES[engine].label} model list`, 'info', `${ids.length} models. Defaults missing: ${missing.join(', ') || 'none'}. Available: ${interesting.join(', ')}`);
    } catch (e) {
      record('models', `${ENGINES[engine].label} model list`, 'info', e.message);
    }
  }

  /* speech for the tests */
  const speech = {};
  for (const u of UTTERANCES) {
    try {
      const { pcm, model } = await tts(u.text);
      speech[u.id] = pcm;
      fs.writeFileSync(path.join(OUT, `${u.id}.wav`), pcm16ToWav(pcm, 16000));
      record('speech', `generated "${u.id}"`, 'pass', `${(pcm.length / 16000).toFixed(1)} s with ${model}`);
    } catch (e) {
      record('speech', `generated "${u.id}"`, 'fail', e.message);
      return finish();
    }
  }
  // One file with pauses between the speakers' sentences, for the Electron test's fake microphone.
  const gap = (s) => new Int16Array(16000 * s).map(() => Math.round((Math.random() - 0.5) * 30));
  const parts = [gap(1.5)];
  for (const u of UTTERANCES) parts.push(speech[u.id], gap(2.5));
  const total = parts.reduce((n, p) => n + p.length, 0);
  const all = new Int16Array(total);
  let o = 0;
  for (const p of parts) { all.set(p, o); o += p.length; }
  fs.writeFileSync(path.join(OUT, 'interview.wav'), pcm16ToWav(all, 16000));
  fs.writeFileSync(path.join(OUT, 'utterances.json'), JSON.stringify(UTTERANCES));

  /* every engine and model on its own */
  const slidePng = fs.readFileSync(path.join(FIX, 'slide-sql.png')).toString('base64');
  for (const engine of have) {
    const label = ENGINES[engine].label;
    const endpoint = engine === 'gemini' ? (geminiEp && geminiEp.endpoint) : null;
    if (engine === 'gemini' && !endpoint) { record(label, 'Gemini key', 'warn', 'neither Gemini endpoint accepted the key, the app will use the other services'); continue; }

    for (const job of ['chat', 'vision', 'stt']) {
      const models = ENGINES[engine][job];
      if (!models.length) continue;
      const results = [];
      for (const model of models) {
        try {
          if (job === 'chat') {
            const r = await chatModel(engine, model, endpoint, { user: 'What is a pivot table?' });
            const good = /pivot/i.test(r.text) && /(summar|group|aggregat|total)/i.test(r.text);
            results.push({ model, ok: good, ms: r.ms, first: r.first, note: r.text.slice(0, 90) });
          } else if (job === 'vision') {
            const r = await chatModel(engine, model, endpoint, { user: 'What does the SQL on this slide calculate?', images: [{ mediaType: 'image/png', data: slidePng }] });
            const good = /region/i.test(r.text) && /(total|sum)/i.test(r.text);
            results.push({ model, ok: good, ms: r.ms, first: r.first, note: r.text.slice(0, 90) });
          } else {
            let sum = 0;
            let ms = 0;
            const heard = [];
            for (const id of ['pivot', 'resume', 'docs']) {
              const r = await sttModel(engine, model, endpoint, pcm16ToWav(speech[id], 16000));
              sum += wer(UTTERANCES.find((u) => u.id === id).text, r.text);
              ms += r.ms;
              heard.push(r.text);
            }
            const avg = sum / 3;
            results.push({ model, ok: avg <= 0.2, ms: Math.round(ms / 3), wer: avg, note: heard[0].slice(0, 90) });
          }
        } catch (e) {
          results.push({ model, ok: false, error: e, note: `${e.kind || ''} ${e.message}`.slice(0, 120) });
        }
        await sleep(300);
      }
      for (const r of results) {
        tableRow('models', [label, job === 'stt' ? 'hearing' : job === 'chat' ? 'answers' : 'screenshots', r.model, r.ok ? 'works' : 'no',
          r.ms ? `${(r.ms / 1000).toFixed(1)} s${r.first ? ` (first words ${(r.first / 1000).toFixed(1)} s)` : ''}` : '', r.wer !== undefined ? `${Math.round(r.wer * 100)}%` : '', r.note]);
      }
      const working = results.filter((r) => r.ok);
      const jobName = job === 'stt' ? 'hearing' : job === 'chat' ? 'answers' : 'screenshots';
      if (working.length) {
        record(label, `${jobName}: a default model works`, 'pass', `${working.map((r) => r.model).join(', ')}`);
      } else if (results.every((r) => r.error && accountProblem(r.error))) {
        record(label, `${jobName}: key or account problem`, 'warn', results[0].note);
      } else {
        record(label, `${jobName}: no default model works`, 'fail', results.map((r) => `${r.model}: ${r.note}`).join(' | '));
      }
    }
  }

  /* the app as a whole, with every key, in automatic mode */
  await appFlows(speech);
  return finish();
}

async function appFlows(speech) {
  const S = 'app';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-real-'));
  const store = new Store(dir, { safeStorage: null });
  for (const k of Object.values(KEYS)) store.setKey(k);
  store.saveSettings({ userName: 'Riya', level: 'auto', answerMode: 'auto' });
  for (const f of ['Sample_Spec.docx', 'Template_Notes.md']) {
    const id = f.replace(/\W/g, '');
    const parsed = await ingestFile(path.join(FIX, f), { docId: id });
    store.addDoc({ id, name: parsed.name, ext: parsed.ext, size: 1, chars: parsed.chars, chunks: parsed.chunks });
  }
  const cv = await ingestFile(path.join(FIX, 'Sample_Resume.docx'), { docId: 'cv' });
  store.setResume({ id: 'cv', name: cv.name, ext: cv.ext, size: 1, chars: cv.chars, chunks: cv.chunks });

  const ai = new AI({ store, fetchImpl: fetch });
  const copilot = new Copilot({ store, retrieval: new Retrieval(store), ai });
  const events = [];
  let busy = 0;
  copilot.on('event', (e) => {
    events.push({ ...e, at: Date.now() });
    if (e.type === 'busy') busy += e.delta;
  });
  const idle = async (ms = 60000) => {
    const t0 = Date.now();
    await sleep(200);
    while (busy > 0 && Date.now() - t0 < ms) await sleep(100);
  };
  const answersSince = (n) => events.slice(n).filter((e) => e.type === 'answer-end');
  const said = (a) => (a ? `${a.text.slice(0, 160)}${a.error ? ` ERROR: ${a.error}` : ''} by ${a.engine || 'nobody'}` : 'no answer');
  const firstWords = (n, t0) => { const d = events.slice(n).find((e) => e.type === 'answer-delta' && e.delta.trim()); return d ? (d.at - t0) / 1000 : 0; };
  const pause = () => sleep(Number(process.env.MC_TEST_PAUSE_MS || 4000)); // people pause between questions
  copilot.startSession();

  // Heard speech, in automatic mode
  const heardChecks = {
    smalltalk: { core: false, want: (a) => !a, say: 'small talk gets no answer' },
    pivot: { want: (a) => a && /pivot/i.test(a.text) && /(summar|group|aggregat)/i.test(a.text), say: 'pivot table question answered' },
    resume: { want: (a) => a && /(Example Tech|IVR|queue|callback)/i.test(a.text), say: 'experience question answered from the resume' },
    docs: { want: (a) => a && /\b(3|three)\b/i.test(a.text), say: 'document question answered (3 retry attempts)' }
  };
  for (const u of UTTERANCES) {
    await pause();
    const n = events.length;
    const t0 = Date.now();
    await copilot.handleUtterance({ source: 'meeting', pcm: speech[u.id], sampleRate: 16000, startedAt: t0 });
    await idle();
    const heard = events.slice(n).find((e) => e.type === 'transcript');
    const start = events.slice(n).find((e) => e.type === 'answer-start');
    const end = answersSince(n)[0];
    const err = events.slice(n).find((e) => e.type === 'error');
    const c = heardChecks[u.id];
    const latency = start ? `heard to first words ${((start.at - t0) / 1000).toFixed(1)} s` : '';
    record(S, `${c.say}`, err ? 'fail' : c.want(end) ? 'pass' : c.core === false ? 'warn' : 'fail',
      `heard "${heard ? heard.entry.text : ''}"${start ? `; card "${start.question}"` : ''}${end ? `; answer "${end.text.slice(0, 140)}" by ${end.engine}` : ''}${latency ? `; ${latency}` : ''}${err ? `; error ${err.message}` : ''}`);
    if (u.id === 'pivot' && start) {
      record(S, 'card shows only the question, not the chat before it', /^(then )?what is a pivot table\?$/i.test(start.question) ? 'pass' : 'fail', start.question);
    }
    if (start) {
      const secs = (start.at - t0) / 1000;
      record(S, `speed for "${u.id}"`, secs <= 5 ? 'pass' : secs <= 12 ? 'warn' : 'fail', `${secs.toFixed(1)} s from end of speech to first words on screen`);
    }
  }

  // Typed question
  await pause();
  let n = events.length;
  let t0 = Date.now();
  copilot.ask('What is the difference between INNER JOIN and LEFT JOIN?', { origin: 'overlay' });
  await idle();
  let a = answersSince(n)[0];
  record(S, 'typed question answered', a && /match/i.test(a.text) && /(all|every)/i.test(a.text) ? 'pass' : 'fail', `${said(a)}; first words after ${firstWords(n, t0).toFixed(1)} s`);

  // Screenshot (the app sends a JPEG of the screen)
  const jpg = fs.readFileSync(path.join(FIX, 'slide-sql.jpg')).toString('base64');
  await pause();
  n = events.length;
  t0 = Date.now();
  copilot.screenshot({ image: jpg, thumb: null });
  await idle();
  a = answersSince(n)[0];
  record(S, 'screenshot answered from what is on screen', a && /region/i.test(a.text) && /(total|sum)/i.test(a.text) ? 'pass' : 'fail', `${said(a)}; first words after ${firstWords(n, t0).toFixed(1)} s`);
  await pause();
  n = events.length;
  t0 = Date.now();
  copilot.screenshot({ image: jpg, thumb: null, note: 'which clause groups the rows?' });
  await idle();
  a = answersSince(n)[0];
  record(S, 'screenshot with a typed focus', a && /GROUP BY/i.test(a.text) ? 'pass' : 'fail', `${said(a)}; first words after ${firstWords(n, t0).toFixed(1)} s`);

  // Backspace: keep only the question
  store.saveSettings({ answerMode: 'manual' });
  copilot.clearBuffer();
  await copilot.handleUtterance({ source: 'meeting', pcm: speech.pivot, sampleRate: 16000, startedAt: Date.now() });
  for (const [label, text] of [['heard speech', null], ['Indian English typed', 'have you worked on table or power BI oky then what is pivot table']]) {
    n = events.length;
    const r = copilot.trimQuestion(text);
    const t0 = Date.now();
    let trimmed = null;
    while (!trimmed && Date.now() - t0 < 10000) {
      await sleep(100);
      trimmed = events.slice(n).find((e) => e.type === 'trimmed' && e.id === r.id);
    }
    record(S, `backspace quick result (${label})`, /pivot table\?$/i.test(r.quick) && !/power|tableau/i.test(r.quick) ? 'pass' : 'fail', r.quick);
    record(S, `backspace AI clean up (${label})`, trimmed && /pivot table/i.test(trimmed.text) && !/power|tableau/i.test(trimmed.text) && trimmed.text.length < 80 ? 'pass' : 'fail',
      trimmed ? `"${trimmed.text}" in ${((trimmed.at - t0) / 1000).toFixed(1)} s` : 'no result in 10 s');
  }
  copilot.endSession();

  // Documents as big as real functional specs, with one fact in the middle: one small enough to be
  // sent whole with every question, one so big that only the best matching sections are sent.
  for (const sections of [24, 60]) {
    const topics = ['Login', 'Agent states', 'Queue routing', 'Wrap up codes', 'Reports', 'Dialer pacing', 'Recording', 'Audit trail', 'SLA alerts', 'Wallboard'];
    const middle = Math.round(sections / 2);
    let md = '# AcmeConnect Contact Center Functional Specification\n\n';
    for (let i = 1; i <= sections; i++) {
      const t = topics[i % topics.length];
      md += `## ${i} ${t} rules, part ${Math.ceil(i / 10)}\n\n`;
      for (let k = 1; k <= 6; k++) {
        md += `${i}.${k} The ${t.toLowerCase()} module validates every request from the agent desktop and the supervisor console. ` +
          `When a rule fails the system shows a clear message, writes an audit entry with the user, time and old and new values, ` +
          `and the configuration can be changed by an administrator without a release. Default values come from the tenant settings.\n\n`;
      }
      if (i === middle) md += `${i}.7 VIP callbacks that are not answered escalate to the supervisor after 47 minutes, and the supervisor gets a desktop alert.\n\n`;
    }
    const file = path.join(os.tmpdir(), `AcmeConnect_FS_${sections}.md`);
    fs.writeFileSync(file, md);
    const big = await ingestFile(file, { docId: 'bigfs' });
    store.addDoc({ id: 'bigfs', name: big.name, ext: big.ext, size: md.length, chars: big.chars, chunks: big.chunks });
    copilot.retrieval = new Retrieval(store);
    const mode = copilot.retrieval.buildContext('VIP callbacks escalate', { contextMode: 'auto', fullDocCharLimit: store.getSettings().fullDocCharLimit }).mode;
    await pause();
    const n2 = events.length;
    const t1 = Date.now();
    copilot.ask('After how many minutes do unanswered VIP callbacks escalate to the supervisor?', { origin: 'setup' });
    await idle();
    const a2 = answersSince(n2)[0];
    const secs = firstWords(n2, t1);
    const label = `document of ${Math.round(big.chars / 1000)}k characters (${mode === 'full' ? 'sent whole' : 'best sections'})`;
    record(S, `${label}: finds a fact in the middle`, a2 && /\b47\b/.test(a2.text) ? 'pass' : 'fail', `${said(a2)}; first words after ${secs.toFixed(1)} s`);
    if (a2 && !a2.error) record(S, `${label}: speed`, secs <= 6 ? 'pass' : secs <= 12 ? 'warn' : 'fail', `${secs.toFixed(1)} s to first words`);
    store.removeDoc('bigfs');
  }
  copilot.retrieval = new Retrieval(store);

  // Fallback: a broken key in first place is skipped automatically
  const others = Object.keys(KEYS).filter((e) => e !== 'openai');
  if (others.length) {
    const broken = new AI({ store: memStore({ ...KEYS, openai: 'sk-proj-invalid-key-for-testing-000000' }), fetchImpl: fetch });
    await check(S, 'a broken OpenAI key falls back to another service for answers', async () => {
      const text = await broken.complete({ systemBlocks: [{ text: 'Answer in one sentence.' }], user: 'What is a pivot table?', signal: timeout(60000) });
      return { ok: /pivot/i.test(text) && broken.last.chat.engine !== 'openai', detail: `${broken.last.chat.label} ${broken.last.chat.model}: ${text.slice(0, 100)}` };
    });
    if (KEYS.groq || KEYS.gemini) {
      await check(S, 'a broken OpenAI key falls back to another service for hearing', async () => {
        const text = await broken.transcribe(pcm16ToWav(speech.pivot, 16000), { signal: timeout(60000) });
        return { ok: /pivot/i.test(text) && broken.last.stt.engine !== 'openai', detail: `${broken.last.stt.label} ${broken.last.stt.model}: ${text}` };
      });
    }
  }
}

function finish() {
  const fails = rows.filter((r) => r.status === 'fail');
  const warns = rows.filter((r) => r.status === 'warn');
  const icon = { pass: '✅', fail: '❌', warn: '⚠️', info: 'ℹ️', skip: '⏭️' };
  let md = `# Real AI test report\n\n${fails.length ? `**${fails.length} failed**` : '**All core checks passed**'}, ${warns.length} warnings, ${rows.filter((r) => r.status === 'pass').length} passed.\n\n`;
  md += '| | Area | Check | Detail |\n|---|---|---|---|\n';
  for (const r of rows) md += `| ${icon[r.status]} | ${r.section} | ${r.name} | ${r.detail.replace(/\|/g, '/')} |\n`;
  if (tables.models) {
    md += '\n## Every default model\n\n| Service | Job | Model | Result | Time | Word error | Sample |\n|---|---|---|---|---|---|---|\n';
    for (const c of tables.models) md += `| ${c.map((x) => String(x).replace(/\|/g, '/').replace(/\s+/g, ' ')).join(' | ')} |\n`;
  }
  fs.writeFileSync(path.join(OUT, 'report.md'), md);
  fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify({ rows, tables }, null, 2));
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + '\n');
  console.log(`\n${rows.length} checks: ${fails.length} failed, ${warns.length} warnings`);
  process.exit(fails.length ? 1 : 0);
}

main().catch((e) => {
  record('run', 'test script crashed', 'fail', e.stack || e.message);
  finish();
});
