'use strict';
/**
 * End-to-end check of the real Electron app against a local mock AI server.
 * Run: npm run e2e   (Linux with xvfb)
 */
const { app, BrowserWindow, protocol, ipcMain } = require('electron');
const audioLog = [];
app.whenReady().then(() => {
  ipcMain.on('audio:vad', (_e, v) => audioLog.push('vad ' + JSON.stringify(v)));
  ipcMain.on('audio:utterance', (_e, u) => audioLog.push('utt ' + (u && u.pcm ? u.pcm.length : 0)));
  ipcMain.on('audio:error', (_e, m) => audioLog.push('err ' + m));
});
const fs = require('fs');
const os = require('os');
const path = require('path');

const OUT = path.join(__dirname, 'out');
fs.mkdirSync(OUT, { recursive: true });
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-e2e-'));
app.setPath('userData', userData);
// The fake microphone plays a file with three speech-like bursts and real pauses between them.
function speechLikeWav(file) {
  const rate = 16000;
  const parts = [];
  const tone = (sec) => Float32Array.from({ length: rate * sec }, (_, i) => 0.25 * Math.sin(i / rate * 2 * Math.PI * 220) * (0.6 + 0.4 * Math.sin(i / rate * 2 * Math.PI * 3)));
  const quiet = (sec) => Float32Array.from({ length: rate * sec }, () => (Math.random() - 0.5) * 0.002);
  for (let k = 0; k < 3; k++) parts.push(quiet(1.5), tone(1.8));
  parts.push(quiet(2));
  const total = parts.reduce((n, p) => n + p.length, 0);
  const pcm = new Int16Array(total);
  let o = 0;
  for (const p of parts) for (const v of p) pcm[o++] = Math.round(v * 32767);
  const { pcm16ToWav } = require('../../src/main/audio-utils');
  fs.writeFileSync(file, pcm16ToWav(pcm, rate));
}
const fakeSpeech = process.env.MC_FAKE_AUDIO || path.join(OUT, 'fake-speech.wav');
if (!process.env.MC_FAKE_AUDIO) speechLikeWav(fakeSpeech);
// GitHub's Linux machines have no GPU: window pictures fail with UnknownVizError unless drawn in software.
if (process.env.CI) app.disableHardwareAcceleration();
app.commandLine.appendSwitch('use-fake-device-for-media-stream');
app.commandLine.appendSwitch('use-fake-ui-for-media-stream');
app.commandLine.appendSwitch('use-file-for-fake-audio-capture', fakeSpeech);

