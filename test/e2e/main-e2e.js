'use strict';
/**
 * End-to-end check of the real Electron app against a local mock AI server.
 * Run: npm run e2e   (Linux with xvfb)
 */
const { app, BrowserWindow } = require('electron');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const OUT = path.join(__dirname, 'out');
fs.mkdirSync(OUT, { recursive: true });
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-e2e-'));
app.setPath('userData', userData);
app.commandLine.appendSwitch('use-fake-device-for-media-stream');
app.commandLine.appendSwitch('use-fake-ui-for-media-stream');

const log = [];
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok }); console.log(`${ok ? '  ok  ' : '  FAIL'} ${name}${detail ? '  ' + detail : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let sttCalls = 0;
const llmBodies = [];
const ANSWERS = {
  ok: 'OK',
  image: 'The screen shows the Meeting Copilot setup page.\n• Step 1 adds the resume\n• Step 2 adds documents\nSource: Screenshot',
  resume: 'I owned the requirements end to end at Example Tech, writing the specs for IVR, queues and scheduled callbacks.\n• Added acceptance criteria to every story, which cut clarification tickets by 30 percent\n• Ran the Azure Board for 8 developers and 3 testers\nSource: Resume',
  docs: 'Supervisors can reassign any callback from the Supervisor console.\n• Every reassignment is logged in the audit trail\nSource: Sample_Spec.docx > 5 Ownership and Reassignment'
};
const server = http.createServer((req, res) => {
  const parts = [];
  req.on('data', (d) => parts.push(d));
  req.on('end', () => {
    if (req.url === '/v1/audio/transcriptions') {
      sttCalls++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ text: 'Can you walk me through a project where you owned the requirements end to end?' }));
    }
    if (req.url === '/v1/chat/completions') {
      const body = JSON.parse(Buffer.concat(parts).toString());
      llmBodies.push(body);
      const userMsg = body.messages[1].content;
      const text = typeof userMsg === 'string' ? userMsg : userMsg.map((c) => c.text || '').join(' ');
      const hasImage = Array.isArray(userMsg) && userMsg.some((c) => c.type === 'image_url');
      const answer = /reply with ok/i.test(text) ? ANSWERS.ok
        : hasImage ? ANSWERS.image
          : /reassign/i.test(text.split('MEETING TRANSCRIPT')[0] + (text.match(/TYPED QUESTION:.*/) || [''])[0]) ? ANSWERS.docs
            : ANSWERS.resume;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const piece of answer.match(/.{1,6}/gs)) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`);
      return res.end('data: [DONE]\n\n');
    }
    res.writeHead(404);
    res.end();
  });
});

server.listen(0, '127.0.0.1', () => {
  const base = `http://127.0.0.1:${server.address().port}/v1`;
  fs.mkdirSync(path.join(userData, 'data'), { recursive: true });
  fs.writeFileSync(path.join(userData, 'data', 'settings.json'), JSON.stringify({
    userName: 'Tanmay',
    stt: { provider: 'custom', baseUrl: base, model: 'mock-whisper', apiKey: 'b64:' + Buffer.from('k').toString('base64') },
    llm: { provider: 'custom', baseUrl: base, model: 'mock-llm', apiKey: 'b64:' + Buffer.from('k').toString('base64') },
    audio: { system: true, mic: true, sensitivity: 5 }
  }));
  app.on('web-contents-created', (_e, wc) => {
    wc.on('console-message', (...args) => {
      const e = args[0] && typeof args[0] === 'object' && 'message' in args[0] ? args[0] : { level: args[1], message: args[2] };
      log.push(`${e.level}: ${e.message}`);
    });
  });
  require('../../src/main/main.js');
  app.whenReady().then(run).catch((e) => { console.error(e); app.exit(1); });
});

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
  const img = await win.webContents.capturePage();
  fs.writeFileSync(path.join(OUT, name), img.toPNG());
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

  // 3. Connection tests
  await js(setup, `document.querySelector('[data-tab=settings]').click(); document.querySelector('#testLlm').click()`);
  check('answer model connection test', Boolean(await waitFor(() => js(setup, `document.querySelector('#testLlmResult').className.includes('ok') ? 1 : null`))));
  await js(setup, `document.querySelector('#testStt').click()`);
  check('speech to text connection test', Boolean(await waitFor(() => js(setup, `document.querySelector('#testSttResult').className.includes('ok') ? 1 : null`))));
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
  check('real audio pipeline produced utterances', Boolean(await waitFor(() => (sttCalls > 0 ? 1 : null), 12000)), `speech to text calls: ${sttCalls}`);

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
  server.close();
  app.isQuitting = true;
  app.exit(failed ? 1 : 0);
}
