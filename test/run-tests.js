'use strict';
/* Plain Node tests for everything that does not need a screen or microphone. Run: npm test */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { ingestFile, sectionsFromHtml, sectionsFromPlain } = require('../src/main/ingest');
const { Retrieval, normalizeQuery } = require('../src/main/retrieval');
const { isLikelyQuestion, isNoise, extractQuestion } = require('../src/main/questions');
const { pcm16ToWav, buildMultipart } = require('../src/main/audio-utils');
const { parseSSE } = require('../src/main/sse');
const providers = require('../src/main/providers');
const { AI, ENGINES, FIRST_WORDS_MS, HEDGE_MS, detectEngine } = require('../src/main/ai');
const { Store } = require('../src/main/store');
const { Copilot } = require('../src/main/copilot');
const { buildPrompt } = require('../src/main/prompts');

const FIX = path.join(__dirname, 'fixtures');
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

const fakeSafe = {
  isEncryptionAvailable: () => true,
  encryptString: (s) => Buffer.from('X' + Buffer.from(s).toString('base64')),
  decryptString: (b) => Buffer.from(b.toString().slice(1), 'base64').toString()
};

async function makeStoreWithDocs({ resume = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcopilot-'));
  const store = new Store(dir, { safeStorage: fakeSafe });
  for (const f of ['Sample_Spec.docx', 'Template_Notes.md']) {
    const id = f.replace(/\W/g, '');
    const parsed = await ingestFile(path.join(FIX, f), { docId: id });
    store.addDoc({ id, name: parsed.name, ext: parsed.ext, size: 1, chars: parsed.chars, chunks: parsed.chunks });
  }
  if (resume) {
    const parsed = await ingestFile(path.join(FIX, 'Sample_Resume.docx'), { docId: 'cv' });
    store.setResume({ id: 'cv', name: parsed.name, ext: parsed.ext, size: 1, chars: parsed.chars, chunks: parsed.chunks });
  }
  return { store, dir };
}

function streamFrom(strings) {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(c) { for (const s of strings) c.enqueue(enc.encode(s)); c.close(); }
  });
}

/* ---------------- ingestion ---------------- */

test('docx: headings, tables and bold pseudo headings', async () => {
  const r = await ingestFile(path.join(FIX, 'Sample_Spec.docx'), { docId: 'd' });
  const headings = r.chunks.map((c) => c.heading);
  assert(headings.includes('4 Callback Retry Rules'));
  assert(headings.includes('4 Callback Retry Rules > 4.2 Busy and DND Handling'));
  assert(headings.includes('3 Callback Creation > 3.1 Fields > Validation Messages'));
  const fields = r.chunks.find((c) => c.heading === '3 Callback Creation > 3.1 Fields');
  assert.match(fields.text, /Field Name: Notes; Type: Text; Mandatory: No; Validation: Maximum 500 characters/);
});

test('pdf: headings found and table columns kept apart', async () => {
  const r = await ingestFile(path.join(FIX, 'Sample_Spec.pdf'), { docId: 'p' });
  const roles = r.chunks.find((c) => c.heading === '2 Roles and Permissions');
  assert(roles, r.chunks.map((c) => c.heading).join(', '));
  assert.match(roles.text, /Supervisor \| Yes \| Yes/);
  assert(r.chunks.some((c) => c.heading === '4 Callback Retry Rules > 4.2 Busy and DND Handling'));
});

test('html: nested divs, lists, selects', () => {
  const s = sectionsFromHtml(`<h2>Queue Screen</h2><div><div class="row"><span>Queue name</span> <b>required</b></div>
    <ul><li>Max 50 chars<ul><li>No emojis</li></ul></li></ul><select><option>Round robin</option><option>Longest idle</option></select></div>
    <script>var x = 1</script>`);
  assert.strictEqual(s[0].headingPath[0], 'Queue Screen');
  const text = s[0].lines.join('\n');
  assert.match(text, /Queue name required/);
  assert.match(text, /- Max 50 chars\n {2}- No emojis/);
  assert.match(text, /Options: Round robin, Longest idle/);
  assert(!/var x/.test(text));
});

test('plain text (pdf style): numbered headings, TOC and page numbers skipped', () => {
  const s = sectionsFromPlain('Table of contents\n4.2 Retry Rules ........ 12\n4 Callback Retry Rules\nMax attempts is 3.\nPage 3 of 10\n4.2 Retry Rules\nInterval 10 min.');
  assert.deepStrictEqual(s.map((x) => x.headingPath.join(' > ')), ['', '4 Callback Retry Rules', '4 Callback Retry Rules > 4.2 Retry Rules']);
  assert(!s.some((x) => x.lines.some((l) => /Page 3/.test(l))));
});

/* ---------------- retrieval ---------------- */

test('retrieval finds the right section from a spoken question', async () => {
  const { store } = await makeStoreWithDocs();
  const r = new Retrieval(store);
  const top = (q) => r.search(q, 3)[0];
  assert.strictEqual(top("so what's the maximum number of retry attempts for a callback").heading, '4 Callback Retry Rules');
  const reassign = r.search('who can reassign a callback', 3).map((c) => c.heading);
  assert(reassign.includes('2 Roles and Permissions') && reassign.includes('5 Ownership and Reassignment'), reassign.join(', '));
  assert.match(top('how many templates can we create per WABA account').heading, /4 Limits/);
  assert.match(top('notes field max length').text, /500 characters/);
  assert.strictEqual(top('what happens if the number is on DND').heading, '4 Callback Retry Rules > 4.2 Busy and DND Handling');
  assert.strictEqual(normalizeQuery('callback from the I.V.R. menu'), 'callback from the IVR menu');
  assert.strictEqual(top('callback from the I.V.R. menu').heading, '6 IVR Integration');
});