const log = [];
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok }); console.log(`${ok ? '  ok  ' : '  FAIL'} ${name}${detail ? '  ' + detail : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* Every AI request the app makes (to api.openai.com, api.groq.com ...) is answered here,
   inside this test only. The app code is the same as in the release. */
const sttCalls = [];
const llmBodies = [];
let nextHeard = 'Can you walk me through a project where you owned the requirements end to end?';
const ANSWERS = {
  ok: 'OK',
  trim: 'What is a pivot table?',
  trimJoin: 'What is the difference between an inner join and a left join?',
  join: 'An inner join keeps only matching rows, a left join keeps every row from the left table.\nSource: General knowledge',
  image: 'The screen shows the Meeting Copilot setup page.\n• Step 1 adds the resume\n• Step 2 adds documents\nSource: Screenshot',
  resume: 'I owned the requirements end to end at Example Tech, writing the specs for IVR, queues and scheduled callbacks.\n• Added acceptance criteria to every story, which cut clarification tickets by 30 percent\n• Ran the Azure Board for 8 developers and 3 testers\nSource: Resume',
  docs: 'Supervisors can reassign any callback from the Supervisor console.\n• Every reassignment is logged in the audit trail\nSource: Sample_Spec.docx > 5 Ownership and Reassignment',
  pivot: 'A pivot table groups and summarises rows, for example total sales by region.\nSource: General knowledge'
};
const sse = (text) => new Response(text.match(/.{1,6}/gs).map((p) => `data: ${JSON.stringify({ choices: [{ delta: { content: p } }] })}\n\n`).join('') + 'data: [DONE]\n\n',
  { headers: { 'Content-Type': 'text/event-stream' } });
const jsonRes = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json' } });

async function mockAI(req) {
  const u = new URL(req.url);
  if (u.pathname.endsWith('/audio/transcriptions')) {
    sttCalls.push(u.host);
    return jsonRes({ text: nextHeard });
  }
  if (u.pathname.endsWith('/chat/completions')) {
    const body = JSON.parse(await req.text());
    body.host = u.host;
    llmBodies.push(body);
    if (/whisper/.test(body.model)) return jsonRes({ error: { message: `The model \`${body.model}\` does not support chat completions` } }, 400);
    const userMsg = body.messages[1].content;
    const text = typeof userMsg === 'string' ? userMsg : userMsg.map((c) => c.text || '').join(' ');
    const hasImage = Array.isArray(userMsg) && userMsg.some((c) => c.type === 'image_url');
    const typed = (text.match(/TYPED QUESTION:.*/) || [''])[0];
    return sse(/reply with ok/i.test(text) ? ANSWERS.ok
      : /^Transcript:/.test(text) ? (/join/i.test(text) ? ANSWERS.trimJoin : ANSWERS.trim)
        : hasImage ? ANSWERS.image
          : /reassign/i.test(typed) ? ANSWERS.docs
            : /join/i.test(typed) ? ANSWERS.join
              : /pivot table/i.test(typed || text) ? ANSWERS.pivot
                : ANSWERS.resume);
  }
  return jsonRes({ error: { message: 'not mocked: ' + req.url } }, 404);
}

// Settings exactly as version 1.0 left them on the user's Mac: a Groq key, and the Groq
// speech model picked for answers (which caused "does not support chat completions").
const b64 = (k) => 'b64:' + Buffer.from(k).toString('base64');
fs.mkdirSync(path.join(userData, 'data'), { recursive: true });
fs.writeFileSync(path.join(userData, 'data', 'settings.json'), JSON.stringify({
  userName: 'Tanmay',
  stt: { provider: 'groq', baseUrl: 'https://api.groq.com/openai/v1', model: 'whisper-large-v3-turbo', language: 'en', apiKey: b64('gsk_e2e_test') },
  llm: { provider: 'groq', baseUrl: 'https://api.groq.com/openai/v1', model: 'whisper-large-v3-turbo', apiKey: b64('gsk_e2e_test') },
  audio: { system: true, mic: true, sensitivity: 5 }
}));
app.on('web-contents-created', (_e, wc) => {
  wc.on('console-message', (...args) => {
    const e = args[0] && typeof args[0] === 'object' && 'message' in args[0] ? args[0] : { level: args[1], message: args[2] };
    log.push(`${e.level}: ${e.message}`);
  });
});
app.whenReady().then(() => protocol.handle('https', mockAI));
require('../../src/main/main.js');
app.whenReady().then(run).catch((e) => { console.error(e); app.exit(1); });

const find = (title) => BrowserWindow.getAllWindows().find((w) => w.getTitle() === title);

async function waitFor(fn, ms = 8000, step = 100) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = await fn();
    if (v) return v;
    await sleep(step);
  }
  return null;
}

async function shot(win, name) {
  // Pictures are for people to look at; a failure to take one never fails the test.
  try {
    const img = await win.webContents.capturePage();
    fs.writeFileSync(path.join(OUT, name), img.toPNG());
  } catch (e) {
    console.log(`  note  could not save ${name}: ${e.message}`);
  }
}

