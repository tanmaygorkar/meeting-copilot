'use strict';
/* Plain Node tests for everything that does not need a screen or microphone. Run: npm test */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const { ingestFile, sectionsFromHtml, sectionsFromPlain } = require('../src/main/ingest');
const { Retrieval, normalizeQuery } = require('../src/main/retrieval');
const { isLikelyQuestion, isNoise } = require('../src/main/questions');
const { pcm16ToWav, buildMultipart } = require('../src/main/audio-utils');
const { parseSSE } = require('../src/main/sse');
const providers = require('../src/main/providers');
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

function mockServer(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler);
    srv.listen(0, '127.0.0.1', () => resolve({ srv, url: `http://127.0.0.1:${srv.address().port}` }));
  });
}

function readBody(req) {
  return new Promise((r) => { const parts = []; req.on('data', (d) => parts.push(d)); req.on('end', () => r(Buffer.concat(parts))); });
}

test('providers: anthropic streaming, openai streaming, azure + whisper + deepgram requests', async () => {
  const seen = [];
  const { srv, url } = await mockServer(async (req, res) => {
    const body = await readBody(req);
    seen.push({ url: req.url, headers: req.headers, body });
    if (req.url === '/bad/chat/completions') {
      res.writeHead(401); res.end('{"error":{"message":"bad key"}}');
    } else if (req.url === '/v1/messages') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('event: message_start\ndata: {"type":"message_start"}\n\n');
      res.write('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Max "}}\n\n');
      res.end('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"3 retries."}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n');
    } else if (req.url.includes('chat/completions')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end('data: {"choices":[{"delta":{"content":"Hello"}}]}\n\ndata: {"choices":[{"delta":{"content":" there"}}]}\n\ndata: [DONE]\n\n');
    } else if (req.url.includes('audio/transcriptions')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"text":"what is the retry count"}');
    } else if (req.url.startsWith('/v1/listen')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"results":{"channels":[{"alternatives":[{"transcript":"deepgram text"}]}]}}');
    } else { res.writeHead(404); res.end(); }
  });
  try {
    const collect = async (gen) => { let s = ''; for await (const d of gen) s += d; return s; };
    const sys = [{ text: 'rules' }, { text: 'fs', cache: true }, { text: '' }];

    assert.strictEqual(await collect(providers.streamChat({ provider: 'anthropic', baseUrl: url + '/v1', model: 'claude-x', apiKey: 'k1' }, { systemBlocks: sys, user: 'q' })), 'Max 3 retries.');
    const a = JSON.parse(seen.at(-1).body);
    assert.strictEqual(seen.at(-1).headers['x-api-key'], 'k1');
    assert.strictEqual(a.system.length, 2);
    assert.deepStrictEqual(a.system[1].cache_control, { type: 'ephemeral' });

    assert.strictEqual(await collect(providers.streamChat({ provider: 'groq', baseUrl: url + '/openai/v1', model: 'llama', apiKey: 'k2' }, { systemBlocks: sys, user: 'q' })), 'Hello there');
    assert.strictEqual(seen.at(-1).headers.authorization, 'Bearer k2');

    // screenshots: image blocks in both API styles
    const img = [{ mediaType: 'image/jpeg', data: 'QUJD' }];
    await collect(providers.streamChat({ provider: 'anthropic', baseUrl: url + '/v1', model: 'c', apiKey: 'k' }, { systemBlocks: sys, user: 'what is this', images: img }));
    const ac = JSON.parse(seen.at(-1).body).messages[0].content;
    assert.deepStrictEqual(ac[0], { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'QUJD' } });
    assert.deepStrictEqual(ac[1], { type: 'text', text: 'what is this' });
    await collect(providers.streamChat({ provider: 'openai', baseUrl: url + '/openai/v1', model: 'g', apiKey: 'k' }, { systemBlocks: sys, user: 'what is this', images: img }));
    const oc = JSON.parse(seen.at(-1).body).messages[1].content;
    assert.deepStrictEqual(oc[1], { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,QUJD' } });

    await collect(providers.streamChat({ provider: 'azure', baseUrl: url, model: 'gpt-dep', apiKey: 'k3' }, { systemBlocks: sys, user: 'q' }));
    assert.strictEqual(seen.at(-1).url, '/openai/deployments/gpt-dep/chat/completions?api-version=2024-10-21');
    assert.strictEqual(seen.at(-1).headers['api-key'], 'k3');

    await assert.rejects(collect(providers.streamChat({ provider: 'custom', baseUrl: url + '/bad', model: 'm', apiKey: 'x' }, { systemBlocks: sys, user: 'q' })), /401 \(check the API key\): bad key/);
    await assert.rejects(collect(providers.streamChat({ provider: 'openai', model: 'm' }, { systemBlocks: sys, user: 'q' })), /add an API key/);

    const wav = pcm16ToWav(new Int16Array(1600));
    assert.strictEqual(await providers.transcribe({ provider: 'groq', baseUrl: url + '/openai/v1', apiKey: 'g', language: 'en' }, wav, { prompt: 'Terms: IVR' }), 'what is the retry count');
    const form = await new Request('http://x', { method: 'POST', body: seen.at(-1).body, headers: { 'Content-Type': seen.at(-1).headers['content-type'] } }).formData();
    assert.strictEqual(form.get('model'), 'whisper-large-v3-turbo');
    assert.strictEqual(form.get('prompt'), 'Terms: IVR');
    assert.strictEqual((await form.get('file').arrayBuffer()).byteLength, wav.length);

    assert.strictEqual(await providers.transcribe({ provider: 'deepgram', baseUrl: url + '/v1', apiKey: 'd' }, wav, { keyterms: ['IVR', 'AcmeConnect'] }), 'deepgram text');
    assert.match(seen.at(-1).url, /model=nova-3.*keyterm=IVR&keyterm=AcmeConnect/);
    assert.strictEqual(seen.at(-1).headers.authorization, 'Token d');
  } finally {
    srv.close();
  }
});