test('context: full mode for small projects, retrieval for big ones', async () => {
  const { store } = await makeStoreWithDocs();
  const r = new Retrieval(store);
  const full = r.buildContext('retry', { contextMode: 'auto', fullDocCharLimit: 80000 });
  assert.strictEqual(full.mode, 'full');
  assert.match(full.staticText, /===== DOCUMENT: Sample_Spec.docx =====/);
  assert.match(full.resumeText, /Business Analyst, Example Tech/);
  assert.match(full.staticText, /Maximum retry attempts: 3/);
  const part = r.buildContext('retry attempts', { contextMode: 'auto', fullDocCharLimit: 100 });
  assert.strictEqual(part.mode, 'retrieval');
  assert.match(part.staticText, /outline of every document/);
  assert.match(part.dynamicText, /^\[1\] Document: Sample_Spec.docx \| Section: 4 Callback Retry Rules/);
  assert(r.glossary().includes('IVR'));
  assert(r.glossary().includes('AcmeConnect'));
  assert(r.glossary().includes('Tableau') || r.glossary().includes('Azure Boards') || r.glossary().includes('JIRA'), 'resume terms in glossary');
});

/* ---------------- question detection ---------------- */

test('question detection', () => {
  const yes = [
    'What is the retry interval',
    'so basically how does the supervisor reassign it',
    'Tanmay, is the notes field mandatory',
    'Can you tell me the validation for the number',
    'callback ka retry kitna hai',
    'and what happens if the agent is offline',
    'The DND case is handled right?',
    'I wanted to know about the IVR flow',
    'Describe your approach to requirement gathering',
    'Introduce yourself please'
  ];
  const no = ['Okay let us move to the next item', 'I will share the screen now', 'yeah that sounds good', 'Thanks everyone'];
  for (const q of yes) assert(isLikelyQuestion(q, { names: ['Tanmay'] }), 'should be question: ' + q);
  for (const q of no) assert(!isLikelyQuestion(q, { names: ['Tanmay'] }), 'should not be question: ' + q);
});

test('speech noise filter', () => {
  for (const t of ['Thank you.', ' you ', '[MUSIC]', 'Thanks for watching!', '...']) assert(isNoise(t), t);
  assert(isNoise('AcmeConnect, IVR, DLT', { prompt: 'Terms: AcmeConnect, IVR, DLT, Callback Retry Rules.' }));
  assert(!isNoise('What is the retry count?'));
});

/* ---------------- audio + http helpers ---------------- */

test('wav header', () => {
  const pcm = new Int16Array([0, 1000, -1000, 32767]);
  const wav = pcm16ToWav(pcm, 16000);
  assert.strictEqual(wav.length, 44 + 8);
  assert.strictEqual(wav.toString('ascii', 0, 4), 'RIFF');
  assert.strictEqual(wav.readUInt32LE(24), 16000);
  assert.strictEqual(wav.readInt16LE(44 + 6), 32767);
});

test('multipart body parses back as form data', async () => {
  const { body, contentType } = buildMultipart({ model: 'm1', language: 'en', empty: '' }, { name: 'a.wav', type: 'audio/wav', data: Buffer.from([1, 2, 3]) });
  const form = await new Request('http://x', { method: 'POST', body, headers: { 'Content-Type': contentType } }).formData();
  assert.strictEqual(form.get('model'), 'm1');
  assert.strictEqual(form.get('empty'), null);
  const file = form.get('file');
  assert.strictEqual(file.name, 'a.wav');
  assert.deepStrictEqual([...new Uint8Array(await file.arrayBuffer())], [1, 2, 3]);
});

test('SSE parser handles split chunks and CRLF', async () => {
  const out = [];
  for await (const e of parseSSE(streamFrom(['event: a\r\ndata: {"x"', ':1}\r\n\r\n: comment\n\ndata: line1\ndata: line2\n\n', 'data: [DONE]']))) out.push(e);
  assert.deepStrictEqual(out, [
    { event: 'a', data: '{"x":1}' },
    { event: 'message', data: 'line1\nline2' },
    { event: 'message', data: '[DONE]' }
  ]);
});

/* ---------------- providers against a local mock server ---------------- */

/* ---------------- AI services (fake fetch, real request shapes) ---------------- */

/** A fetch stand-in: routes(url, init) returns { status, body, sse } and every call is recorded. */
function fakeFetch(routes) {
  const calls = [];
  const fn = async (url, init = {}) => {
    const call = { url: String(url), init, headers: init.headers || {}, body: init.body };
    calls.push(call);
    const r = await routes(call.url, init, calls);
    if (r instanceof Error) throw r;
    const status = r.status || 200;
    if (r.sse) {
      return new Response(streamFrom(Array.isArray(r.sse) ? r.sse : [r.sse]), { status, headers: { 'Content-Type': 'text/event-stream' } });
    }
    return new Response(typeof r.body === 'string' ? r.body : JSON.stringify(r.body || {}), { status, headers: { 'Content-Type': 'application/json' } });
  };
  fn.calls = calls;
  return fn;
}
const oaiSSE = (...pieces) => pieces.map((p) => `data: ${JSON.stringify({ choices: [{ delta: { content: p } }] })}\n\n`).concat('data: [DONE]\n\n');
const gemSSE = (...pieces) => pieces.map((p) => `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: p }] } }] })}\n\n`);
const collect = async (gen) => { let s = ''; for await (const d of gen) s += d; return s; };
const json = (o) => JSON.parse(typeof o === 'string' ? o : Buffer.from(o).toString());