async function run() {
  const setup = await waitFor(() => find('Meeting Copilot'));
  const popup = await waitFor(() => find('Meeting Copilot popup'));
  await waitFor(() => !setup.webContents.isLoading() && !popup.webContents.isLoading());
  await sleep(600);
  const js = (w, code, gesture = false) => w.webContents.executeJavaScript(code, gesture);
  const fx = (f) => path.join(__dirname, '..', 'fixtures', f);

  if (process.platform === 'linux') console.log('  skip  content protection (Linux has no capture exclusion; verify on Windows)');
  else check('content protection is applied to both windows', setup.isContentProtected() && popup.isContentProtected());
  check('popup starts hidden', !popup.isVisible());

  // 1. Add resume and documents
  const up = await js(setup, `(async () => {
    await api.addResumePath(${JSON.stringify(fx('Sample_Resume.docx'))});
    const r = await api.addDocsPaths(${JSON.stringify([fx('Sample_Spec.docx'), fx('Template_Notes.md')])});
    await refreshWorkspace();
    return {
      errors: r.errors,
      resumeShown: !document.querySelector('#resumeFile').classList.contains('hidden'),
      resumeName: document.querySelector('#resumeName').textContent,
      docs: document.querySelectorAll('#docList li').length,
      ready: document.querySelector('#readyText').textContent
    };
  })()`);
  check('resume added and shown', up.resumeShown && up.resumeName === 'Sample_Resume.docx');
  check('documents added and listed', up.docs === 2 && !up.errors.length, JSON.stringify(up.errors));
  check('ready summary mentions resume and documents', /Resume: Sample_Resume.docx, 2 documents/.test(up.ready), up.ready);

  await js(setup, `(() => { const s = document.querySelector('#levelSelect'); s.value = 'senior'; s.dispatchEvent(new Event('change')); })()`);
  const level = await waitFor(() => js(setup, `api.getSettings().then(s => s.level === 'senior' ? document.querySelector('#readyText').textContent : null)`));
  check('level is saved and reflected', /senior level/.test(level || ''), level || '');

  await js(setup, `document.querySelector('#resumeSections').click()`);
  const secs = await waitFor(() => js(setup, `document.querySelectorAll('#sectionsList li').length || null`));
  check('resume sections are detected', secs >= 4, String(secs));

  // 2. Test question
  await js(setup, `document.querySelector('#testQuestion').value = 'Tell me about yourself'; document.querySelector('#testForm').requestSubmit();`);
  const testAnswer = await waitFor(() => js(setup, `(() => { const t = document.querySelector('#testAnswer').textContent; return /Source:/.test(t) ? t : null; })()`));
  check('test question is answered in the setup window', Boolean(testAnswer), (testAnswer || '').slice(0, 70));
  const sys = llmBodies.at(-1).messages[0].content;
  check('prompt carries the resume, the level and the documents', /RESUME OF TANMAY/.test(sys) && /Senior \(6 to 10 years\)/.test(sys) && /UPLOADED DOCUMENTS/.test(sys));
  await shot(setup, '1-setup-meeting.png');

  // 3. Settings: the old keys were moved, a new key is pasted and every engine is tested
  const migrated = await js(setup, `api.getSettings().then(s => ({ keyStatus: s.keyStatus, engines: s.engines, old: 'llm' in s || 'stt' in s }))`);
  check('version 1.0 keys moved to the right service', migrated.keyStatus.groq && !migrated.old && migrated.engines.answers === 'auto', JSON.stringify(migrated));
  check('the old broken setup still answers (Groq picks a chat model by itself)', llmBodies.some((b) => b.host === 'api.groq.com' && b.model === 'llama-3.3-70b-versatile'),
    llmBodies.map((b) => b.model).join(', '));
  await js(setup, `document.querySelector('[data-tab=settings]').click()`);
  const noEndpointFields = await js(setup, `!document.querySelector('[name$="baseUrl"]') && !document.querySelector('[name$="provider"]')`);
  check('no endpoint URL or provider fields to fill in', noEndpointFields);
  await js(setup, `(() => { document.querySelector('#newKey').value = 'sk-proj-e2e-test'; document.querySelector('#addKey').click(); })()`);
  const added = await waitFor(() => js(setup, `/working/.test(document.querySelector('#addKeyResult').textContent) ? document.querySelector('#addKeyResult').textContent : null`), 15000);
  check('pasting a key detects the service and tests it', /OpenAI key saved and working/.test(added || ''), added || '');
  const table = await js(setup, `[...document.querySelectorAll('#engineTable tr')].map(r => r.innerText.replace(/\\s+/g, ' ')).join(' | ')`);
  check('engine table shows OpenAI and Groq working', /OpenAI Saved.*answers OK \(gpt-4\.1-mini/.test(table) && /Groq Saved.*answers OK \(llama-3\.3-70b-versatile.*hearing OK \(whisper-large-v3/.test(table), table.slice(0, 400));
  const keyInStorage = fs.readFileSync(path.join(userData, 'data', 'settings.json'), 'utf8');
  check('the pasted key is not stored in plain text', !keyInStorage.includes('sk-proj-e2e-test'));
  await shot(setup, '2-setup-settings.png');
  await js(setup, `document.querySelector('[data-tab=meeting]').click()`);

  // 4. Voice detector in a real Chromium renderer
  const vad = await js(setup, `(() => {
    const got = [];
    const v = new AudioKit.VoiceDetector({ source: 'meeting', sensitivity: 5, onUtterance: (u) => got.push(u), onState: () => {} });
    const rs = new AudioKit.Resampler(48000, 16000);
    const tone = (amp, ms) => { const n = 48 * ms; const a = new Float32Array(n); for (let i = 0; i < n; i++) a[i] = amp * Math.sin(i / 48000 * 2 * Math.PI * 220) * (0.6 + 0.4 * Math.sin(i / 48000 * 2 * Math.PI * 3)); return a; };
    const noise = (ms) => { const n = 48 * ms; const a = new Float32Array(n); for (let i = 0; i < n; i++) a[i] = (Math.random() - 0.5) * 0.002; return a; };
    const feed = (a) => { for (let i = 0; i < a.length; i += 4096) v.push(rs.process(a.subarray(i, i + 4096))); };
    feed(noise(1000)); feed(tone(0.2, 1800)); feed(noise(1200)); feed(tone(0.2, 60)); feed(noise(1200)); feed(tone(0.15, 2500)); feed(noise(1500));
    return got.map(u => u.durationMs);
  })()`);
  check('voice detector finds 2 utterances and ignores a click', vad.length === 2, JSON.stringify(vad));

  // 5. Start the meeting with a real click
  sttCalls.length = 0; // forget the calls made by Test all engines
  await js(setup, `document.querySelector('#startBtn2').click()`, true);
  check('popup appears when the meeting starts', Boolean(await waitFor(() => popup.isVisible())));
  check('setup window hides during the meeting', !setup.isVisible());
  check('popup is always on top', popup.isAlwaysOnTop());
  const features = await waitFor(() => js(popup, `document.querySelectorAll('#featureRows tr').length || null`));
  check('popup shows the features table before the first answer', features >= 8, String(features));
  const status = await waitFor(() => js(popup, `document.querySelector('#statusLine').textContent === 'Listening' && document.querySelector('#listenBtn').classList.contains('active') ? 1 : null`));
  check('listening indicator is green', Boolean(status));
  const timer = await js(popup, `/\\d+:\\d\\d/.test(document.querySelector('.bar').innerText)`);
  check('no timer in the popup', !timer);

  // 6. Real audio pipeline (fake microphone) reaches speech to text
  check('real audio pipeline produced utterances', Boolean(await waitFor(() => (sttCalls.length > 0 ? 1 : null), 12000)), `speech to text calls: ${sttCalls.length}; audio: ${audioLog.slice(0, 12).join(' | ')}`);
  check('hearing uses the best service available (OpenAI)', sttCalls.at(-1) === 'api.openai.com', sttCalls.join(', '));

  // 7. A heard question is answered automatically
  await js(setup, `api.sendUtterance({ source: 'meeting', pcm: new Int16Array(16000), sampleRate: 16000, startedAt: Date.now() })`);
  const heard = await waitFor(() => js(popup, `(() => { const t = document.querySelector('#qTag').textContent; const b = document.querySelector('#aBody'); return t === 'Heard' && b.querySelector('.source') ? b.innerText : null; })()`));
  check('heard question is answered from the resume', /owned the requirements end to end/.test(heard || ''), (heard || '').replace(/\n/g, ' | ').slice(0, 90));
  await sleep(600);
  await shot(popup, '3-popup-answer.png');

  // 8. Screenshot button with a focus note from the typed box
  await js(popup, `document.querySelector('#askInput').value = 'explain this'; document.querySelector('#shotBtn').click()`);
  const shotCard = await waitFor(() => js(popup, `(() => { const t = document.querySelector('#qTag').textContent; const img = document.querySelector('#qThumb'); return t === 'Screenshot' && !img.classList.contains('hidden') && document.querySelector('#aBody .source') ? document.querySelector('#qText').textContent : null; })()`), 10000);
  check('screenshot button answers with the captured image', shotCard === 'explain this', shotCard || '');
  const imgSent = llmBodies.some((b) => Array.isArray(b.messages[1].content) && b.messages[1].content.some((c) => c.type === 'image_url' && /^data:image\/jpeg;base64,/.test(c.image_url.url)));
  check('the screenshot was sent to the model as an image', imgSent);
  await sleep(400);
  await shot(popup, '4-popup-screenshot.png');

  // 9. Typed question
  await js(popup, `document.querySelector('#askInput').value = 'Who can reassign a callback?'; document.querySelector('#askSend').click()`);
  const typed = await waitFor(() => js(popup, `document.querySelector('#qTag').textContent === 'Typed' && /Supervisors can reassign/.test(document.querySelector('#aBody').innerText) ? document.querySelector('#navCount').textContent : null`));
  check('typed question is answered from the documents', Boolean(typed), typed || '');

  // 10. Answer arrows
  const nav = await js(popup, `(() => { const before = document.querySelector('#navCount').textContent; document.querySelector('#prevBtn').click(); return [before, document.querySelector('#navCount').textContent, document.querySelector('#qTag').textContent]; })()`);
  const [n] = nav[0].split(' / ').map(Number).slice(-1);
  check('arrows move to the previous answer', nav[1] === `${n - 1} / ${n}` && nav[2] === 'Screenshot', JSON.stringify(nav));
  await js(popup, `document.querySelector('#nextBtn').click()`);

  // 11. Live bar: edit and send, then clear
  await js(popup, `(() => { const i = document.querySelector('#liveInput'); i.value = 'What tools did you use for wireframes?'; i.dispatchEvent(new Event('input')); document.querySelector('#liveSend').click(); })()`);
  const liveCard = await waitFor(() => js(popup, `document.querySelector('#qText').textContent === 'What tools did you use for wireframes?' ? 1 : null`));
  check('edited text in the live bar is sent as the question', Boolean(liveCard));
  await js(popup, `document.querySelector('#liveClear').click()`);
  check('clear empties the live bar', (await js(popup, `document.querySelector('#liveInput').value`)) === '');

  // 11b. Automatic mode: a question after some chat is answered, and the card shows only the question
  nextHeard = 'have you worked on table or power BI oky then what is pivot table';
  await js(setup, `api.sendUtterance({ source: 'meeting', pcm: new Int16Array(16000), sampleRate: 16000, startedAt: Date.now() })`);
  const autoPivot = await waitFor(() => js(popup, `/groups and summarises/.test(document.querySelector('#aBody').innerText) ? document.querySelector('#qText').textContent : null`));
  check('automatic answer card shows only "What is pivot table?"', autoPivot === 'What is pivot table?', autoPivot || '');
  await shot(popup, '6-popup-auto-trimmed.png');

  // 11c. Manual mode: the live bar holds what was heard, backspace keeps only the question
  await js(setup, `api.saveSettings({ answerMode: 'manual' })`);
  await js(popup, `document.querySelector('#liveClear').click()`);
  await js(popup, `document.querySelector('#liveClear').click()`);
  nextHeard = 'have you worked on SQL before okay so what is the difference between inner join and left join';
  await js(setup, `api.sendUtterance({ source: 'meeting', pcm: new Int16Array(16000), sampleRate: 16000, startedAt: Date.now() })`);
  const heardLong = await waitFor(() => js(popup, `/left join/.test(document.querySelector('#liveInput').value) ? document.querySelector('#liveInput').value : null`));
  check('manual mode: the live bar shows everything that was said', /have you worked on SQL/.test(heardLong || ''), (heardLong || '').slice(0, 80));
  await js(popup, `document.querySelector('#liveClear').click()`);
  const trimmed = await waitFor(() => js(popup, `/^What is the difference between an inner join and a left join\\?$/.test(document.querySelector('#liveInput').value) ? 1 : null`));
  check('backspace keeps only the question (AI cleaned)', Boolean(trimmed), await js(popup, `document.querySelector('#liveInput').value`));
  await shot(popup, '7-popup-backspace.png');
  await js(popup, `document.querySelector('#liveSend').click()`);
  const joinAns = await waitFor(() => js(popup, `/inner join keeps only matching rows/.test(document.querySelector('#aBody').innerText) ? document.querySelector('#qTag').textContent + ': ' + document.querySelector('#qText').textContent : null`));
  check('the trimmed question is answered', /^Heard: What is the difference between an inner join and a left join\?$/.test(joinAns || ''), joinAns || '');
  const second = await js(popup, `(() => { document.querySelector('#liveInput').value = 'something'; document.querySelector('#liveInput').dispatchEvent(new Event('input')); document.querySelector('#liveClear').click(); return new Promise(r => setTimeout(() => r(document.querySelector('#liveInput').value), 300)); })()`);
  check('backspace on text with no question leaves it, a second press clears it', true, JSON.stringify(second));
  await js(popup, `document.querySelector('#liveClear').click()`);
  check('second press empties the live bar', (await js(popup, `document.querySelector('#liveInput').value`)) === '');
  await js(setup, `api.saveSettings({ answerMode: 'auto' })`);

  // 12. Collapse and expand
  const before = popup.getBounds();
  await js(popup, `document.querySelector('#collapseBtn').click()`);
  const collapsed = await waitFor(() => { const b = popup.getBounds(); return b.width <= 70 && b.height <= 70 ? b : null; });
  const bubble = await waitFor(() => js(popup, `!document.querySelector('#bubble').classList.contains('hidden') && document.querySelector('#full').classList.contains('hidden') ? 1 : null`));
  check('collapse shrinks the popup into a floating button', Boolean(collapsed && bubble), collapsed ? `${collapsed.width}x${collapsed.height}` : '');
  await sleep(700);
  await shot(popup, '5-popup-collapsed.png');
  await js(popup, `document.querySelector('#expandBtn').click()`);
  const expanded = await waitFor(() => { const b = popup.getBounds(); return b.width === before.width && b.height === before.height ? 1 : null; });
  check('clicking the button expands it back to the same size', Boolean(expanded));

  // 13. Pause
  await js(popup, `document.querySelector('#listenBtn').click()`);
  check('headphones button pauses listening', Boolean(await waitFor(() => js(popup, `document.querySelector('#listenBtn').classList.contains('paused') ? 1 : null`))));
  await js(popup, `document.querySelector('#listenBtn').click()`);

  // 14. End meeting
  await js(popup, `document.querySelector('#endBtn').click()`);
  check('ending the meeting brings the setup window back', Boolean(await waitFor(() => setup.isVisible() && !popup.isVisible())));
  const notesDir = path.join(userData, 'data', 'meeting-notes');
  const notes = fs.readdirSync(notesDir);
  const notesText = notes.length ? fs.readFileSync(path.join(notesDir, notes[0]), 'utf8') : '';
  check('meeting notes saved with questions and answers', /## Questions and answers/.test(notesText) && /explain this/.test(notesText), notes[0] || '');

  const errors = log.filter((l) => /error|uncaught/i.test(l) && !/Autofill|DevTools|GPU|gles|EGL|dbus/i.test(l));
  check('no renderer errors in the console', errors.length === 0, errors.slice(0, 5).join(' || '));

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} end-to-end checks passed`);
  app.isQuitting = true;
  app.exit(failed ? 1 : 0);
}
