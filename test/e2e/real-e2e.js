'use strict';
/**
 * The real app with the real AI services: the fake microphone plays a generated interview
 * (test/real/out/interview.wav, made by test/real/run-real.js) and the popup must hear it,
 * answer the questions, read a screenshot of a slide, answer a typed question and trim a question.
 * Keys come from OPENAI_API_KEY, GROQ_API_KEY, GEMINI_API_KEY, ANTHROPIC_API_KEY.
 * Run: xvfb-run -a -s "-screen 0 1920x1080x24" electron --no-sandbox test/e2e/real-e2e.js
 */
const { app, BrowserWindow, protocol } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');

const OUT = path.join(__dirname, 'out-real');
fs.mkdirSync(OUT, { recursive: true });
const SPEECH = path.join(__dirname, '..', 'real', 'out');
const FIX = path.join(__dirname, '..', 'fixtures');
const interview = path.join(SPEECH, 'interview.wav');
if (!fs.existsSync(interview)) {
  console.error('Missing test/real/out/interview.wav. Run node test/real/run-real.js first.');
  process.exit(1);
}

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-real-e2e-'));
app.setPath('userData', userData);
// GitHub's Linux machines have no GPU: window pictures fail with UnknownVizError unless drawn in software.
if (process.env.CI) app.disableHardwareAcceleration();
app.commandLine.appendSwitch('use-fake-device-for-media-stream');
app.commandLine.appendSwitch('use-fake-ui-for-media-stream');
app.commandLine.appendSwitch('use-file-for-fake-audio-capture', `${interview}%noloop`);

const ENV = { openai: 'OPENAI_API_KEY', groq: 'GROQ_API_KEY', gemini: 'GEMINI_API_KEY', anthropic: 'ANTHROPIC_API_KEY' };
const keys = {};
for (const [engine, v] of Object.entries(ENV)) {
  const k = String(process.env[v] || '').trim();
  keys[engine] = k ? 'b64:' + Buffer.from(k).toString('base64') : '';
}
fs.mkdirSync(path.join(userData, 'data'), { recursive: true });
fs.writeFileSync(path.join(userData, 'data', 'settings.json'), JSON.stringify({
  userName: 'Riya',
  keys,
  answerMode: 'auto',
  audio: { system: false, mic: true, sensitivity: 5 }
}));