test('providers: request shapes for OpenAI, Groq, Claude and Gemini', async () => {
  const f = fakeFetch((url) => {
    if (url.includes('/messages')) {
      return { sse: ['event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Max "}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"3 retries."}}\n\n'] };
    }
    if (url.includes('chat/completions')) return { sse: oaiSSE('Hello', ' there') };
    if (url.includes('audio/transcriptions')) return { body: { text: 'what is the retry count' } };
    if (url.includes(':streamGenerateContent')) return { sse: gemSSE('Gem', 'ini') };
    if (url.includes(':generateContent')) return { body: { candidates: [{ content: { parts: [{ text: 'what is a pivot table' }] } }] } };
    return { status: 404, body: { error: { message: 'no route' } } };
  });
  const sys = [{ text: 'rules' }, { text: 'docs', cache: true }];
  const img = [{ mediaType: 'image/jpeg', data: 'QUJD' }];

  assert.strictEqual(await collect(providers.anthropicChat({ apiKey: 'sk-ant-1', model: 'claude-haiku-5-5', systemBlocks: sys, user: 'q', images: img, fetchImpl: f })), 'Max 3 retries.');
  let c = f.calls.at(-1);
  assert.strictEqual(c.url, 'https://api.anthropic.com/v1/messages');
  assert.strictEqual(c.headers['x-api-key'], 'sk-ant-1');
  let b = json(c.body);
  assert.deepStrictEqual(b.system[1].cache_control, { type: 'ephemeral' });
  assert.deepStrictEqual(b.messages[0].content[0], { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'QUJD' } });

  assert.strictEqual(await collect(providers.openaiChat({ baseUrl: 'https://api.groq.com/openai/v1', apiKey: 'gsk_1', model: 'llama-3.3-70b-versatile', system: 'rules', user: 'q', images: img, fetchImpl: f })), 'Hello there');
  c = f.calls.at(-1);
  assert.strictEqual(c.url, 'https://api.groq.com/openai/v1/chat/completions');
  assert.strictEqual(c.headers.Authorization, 'Bearer gsk_1');
  b = json(c.body);
  assert.deepStrictEqual(b.messages[1].content[1], { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,QUJD' } });
  assert(!('max_tokens' in b) && !('temperature' in b), 'no parameters that newer models reject');

  const wav = pcm16ToWav(new Int16Array(1600));
  assert.strictEqual(await providers.openaiTranscribe({ baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-1', model: 'gpt-4o-transcribe', language: 'en', prompt: 'Terms: IVR', wav, fetchImpl: f }), 'what is the retry count');
  c = f.calls.at(-1);
  const form = await new Request('http://x', { method: 'POST', body: c.body, headers: { 'Content-Type': c.headers['Content-Type'] } }).formData();
  assert.strictEqual(form.get('model'), 'gpt-4o-transcribe');
  assert.strictEqual(form.get('prompt'), 'Terms: IVR');
  assert.strictEqual(form.get('language'), 'en');
  assert.strictEqual((await form.get('file').arrayBuffer()).byteLength, wav.length);

  // Gemini: AI Studio sends the key in a header, Vertex express in the URL
  assert.strictEqual(await collect(providers.geminiChat({ endpoint: 'studio', apiKey: 'AIza1', model: 'gemini-2.5-flash', system: 'rules', user: 'q', images: img, fetchImpl: f })), 'Gemini');
  c = f.calls.at(-1);
  assert.strictEqual(c.url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse');
  assert.strictEqual(c.headers['x-goog-api-key'], 'AIza1');
  b = json(c.body);
  assert.strictEqual(b.systemInstruction.parts[0].text, 'rules');
  assert(b.contents[0].parts.some((p) => p.inlineData && p.inlineData.data === 'QUJD'), 'image sent inline');
  assert.strictEqual(b.generationConfig.thinkingConfig.thinkingBudget, 0, 'no slow thinking for live answers');

  await collect(providers.geminiChat({ endpoint: 'vertex', apiKey: 'AQ.key', model: 'gemini-2.5-flash', system: 'rules', user: 'q', fetchImpl: f }));
  assert.strictEqual(f.calls.at(-1).url, 'https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-2.5-flash:streamGenerateContent?alt=sse&key=AQ.key');

  assert.strictEqual(await providers.geminiTranscribe({ endpoint: 'studio', apiKey: 'AIza1', model: 'gemini-2.5-flash', wav, language: 'en', prompt: 'Terms: Power BI', fetchImpl: f }), 'what is a pivot table');
  b = json(f.calls.at(-1).body);
  assert.strictEqual(b.contents[0].parts[1].inlineData.mimeType, 'audio/wav');
  assert.match(b.contents[0].parts[0].text, /Power BI/);
});

test('providers: Gemini 3 thinks minimally, and a model that refuses the setting is asked again without it', async () => {
  let n = 0;
  const f = fakeFetch((url, init) => {
    const b = json(init.body);
    if (b.generationConfig.thinkingConfig && ++n === 1) return { status: 400, body: { error: { message: 'Thinking level is not supported for this model.' } } };
    return { sse: gemSSE('ok') };
  });
  assert.strictEqual(await collect(providers.geminiChat({ endpoint: 'studio', apiKey: 'AQ.1', model: 'gemini-3.5-flash', system: 's', user: 'q', fetchImpl: f })), 'ok');
  assert.deepStrictEqual(json(f.calls[0].body).generationConfig.thinkingConfig, { thinkingLevel: 'minimal' });
  assert.strictEqual(json(f.calls[1].body).generationConfig.thinkingConfig, undefined);
  await collect(providers.geminiChat({ endpoint: 'studio', apiKey: 'AQ.1', model: 'gemini-2.5-flash', system: 's', user: 'q', fetchImpl: f }));
  assert.deepStrictEqual(json(f.calls.at(-1).body).generationConfig.thinkingConfig, { thinkingBudget: 0 });
});

test('providers: errors are sorted so the right fallback happens', () => {
  const k = providers.classify;
  assert.strictEqual(k(401, 'Incorrect API key'), 'auth');
  assert.strictEqual(k(403, 'PERMISSION_DENIED'), 'auth');
  assert.strictEqual(k(400, 'API key not valid. Please pass a valid API key.'), 'auth');
  assert.strictEqual(k(404, 'model not found'), 'model');
  assert.strictEqual(k(400, 'The model `whisper-large-v3-turbo` does not support chat completions'), 'model');
  assert.strictEqual(k(400, 'The model `llama-3.1-70b` has been decommissioned'), 'model');
  assert.strictEqual(k(429, 'You exceeded your current quota, please check your plan and billing details'), 'quota');
  assert.strictEqual(k(429, 'Rate limit reached'), 'rate');
  assert.strictEqual(k(503, 'overloaded'), 'server');
  assert.strictEqual(k(400, 'image_url is only supported by certain models'), 'vision');
  assert.strictEqual(k(413, 'Request too large for model openai/gpt-oss-120b on tokens per minute (TPM): Limit 8000, Requested 21000'), 'too_large');
  assert.strictEqual(k(429, 'Request too large for model `openai/gpt-oss-120b` in organization on tokens per minute (TPM)'), 'too_large');
  assert.strictEqual(k(429, 'Rate limit reached for model `openai/gpt-oss-120b` on tokens per minute (TPM): Limit 8000, Used 6100, Requested 2500. Please try again in 4.2s.'), 'rate');
});

/* ---------------- engine selection and fallback ---------------- */

function memStore(keys, extra = {}) {
  let s = { keys, engines: { stt: 'auto', answers: 'auto' }, models: {}, resolved: {}, language: 'en', ...extra };
  return {
    getSettings: () => JSON.parse(JSON.stringify(s)),
    saveSettings: (p) => { s = { ...s, ...p, resolved: { ...s.resolved, ...(p.resolved || {}) } }; return s; },
    peek: () => s
  };
}
const ask = (ai, extra = {}) => ai.complete({ systemBlocks: [{ text: 'sys' }], user: 'What is a pivot table?', ...extra });

test('engines: keys are recognised by their prefix', () => {
  assert.strictEqual(detectEngine('sk-proj-abc'), 'openai');
  assert.strictEqual(detectEngine('sk-abc'), 'openai');
  assert.strictEqual(detectEngine('gsk_abc'), 'groq');
  assert.strictEqual(detectEngine('AQ.Ab8RNabc'), 'gemini');
  assert.strictEqual(detectEngine('AIzaSyabc'), 'gemini');
  assert.strictEqual(detectEngine('sk-ant-api03-abc'), 'anthropic');
  assert.strictEqual(detectEngine('  gsk_abc  '), 'groq');
  assert.strictEqual(detectEngine('hello'), null);
});

test('engines: automatic order and a chosen engine', () => {
  const all = { openai: 'sk-1', groq: 'gsk_1', gemini: 'AQ.1', anthropic: '' };
  const ai = new AI({ store: memStore(all), fetchImpl: fakeFetch(() => ({})) });
  assert.deepStrictEqual(ai.order('stt'), ['openai', 'groq', 'gemini']);
  assert.deepStrictEqual(ai.order('chat'), ['groq', 'openai', 'gemini'], 'fastest first for answers');
  assert.deepStrictEqual(ai.order('vision'), ['openai', 'groq', 'gemini']);
  const chosen = new AI({ store: memStore(all, { engines: { stt: 'groq', answers: 'gemini' } }), fetchImpl: fakeFetch(() => ({})) });
  assert.deepStrictEqual(chosen.order('stt'), ['groq', 'openai', 'gemini']);
  assert.deepStrictEqual(chosen.order('vision'), ['gemini', 'openai', 'groq']);
  const claudeOnly = new AI({ store: memStore({ anthropic: 'sk-ant-1' }), fetchImpl: fakeFetch(() => ({})) });
  assert.deepStrictEqual(claudeOnly.order('stt'), [], 'Claude cannot hear');
  assert.deepStrictEqual(ai.models('gemini', 'stt'), ENGINES.gemini.stt);
});

test('engines: the v1.0 bug (a speech model picked for answers) now recovers by itself', async () => {
  // Answers set to Groq with the Whisper model name, exactly what happened in v1.0.
  const f = fakeFetch((url, init) => {
    const body = json(init.body);
    if (body.model === 'whisper-large-v3-turbo') return { status: 400, body: { error: { message: 'The model `whisper-large-v3-turbo` does not support chat completions' } } };
    return { sse: oaiSSE('A pivot table ', 'summarises data.') };
  });
  const store = memStore({ groq: 'gsk_1' }, { engines: { stt: 'auto', answers: 'groq' }, models: { groq: 'whisper-large-v3-turbo' } });
  const ai = new AI({ store, fetchImpl: f });
  assert.strictEqual(await ask(ai), 'A pivot table summarises data.');
  assert.strictEqual(ai.last.chat.model, 'openai/gpt-oss-120b');
  assert.strictEqual(store.peek().resolved['groq:chat'], 'openai/gpt-oss-120b', 'working model remembered');
});

test('engines: missing model, bad key, no credit and outages all fall through to something that works', async () => {
  const f = fakeFetch((url, init) => {
    if (url.includes('api.openai.com')) {
      const m = json(init.body).model;
      if (m === 'gpt-4.1-mini') return { status: 404, body: { error: { message: 'The model gpt-4.1-mini does not exist' } } };
      return { status: 429, body: { error: { message: 'You exceeded your current quota, please check your plan and billing details' } } };
    }
    if (url.includes('generativelanguage.googleapis.com')) return { status: 400, body: [{ error: { message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT' } }] };
    if (url.includes('aiplatform.googleapis.com')) return { sse: gemSSE('From ', 'Gemini') };
    return { status: 500, body: {} };
  });
  const store = memStore({ openai: 'sk-1', gemini: 'AQ.1' });
  const ai = new AI({ store, fetchImpl: f });
  assert.strictEqual(await ask(ai), 'From Gemini');
  assert.deepStrictEqual(ai.last.chat, { engine: 'gemini', model: 'gemini-3.5-flash-lite', label: 'Google Gemini' });
  assert.strictEqual(store.peek().resolved['gemini:endpoint'], 'vertex', 'the Gemini endpoint that worked is remembered');
  const tried = f.calls.map((c) => c.url.split('/')[2]);
  assert.deepStrictEqual(tried, ['api.openai.com', 'api.openai.com', 'generativelanguage.googleapis.com', 'aiplatform.googleapis.com']);

  // next time it goes straight to the remembered endpoint
  f.calls.length = 0;
  await ask(new AI({ store: memStore({ gemini: 'AQ.1' }, { resolved: store.peek().resolved }), fetchImpl: f }));
  assert.strictEqual(f.calls.length, 1);
  assert.match(f.calls[0].url, /aiplatform/);
});

test('engines: a short rate limit is retried once on the same service', async () => {
  let n = 0;
  const f = fakeFetch(() => (++n === 1 ? { status: 429, body: { error: { message: 'Rate limit reached, try again in 1s' } } } : { sse: oaiSSE('ok') }));
  const ai = new AI({ store: memStore({ openai: 'sk-1' }), fetchImpl: f });
  assert.strictEqual(await ask(ai), 'ok');
  assert.strictEqual(f.calls.length, 2);
});

test('engines: when everything fails the message says why for each service', async () => {
  const f = fakeFetch((url) => (url.includes('groq') ? { status: 401, body: { error: { message: 'Invalid API Key' } } } : { status: 429, body: { error: { message: 'insufficient_quota' } } }));
  const ai = new AI({ store: memStore({ openai: 'sk-1', groq: 'gsk_1' }), fetchImpl: f });
  await assert.rejects(ask(ai), (e) => e.kind === 'all_failed' && /OpenAI/.test(e.message) && /Groq/.test(e.message) && /Invalid API Key/.test(e.message));
  await assert.rejects(ask(new AI({ store: memStore({}), fetchImpl: f })), /Add an AI key/);
  await assert.rejects(new AI({ store: memStore({ anthropic: 'sk-ant-1' }), fetchImpl: f }).transcribe(Buffer.alloc(10)), /needs an OpenAI, Groq or Gemini key/);
});

test('engines: screenshots go to a model that can see, hearing falls back across services', async () => {
  const f = fakeFetch((url, init) => {
    if (url.includes('audio/transcriptions')) {
      return url.includes('openai.com') ? { status: 401, body: { error: { message: 'Incorrect API key provided' } } } : { body: { text: 'what is a pivot table' } };
    }
    return { sse: oaiSSE('It shows a GROUP BY query.') };
  });
  const ai = new AI({ store: memStore({ openai: 'sk-bad', groq: 'gsk_1' }), fetchImpl: f });
  assert.strictEqual(await ai.transcribe(Buffer.alloc(44)), 'what is a pivot table');
  assert.deepStrictEqual(ai.last.stt, { engine: 'groq', model: 'whisper-large-v3', label: 'Groq' });

  const groqOnly = new AI({ store: memStore({ groq: 'gsk_1' }), fetchImpl: f });
  await groqOnly.complete({ systemBlocks: [{ text: 's' }], user: 'what is on screen', images: [{ mediaType: 'image/jpeg', data: 'QUJD' }] });
  assert.strictEqual(json(f.calls.at(-1).init.body).model, 'qwen/qwen3.8-27b');
});

test('engines: Test all engines reports each service on its own', async () => {
  const f = fakeFetch((url) => {
    if (url.includes('groq')) return { status: 401, body: { error: { message: 'Invalid API Key' } } };
    if (url.includes('audio/transcriptions')) return { body: { text: '' } };
    return { sse: oaiSSE('OK') };
  });
  const rows = await new AI({ store: memStore({ openai: 'sk-1', groq: 'gsk_bad' }), fetchImpl: f }).testEngines({ wav: Buffer.alloc(44) });
  const by = Object.fromEntries(rows.map((r) => [r.engine, r]));
  assert.strictEqual(by.openai.answers.ok, true);
  assert.strictEqual(by.openai.answers.model, 'gpt-4.1-mini');
  assert.strictEqual(by.openai.stt.ok, true);
  assert.strictEqual(by.groq.answers.ok, false);
  assert.match(by.groq.answers.error, /Invalid API Key/);
  assert.strictEqual(by.gemini.hasKey, false);
  assert(!by.anthropic.stt, 'Claude has no hearing test');
});


test('engines: a service with no credit is set aside, so the next questions go straight to one that works', async () => {
  const f = fakeFetch((url) => (url.includes('openai.com')
    ? { status: 429, body: { error: { message: 'You have no credits remaining. Add credits to continue using the API' } } }
    : { sse: oaiSSE('From Groq') }));
  const store = memStore({ openai: 'sk-1', groq: 'gsk_1' }, { engines: { stt: 'auto', answers: 'openai' } });
  const ai = new AI({ store, fetchImpl: f });
  assert.strictEqual(await ask(ai), 'From Groq');
  const first = f.calls.filter((c) => c.url.includes('openai.com')).length;
  assert.strictEqual(first, 1, 'no credit is not retried on other OpenAI models');
  f.calls.length = 0;
  assert.strictEqual(await ask(ai), 'From Groq');
  assert(f.calls.every((c) => c.url.includes('groq.com')), 'OpenAI waits at the back of the line');
  assert.deepStrictEqual(ai.order('chat'), ['groq', 'openai']);
  // a new OpenAI key is tried first again at once
  const s2 = memStore({ openai: 'sk-new', groq: 'gsk_1' }, { engines: { stt: 'auto', answers: 'openai' } });
  ai.store = s2;
  assert.deepStrictEqual(ai.order('chat'), ['openai', 'groq']);
});

test('engines: when every listed model has been retired, the service is asked which models it has', async () => {
  const f = fakeFetch((url, init) => {
    if (url.endsWith('/models')) return { body: { data: [{ id: 'whisper-large-v3' }, { id: 'meta-llama/llama-prompt-guard-2-22m' }, { id: 'openai/gpt-oss-20b' }, { id: 'openai/gpt-oss-120b' }] } };
    const m = json(init.body).model;
    if (!/gpt-oss/.test(m)) return { status: 404, body: { error: { message: `The model \`${m}\` does not exist or you do not have access to it.` } } };
    return { sse: oaiSSE(`answer from ${m}`) };
  });
  const store = memStore({ groq: 'gsk_1' });
  const ai = new AI({ store, fetchImpl: f });
  // pretend the defaults are all gone
  const saved = ENGINES.groq.chat;
  ENGINES.groq.chat = ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant'];
  try {
    assert.strictEqual(await ask(ai), 'answer from openai/gpt-oss-120b');
    assert.strictEqual(store.peek().resolved['groq:chat'], 'openai/gpt-oss-120b', 'the found model is remembered');
    assert.strictEqual(json(f.calls.at(-1).init.body).reasoning_effort, 'low', 'gpt-oss thinks briefly');
  } finally {
    ENGINES.groq.chat = saved;
  }
});

test('engines: a service that does not start answering in time is skipped, and the slow one goes last', async () => {
  const f = fakeFetch((url, init) => (url.includes('generativelanguage')
    ? new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))))
    : { sse: oaiSSE('From Groq') }));
  const saved = FIRST_WORDS_MS.vision;
  FIRST_WORDS_MS.vision = 150;
  try {
    const ai = new AI({ store: memStore({ gemini: 'AQ.1', groq: 'gsk_1' }, { engines: { stt: 'auto', answers: 'gemini' } }), fetchImpl: f });
    const t0 = Date.now();
    const text = await ai.complete({ systemBlocks: [{ text: 's' }], user: 'what is on screen', images: [{ mediaType: 'image/jpeg', data: 'QUJD' }] });
    assert.strictEqual(text, 'From Groq');
    assert(Date.now() - t0 < 1500, 'did not wait long');
    assert.deepStrictEqual(ai.order('vision'), ['groq', 'gemini'], 'the slow service goes last');
    assert.deepStrictEqual(ai.order('chat'), ['gemini', 'groq'], 'only for the job where it was slow');
  } finally {
    FIRST_WORDS_MS.vision = saved;
  }
});

test('engines: when the first service is slow to start, the next is asked too and the faster one answers', async () => {
  let geminiAborted = false;
  const f = fakeFetch((url, init) => {
    if (url.includes('generativelanguage')) {
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => resolve({ sse: gemSSE('From Gemini') }), 600);
        init.signal.addEventListener('abort', () => { clearTimeout(t); geminiAborted = true; reject(new Error('aborted')); });
      });
    }
    return { sse: oaiSSE('From ', 'Groq') };
  });
  const saved = HEDGE_MS.chat;
  HEDGE_MS.chat = 60;
  try {
    const geminiFirst = { engines: { stt: 'auto', answers: 'gemini' } };
    const ai = new AI({ store: memStore({ gemini: 'AQ.1', groq: 'gsk_1' }, geminiFirst), fetchImpl: f });
    const t0 = Date.now();
    assert.strictEqual(await ask(ai), 'From Groq');
    assert(Date.now() - t0 < 500, 'did not wait for the slow one');
    assert(geminiAborted, 'the slower request was cancelled');
    assert.strictEqual(ai.last.chat.engine, 'groq');
    assert.deepStrictEqual(ai.order('chat'), ['gemini', 'groq'], 'being beaten in a race is not a failure');

    // a fast first service never brings in the second
    HEDGE_MS.chat = 2000;
    const g = fakeFetch((url) => (url.includes('generativelanguage') ? { sse: gemSSE('Quick Gemini') } : { sse: oaiSSE('Groq') }));
    assert.strictEqual(await ask(new AI({ store: memStore({ gemini: 'AQ.1', groq: 'gsk_1' }, geminiFirst), fetchImpl: g })), 'Quick Gemini');
    assert(g.calls.every((c) => c.url.includes('generativelanguage')));
  } finally {
    HEDGE_MS.chat = saved;
  }
});

test('engines: stopping early (the app does this for small talk) closes the connection', async () => {
  let aborted = false;
  const f = fakeFetch((url, init) => {
    init.signal.addEventListener('abort', () => { aborted = true; });
    return { sse: oaiSSE('NO_', 'ANSWER', ' more text') };
  });
  const ai = new AI({ store: memStore({ groq: 'gsk_1' }), fetchImpl: f });
  const ctrl = new AbortController();
  for await (const piece of ai.chat({ systemBlocks: [{ text: 's' }], user: 'q', signal: ctrl.signal })) {
    if (piece) { ctrl.abort(); break; }
  }
  await new Promise((r) => setTimeout(r, 20));
  assert(aborted, 'request cancelled');
});

/* ---------------- store ---------------- */

test('store: keys are sorted by service, encrypted at rest and never sent to the windows', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcopilot-'));
  const store = new Store(dir, { safeStorage: fakeSafe });
  assert.strictEqual(store.setKey('gsk_secret1'), 'groq');
  assert.strictEqual(store.setKey(' AQ.secret2 '), 'gemini');
  assert.throws(() => store.setKey('hello'), /does not look like/);
  const raw = fs.readFileSync(path.join(dir, 'settings.json'), 'utf8');
  assert(!raw.includes('secret1') && !raw.includes('secret2'), 'keys encrypted');
  const s = store.getSettings();
  assert.deepStrictEqual(s.keyStatus, { openai: false, groq: true, gemini: true, anthropic: false });
  assert.strictEqual(s.keys.groq, '', 'windows never see keys');
  assert.strictEqual(new Store(dir, { safeStorage: fakeSafe }).getSettings({ withKeys: true }).keys.gemini, 'AQ.secret2');
  store.saveSettings({ keys: { groq: 'evil' }, engines: { answers: 'gemini' } });
  assert.strictEqual(store.getSettings({ withKeys: true }).keys.groq, 'gsk_secret1', 'saveSettings cannot overwrite keys');
  assert.strictEqual(store.getSettings().engines.answers, 'gemini');
  store.removeKey('groq');
  assert.strictEqual(store.getSettings().keyStatus.groq, false);
});

test('store: keys saved by version 1.0 move to the right service automatically', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcopilot-'));
  const enc = (k) => 'enc:' + fakeSafe.encryptString(k).toString('base64');
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({
    userName: 'Tanmay',
    stt: { provider: 'groq', apiKey: enc('gsk_old'), model: 'whisper-large-v3-turbo', language: 'en', baseUrl: 'https://api.groq.com/openai/v1' },
    llm: { provider: 'groq', apiKey: enc('gsk_old'), model: 'whisper-large-v3-turbo', baseUrl: 'https://api.groq.com/openai/v1' }
  }));
  const store = new Store(dir, { safeStorage: fakeSafe });
  const s = store.getSettings({ withKeys: true });
  assert.strictEqual(s.keys.groq, 'gsk_old');
  assert.strictEqual(s.userName, 'Tanmay');
  assert.strictEqual(s.stt, undefined);
  assert.strictEqual(s.llm, undefined);
  assert.deepStrictEqual(s.engines, { stt: 'auto', answers: 'auto' }, 'the broken manual model choice is gone');
});