/* ---------------- store ---------------- */

test('store: keys are encrypted at rest and never returned unless asked', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcopilot-'));
  const store = new Store(dir, { safeStorage: fakeSafe });
  store.saveSettings({ llm: { provider: 'anthropic', apiKey: 'sk-secret' }, userName: 'Tanmay' });
  assert(!fs.readFileSync(path.join(dir, 'settings.json'), 'utf8').includes('sk-secret'));
  assert.strictEqual(store.getSettings().llm.apiKey, '');
  assert.strictEqual(store.getSettings().llm.hasKey, true);
  store.saveSettings({ llm: { model: 'm2', apiKey: '' } }); // blank keeps the key
  assert.strictEqual(new Store(dir, { safeStorage: fakeSafe }).getSettings({ withKeys: true }).llm.apiKey, 'sk-secret');
  store.saveSettings({ llm: { clearKey: true } });
  assert.strictEqual(store.getSettings().llm.hasKey, false);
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

function fakeProviders(replies) {
  const calls = [];
  return {
    calls,
    async transcribe() { return replies.stt.shift(); },
    async *streamChat(cfg, opts) {
      calls.push(opts);
      const r = replies.llm.shift();
      for (const piece of r.match(/.{1,4}/gs)) yield piece;
    }
  };
}

test('copilot: auto answers questions, stays silent on NO_ANSWER and small talk, writes notes', async () => {
  const { store } = await makeStoreWithDocs();
  store.saveSettings({ answerMode: 'auto', userName: 'Tanmay', level: 'senior' });
  const fake = fakeProviders({
    stt: ['Okay let us start.', 'Tell me about a project where you owned the requirements.', 'Is lunch at one?', 'Thank you.', 'And what is the max retry count for callbacks?'],
    llm: [
      'At Example Tech I wrote the specs for IVR and scheduled callbacks end to end.\n• Added acceptance criteria to every story\nSource: Resume',
      'NO_ANSWER',
      'Three retry attempts, ten minutes apart.\nSource: Sample_Spec.docx > 4 Callback Retry Rules'
    ]
  });
  const copilot = new Copilot({ store, retrieval: new Retrieval(store), providerImpl: fake });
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

test('copilot: live bar collects what was heard, send answers it, clear empties it', async () => {
  const { store } = await makeStoreWithDocs();
  store.saveSettings({ answerMode: 'manual' });
  const fake = fakeProviders({ stt: ['so about the supervisor console', 'can they reassign callbacks', 'next topic is reports'], llm: ['Yes, supervisors can reassign any callback.'] });
  const copilot = new Copilot({ store, retrieval: new Retrieval(store), providerImpl: fake });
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
  const fake = fakeProviders({ stt: [], llm: ['The diagram shows the callback retry flow.\nSource: Screenshot', 'Templates: up to 250 per WABA account.'] });
  const copilot = new Copilot({ store, retrieval: new Retrieval(store), providerImpl: fake });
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