const results = [];
const log = [];
const check = (name, status, detail = '') => {
  const s = status === true ? 'pass' : status === false ? 'fail' : status;
  results.push({ name, status: s, detail: String(detail).replace(/\s+/g, ' ').slice(0, 300) });
  console.log(`  ${{ pass: 'ok  ', fail: 'FAIL', warn: 'WARN' }[s]} ${name}${detail ? '  ' + String(detail).replace(/\s+/g, ' ').slice(0, 240) : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 15000, step = 250) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = await fn();
    if (v) return v;
    await sleep(step);
  }
  return null;
}

app.on('web-contents-created', (_e, wc) => {
  wc.on('console-message', (...args) => {
    const e = args[0] && typeof args[0] === 'object' && 'message' in args[0] ? args[0] : { level: args[1], message: args[2] };
    log.push(`${e.level}: ${e.message}`);
  });
});
// Local dry run only (never in CI): MC_MOCK_FETCH points at a script that fakes the AI services.
if (process.env.MC_MOCK_FETCH) {
  require(process.env.MC_MOCK_FETCH);
  app.whenReady().then(() => protocol.handle('https', async (req) => {
    const body = req.method === 'POST' ? Buffer.from(await req.arrayBuffer()) : undefined;
    return globalThis.fetch(req.url, { method: req.method, headers: Object.fromEntries(req.headers), body });
  }));
}
require('../../src/main/main.js');
app.whenReady().then(run).catch((e) => { console.error(e); app.exit(1); });

const find = (title) => BrowserWindow.getAllWindows().find((w) => w.getTitle() === title);

async function run() {
  const setup = await waitFor(() => find('Meeting Copilot'));
  const popup = await waitFor(() => find('Meeting Copilot popup'));
  await waitFor(() => !setup.webContents.isLoading() && !popup.webContents.isLoading());
  await sleep(800);
  const js = (w, code, gesture = false) => w.webContents.executeJavaScript(code, gesture);
  const shot = async (w, name) => {
    try { fs.writeFileSync(path.join(OUT, name), (await w.webContents.capturePage()).toPNG()); } catch (e) { console.log(`  note  could not save ${name}: ${e.message}`); }
  };
  const answers = () => js(popup, 'JSON.parse(JSON.stringify(answers))');

  // Resume and documents
  const fx = (f) => path.join(FIX, f);
  await js(setup, `(async () => {
    await api.addResumePath(${JSON.stringify(fx('Sample_Resume.docx'))});
    await api.addDocsPaths(${JSON.stringify([fx('Sample_Spec.docx'), fx('Template_Notes.md')])});
    await refreshWorkspace();
  })()`);

  // Settings: Test all engines with the real keys
  await js(setup, `document.querySelector('[data-tab=settings]').click(); document.querySelector('#testAll').click()`);
  const tested = await waitFor(() => js(setup, `/Ready|No engine|no engine/.test(document.querySelector('#testAllResult').textContent) ? document.querySelector('#testAllResult').textContent : null`), 90000);
  const table = await js(setup, `[...document.querySelectorAll('#engineTable tr')].slice(1).map(r => r.innerText.replace(/\\s+/g, ' ')).join(' | ')`);
  check('Test all engines in Settings', /^Ready/.test(tested || ''), `${tested || 'no result'}: ${table}`);
  await shot(setup, 'settings-tested.png');
  await js(setup, `document.querySelector('[data-tab=meeting]').click()`);

  // Start the meeting: the fake microphone starts playing the interview
  const t0 = Date.now();
  await js(setup, `document.querySelector('#startBtn2').click()`, true);
  check('popup appears when the meeting starts', Boolean(await waitFor(() => popup.isVisible())));
  popup.setBounds({ x: 1340, y: 40, width: 560, height: 520 });

  // The interview: small talk, then three questions
  const got = await waitFor(async () => {
    const a = await answers();
    return a.filter((x) => x.done).length >= 3 && Date.now() - t0 > 30000 ? a : null;
  }, 120000, 1000);
  const list = got || await answers();
  fs.writeFileSync(path.join(OUT, 'answers.json'), JSON.stringify(list, null, 2));
  const pivot = list.find((a) => /pivot table/i.test(a.question));
  const resume = list.find((a) => /project|functional spec/i.test(a.question));
  const docs = list.find((a) => /retry/i.test(a.question));
  const small = list.find((a) => /hear me/i.test(a.question));
  check('heard and answered "what is a pivot table"', Boolean(pivot && /pivot/i.test(pivot.text) && /(summar|group|aggregat)/i.test(pivot.text)), pivot ? `card "${pivot.question}": ${pivot.text.slice(0, 120)} (${pivot.engine})` : JSON.stringify(list.map((a) => a.question)));
  check('the pivot card shows only the question', Boolean(pivot && /^(then )?what is a pivot table\?$/i.test(pivot.question)), pivot ? pivot.question : '');
  check('heard and answered the experience question from the resume', Boolean(resume && /(Example Tech|IVR|queue|callback)/i.test(resume.text)), resume ? `${resume.text.slice(0, 140)} (${resume.engine})` : '');
  check('heard and answered the document question (3 retries)', Boolean(docs && /\b(3|three)\b/i.test(docs.text)), docs ? `${docs.text.slice(0, 140)} (${docs.engine})` : '');
  check('small talk ("can you hear me") was not answered', small ? 'warn' : 'pass', small ? `answered: ${small.text.slice(0, 80)}` : '');
  check('every answer says which AI wrote it', list.length > 0 && list.every((a) => a.engine), list.map((a) => a.engine).join(', '));
  check('no answer failed', list.every((a) => !a.error), list.filter((a) => a.error).map((a) => a.error).join(' | '));
  await shot(popup, '1-popup-interview.png');

  // Screenshot of a slide
  const slide = new BrowserWindow({ x: 0, y: 0, width: 1280, height: 720, frame: false, show: false });
  const slideHtml = path.join(OUT, 'slide.html');
  fs.writeFileSync(slideHtml, `<!DOCTYPE html><body style="margin:0;background:#fff"><img src="${require('url').pathToFileURL(fx('slide-sql.png')).href}" style="width:1280px;height:720px;display:block"></body>`);
  await slide.loadFile(slideHtml);
  slide.show();
  await sleep(2000);
  await shot(slide, 'slide-window.png');
  let before = (await answers()).length;
  await js(popup, `document.querySelector('#askInput').value = ''; document.querySelector('#shotBtn').click()`);
  let a = await waitFor(async () => { const l = await answers(); return l.length > before && l[l.length - 1].done ? l[l.length - 1] : null; }, 60000);
  check('screenshot of a SQL slide is understood', Boolean(a && a.kind === 'screenshot' && /region/i.test(a.text) && /(total|sum)/i.test(a.text)), a ? `${a.text.slice(0, 160)} (${a.engine})` : 'no answer');
  await shot(popup, '2-popup-screenshot.png');
  slide.close();

  // Typed question
  before = (await answers()).length;
  await js(popup, `document.querySelector('#askInput').value = 'What is the difference between INNER JOIN and LEFT JOIN?'; document.querySelector('#askSend').click()`);
  a = await waitFor(async () => { const l = await answers(); return l.length > before && l[l.length - 1].done ? l[l.length - 1] : null; }, 60000);
  check('typed question answered', Boolean(a && /match/i.test(a.text)), a ? `${a.text.slice(0, 160)} (${a.engine})` : 'no answer');

  // Backspace keeps only the question (manual mode, so the live bar holds what was heard)
  await js(setup, `api.saveSettings({ answerMode: 'manual' })`);
  await js(popup, `document.querySelector('#liveClear').click()`);
  await js(popup, `document.querySelector('#liveClear').click()`);
  const wav = fs.readFileSync(path.join(SPEECH, 'pivot.wav'));
  const pcm = Array.from(new Int16Array(wav.buffer, wav.byteOffset + 44, (wav.length - 44) / 2));
  await js(setup, `api.sendUtterance({ source: 'meeting', pcm: Int16Array.from(${JSON.stringify(pcm)}), sampleRate: 16000, startedAt: Date.now() })`);
  const heard = await waitFor(() => js(popup, `/pivot/i.test(document.querySelector('#liveInput').value) ? document.querySelector('#liveInput').value : null`), 30000);
  check('live bar shows what was heard', /tableau|power/i.test(heard || ''), heard || 'nothing heard');
  await js(popup, `document.querySelector('#liveClear').click()`);
  await sleep(6000);
  const trimmed = await js(popup, `document.querySelector('#liveInput').value`);
  check('backspace keeps only the question', /pivot table\??$/i.test(trimmed) && !/tableau|power/i.test(trimmed), trimmed);
  await shot(popup, '3-popup-backspace.png');
  before = (await answers()).length;
  await js(popup, `document.querySelector('#liveSend').click()`);
  a = await waitFor(async () => { const l = await answers(); return l.length > before && l[l.length - 1].done ? l[l.length - 1] : null; }, 60000);
  check('the trimmed question is answered', Boolean(a && a.question === trimmed && /pivot/i.test(a.text)), a ? `${a.question}: ${a.text.slice(0, 100)}` : 'no answer');

  // End: transcript saved with what was said
  await js(popup, `document.querySelector('#endBtn').click()`);
  await waitFor(() => setup.isVisible());
  const notesDir = path.join(userData, 'data', 'meeting-notes');
  const notes = fs.existsSync(notesDir) ? fs.readdirSync(notesDir) : [];
  const text = notes.length ? fs.readFileSync(path.join(notesDir, notes[0]), 'utf8') : '';
  fs.writeFileSync(path.join(OUT, 'meeting-notes.md'), text);
  const transcript = text.split('## Transcript')[1] || '';
  check('transcript has every sentence of the interview', /hear me/i.test(transcript) && /pivot table/i.test(transcript) && /functional spec/i.test(transcript) && /retry attempts/i.test(transcript),
    transcript.replace(/\n/g, ' ').slice(0, 300));

  const errors = log.filter((l) => /uncaught|TypeError|ReferenceError/i.test(l));
  check('no errors in the windows', errors.length === 0, errors.slice(0, 3).join(' | '));

  const failed = results.filter((r) => r.status === 'fail');
  const icon = { pass: '✅', fail: '❌', warn: '⚠️' };
  let md = `# Real app test (Electron, real AI)\n\n${failed.length ? `**${failed.length} failed**` : '**All checks passed**'}\n\n| | Check | Detail |\n|---|---|---|\n`;
  for (const r of results) md += `| ${icon[r.status]} | ${r.name} | ${r.detail.replace(/\|/g, '/')} |\n`;
  fs.writeFileSync(path.join(OUT, 'report.md'), md);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + '\n');
  console.log(`\n${results.length - failed.length}/${results.length} real app checks passed`);
  app.isQuitting = true;
  app.exit(failed.length ? 1 : 0);
}