test('store: same file name replaces the older version', async () => {
  const { store } = await makeStoreWithDocs();
  const parsed = await ingestFile(path.join(FIX, 'Template_Notes.md'), { docId: 'v2' });
  store.addDoc({ id: 'v2', name: 'template_notes.md', ext: '.md', size: 1, chars: 1, chunks: parsed.chunks });
  const docs = store.getWorkspace().docs;
  assert.strictEqual(docs.length, 2);
  assert.strictEqual(docs.find((d) => d.id === 'v2').replaced, true);
  // one resume at a time
  store.setResume({ id: 'cv2', name: 'New.pdf', ext: '.pdf', size: 1, chars: 5, chunks: [{ id: 'cv2:0', heading: 'Summary', text: 'hello', order: 0 }] });
  assert.strictEqual(store.getWorkspace().resume.name, 'New.pdf');
  assert(!fs.existsSync(path.join(store.docsDir, 'cv.json')), 'old resume file deleted');
  assert.strictEqual(store.loadResume()[0].docName, 'New.pdf');
  store.removeResume();
  assert.strictEqual(store.getWorkspace().resume, null);
});

/* ---------------- copilot end to end with fake providers ---------------- */

function fakeAI(replies) {
  const calls = [];
  const sttCalls = [];
  return {
    calls,
    sttCalls,
    last: { chat: { engine: 'openai', model: 'gpt-4.1-mini', label: 'OpenAI' } },
    async transcribe(wav, opts) { sttCalls.push(opts); return replies.stt.shift(); },
    async *chat(opts) {
      calls.push(opts);
      const r = replies.llm.shift();
      for (const piece of r.match(/.{1,4}/gs)) yield piece;
    },
    async complete(opts) { let t = ''; for await (const p of this.chat(opts)) t += p; return t.trim(); }
  };
}

test('copilot: auto answers questions, stays silent on NO_ANSWER and small talk, writes notes', async () => {
  const { store } = await makeStoreWithDocs();
  store.saveSettings({ answerMode: 'auto', userName: 'Tanmay', level: 'senior' });
  const fake = fakeAI({
    stt: ['Okay let us start.', 'Tell me about a project where you owned the requirements.', 'Is lunch at one?', 'Thank you.', 'And what is the max retry count for callbacks?'],
    llm: [
      'At Example Tech I wrote the specs for IVR and scheduled callbacks end to end.\n• Added acceptance criteria to every story\nSource: Resume',
      'NO_ANSWER',
      'Three retry attempts, ten minutes apart.\nSource: Sample_Spec.docx > 4 Callback Retry Rules'
    ]
  });
  const copilot = new Copilot({ store, retrieval: new Retrieval(store), ai: fake });
  const events = [];
  copilot.on('event', (e) => events.push(e));
  copilot.startSession();
  const pcm = new Int16Array(16000);
  for (let i = 0; i < 5; i++) await copilot.handleUtterance({ source: 'meeting', pcm, startedAt: Date.now() + i });
  await new Promise((r) => setTimeout(r, 30));

  const transcripts = events.filter((e) => e.type === 'transcript').map((e) => e.entry.text);
  assert.strictEqual(transcripts.length, 4, 'noise line dropped');
  assert.strictEqual(fake.calls.length, 3, 'small talk statement never sent to the model');
  const starts = events.filter((e) => e.type === 'answer-start');
  assert.strictEqual(starts.length, 2, 'NO_ANSWER produced no answer');
  const ends = events.filter((e) => e.type === 'answer-end');
  assert.match(ends[0].text, /^At Example Tech/);
  const streamed = events.filter((e) => e.type === 'answer-delta' && e.id === ends[0].id).map((e) => e.delta).join('');
  assert.strictEqual(streamed.trim(), ends[0].text);

  const sys = fake.calls[0].systemBlocks.map((b) => b.text).join('\n');
  assert.match(sys, /RESUME OF TANMAY/);
  assert.match(sys, /Senior \(6 to 10 years\)/);
  assert.match(sys, /Never invent employers/);
  assert.match(sys, /UPLOADED DOCUMENTS/);
  assert.strictEqual(fake.calls[0].systemBlocks.at(-1).cache, true);
  assert.match(fake.calls[0].user, /MEETING TRANSCRIPT/);

  const notes = fs.readFileSync(copilot.endSession(), 'utf8');
  assert.match(notes, /^# Meeting notes/);
  assert.match(notes, /### \[\d\d:\d\d:\d\d\] Tell me about a project/);
  assert.match(notes, /Meeting: Is lunch at one\?/);
  assert(!/FS/.test(notes.split('## Transcript')[0].replace(/Sample_Spec/g, '')), 'no FS wording in notes headings');
});

test('copilot: questions asked while answers are still being written are all answered, in order', async () => {
  const { store } = await makeStoreWithDocs();
  store.saveSettings({ answerMode: 'auto' });
  const stt = ['What is a pivot table?', 'Tell me about a project you led.', 'What is the maximum number of retry attempts?'];
  const ai = {
    last: {},
    async transcribe() { return stt.shift(); },
    async *chat(opts) {
      await new Promise((r) => setTimeout(r, 60)); // a slow service
      const q = opts.user.trim().split('\n').filter((l) => /\] Meeting: /.test(l)).pop();
      yield 'Answer to ' + q.split('Meeting: ')[1];
    },
    async complete() { return ''; }
  };
  const copilot = new Copilot({ store, retrieval: new Retrieval(store), ai });
  const starts = [];
  const ends = [];
  copilot.on('event', (e) => { if (e.type === 'answer-start') starts.push(e.question); if (e.type === 'answer-end') ends.push(e.text); });
  copilot.startSession();
  for (let i = 0; i < 3; i++) await copilot.handleUtterance({ pcm: new Int16Array(10), startedAt: Date.now() + i });
  await new Promise((r) => setTimeout(r, 400));
  assert.strictEqual(ends.length, 3, 'no question lost');
  assert.deepStrictEqual(ends.slice().sort(), stt.length ? [] : [
    'Answer to Tell me about a project you led.', 'Answer to What is a pivot table?', 'Answer to What is the maximum number of retry attempts?']);
  assert.strictEqual(ends[2], 'Answer to What is the maximum number of retry attempts?', 'the waiting question is answered about itself, last');
});

test('copilot: live bar collects what was heard, send answers it, clear empties it', async () => {
  const { store } = await makeStoreWithDocs();
  store.saveSettings({ answerMode: 'manual' });
  const fake = fakeAI({ stt: ['so about the supervisor console', 'can they reassign callbacks', 'next topic is reports'], llm: ['Yes, supervisors can reassign any callback.'] });
  const copilot = new Copilot({ store, retrieval: new Retrieval(store), ai: fake });
  const buffers = [];
  copilot.on('event', (e) => { if (e.type === 'buffer') buffers.push(e.text); });
  copilot.startSession();
  await copilot.handleUtterance({ pcm: new Int16Array(10), startedAt: 1 });
  await copilot.handleUtterance({ pcm: new Int16Array(10), startedAt: 2 });
  assert.strictEqual(buffers.at(-1), 'so about the supervisor console can they reassign callbacks');
  assert.strictEqual(fake.calls.length, 0, 'manual mode does not auto answer');
  await copilot.answer({ kind: 'forced' });
  assert.match(fake.calls[0].user, /asked for help right now/);
  assert.strictEqual(buffers.at(-1), '', 'buffer resets once an answer starts');
  await copilot.handleUtterance({ pcm: new Int16Array(10), startedAt: 3 });
  assert.strictEqual(buffers.at(-1), 'next topic is reports');
  copilot.clearBuffer();
  assert.strictEqual(buffers.at(-1), '');
});

test('copilot: screenshot sends the image, typed questions work without a meeting', async () => {
  const { store } = await makeStoreWithDocs({ resume: false });
  const fake = fakeAI({ stt: [], llm: ['The diagram shows the callback retry flow.\nSource: Screenshot', 'Templates: up to 250 per WABA account.'] });
  const copilot = new Copilot({ store, retrieval: new Retrieval(store), ai: fake });
  const events = [];
  copilot.on('event', (e) => events.push(e));
  copilot.startSession();
  await copilot.answer({ kind: 'screenshot', typedQuestion: 'explain this diagram', image: 'QUJD', thumb: 'data:image/jpeg;base64,QUJD' });
  assert.deepStrictEqual(fake.calls[0].images, [{ mediaType: 'image/jpeg', data: 'QUJD' }]);
  assert.match(fake.calls[0].user, /attached a screenshot/);
  assert.match(fake.calls[0].user, /WHAT TO FOCUS ON: explain this diagram/);
  const start = events.find((e) => e.type === 'answer-start');
  assert.strictEqual(start.kind, 'screenshot');
  assert.strictEqual(start.thumb, 'data:image/jpeg;base64,QUJD');
  assert.match(fake.calls[0].systemBlocks.map((b) => b.text).join('\n'), /No resume was uploaded/);

  await copilot.answer({ kind: 'typed', typedQuestion: 'template limit?', origin: 'setup' });
  assert.match(fake.calls[1].user, /TYPED QUESTION: template limit\?/);
  assert(!/MEETING TRANSCRIPT/.test(fake.calls[1].user), 'setup test questions do not include the meeting transcript');
  assert.strictEqual(fake.calls[1].images.length, 0);
});

test('keep only the question: drops the discussion before it', () => {
  const cases = [
    ['have you worked on table or power BI oky then what is pivot table', 'What is pivot table?'],
    ['Have you worked on Tableau or Power BI? Okay. Then what is a pivot table?', 'What is a pivot table?'],
    ['so we discussed the dashboard yesterday right so can you explain how you gathered requirements', 'Can you explain how you gathered requirements?'],
    ['Nice. Achha, tell me about a time you handled a difficult stakeholder', 'Tell me about a time you handled a difficult stakeholder.'],
    ['Can you tell me what a pivot table is', 'Can you tell me what a pivot table is?'],
    ['okay fine and what is the difference between inner join and left join', 'What is the difference between inner join and left join?'],
    ['Thanks for joining. Let us start.', 'Let us start.']
  ];
  for (const [heard, want] of cases) assert.strictEqual(extractQuestion(heard), want, heard);
  assert.strictEqual(extractQuestion(''), '');
});

test('copilot: backspace gives the quick result at once and the AI clean up after', async () => {
  const { store } = await makeStoreWithDocs();
  store.saveSettings({ answerMode: 'manual' });
  const fake = fakeAI({ stt: ['have you worked on table or power BI', 'oky then what is pivot table'], llm: ['"What is a pivot table?"', 'A pivot table summarises rows into groups.'] });
  const copilot = new Copilot({ store, retrieval: new Retrieval(store), ai: fake });
  const events = [];
  copilot.on('event', (e) => events.push(e));
  copilot.startSession();
  await copilot.handleUtterance({ pcm: new Int16Array(10), startedAt: 1 });
  await copilot.handleUtterance({ pcm: new Int16Array(10), startedAt: 2 });
  // the second piece of speech is heard with the first one as context
  assert.match(fake.sttCalls[1].prompt, /have you worked on table or power BI/);
  const r = copilot.trimQuestion();
  assert.strictEqual(r.quick, 'What is pivot table?');
  await new Promise((res) => setTimeout(res, 20));
  assert.match(fake.calls[0].user, /^Transcript:\nhave you worked on table or power BI oky then what is pivot table\n/);
  const trimmed = events.find((e) => e.type === 'trimmed');
  assert.deepStrictEqual({ id: trimmed.id, text: trimmed.text }, { id: r.id, text: 'What is a pivot table?' });

  copilot.ask(trimmed.text, { origin: 'overlay', tag: 'Heard' });
  await new Promise((res) => setTimeout(res, 20));
  const start = events.find((e) => e.type === 'answer-start');
  assert.strictEqual(start.tag, 'Heard');
  assert.strictEqual(events.find((e) => e.type === 'answer-end').engine, 'OpenAI gpt-4.1-mini');
});

test('prompt keeps the system part stable across question types (for prompt caching)', () => {
  const ctx = { mode: 'retrieval', staticText: 'OUTLINE', dynamicText: 'EXCERPTS', resumeText: 'CV' };
  const a = buildPrompt({ ctx, kind: 'auto', userName: 'Tanmay', level: 'junior' });
  const b = buildPrompt({ ctx, kind: 'forced', userName: 'Tanmay', level: 'junior' });
  const c = buildPrompt({ ctx, kind: 'screenshot', userName: 'Tanmay', level: 'junior' });
  assert.deepStrictEqual(a.systemBlocks, b.systemBlocks);
  assert.deepStrictEqual(a.systemBlocks, c.systemBlocks);
  assert.match(a.systemBlocks[0].text, /Junior \(0 to 2 years\)/);
  assert.match(a.user, /NO_ANSWER/);
  const detailed = buildPrompt({ ctx, kind: 'auto', answerLength: 'detailed' });
  assert.match(detailed.systemBlocks[0].text, /under 180 words/);
  assert(!/[\u2014\u2013]/.test(a.systemBlocks[0].text + a.user + b.user + c.user), 'no em or en dashes in prompts');
  assert(!/\bFS\b/.test(a.systemBlocks[0].text + a.user), 'no FS wording in prompts');
});

(async () => {
  let failed = 0;
  for (const t of tests) {
    try { await t.fn(); console.log('  ok   ' + t.name); } catch (e) { failed++; console.log('  FAIL ' + t.name + '\n       ' + (e.stack || e).toString().split('\n').slice(0, 4).join('\n       ')); }
  }
  console.log(`\n${tests.length - failed}/${tests.length} passed`);
  process.exit(failed ? 1 : 0);
})();
