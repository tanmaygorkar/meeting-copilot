'use strict';
/* global AudioKit */
/* global api */ // provided by the preload script
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const listener = new AudioKit.Listener(api);

const LEVEL_NAMES = { auto: 'level taken from your resume', junior: 'junior level', mid: 'mid-level', senior: 'senior level', lead: 'lead level' };

let info = null;
let settings = null;
let ws = { resume: null, docs: [] };
let testAnswerId = null;

/* ---------------- helpers ---------------- */

function el(tag, attrs = {}, ...children) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') n.className = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v);
  }
  for (const c of children) n.append(c);
  return n;
}

function banner(text, kind = 'info', action) {
  const b = $('#banner');
  b.className = 'banner ' + kind;
  b.textContent = text;
  if (action) b.append(el('button', { class: 'btn small', onclick: action.run }, action.label));
  b.append(el('button', { class: 'btn ghost small', onclick: () => b.classList.add('hidden') }, 'Dismiss'));
}

function showTab(name) {
  $$('.tab-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  $$('.tab').forEach((t) => t.classList.toggle('active', t.id === 'tab-' + name));
}

function words(chars) {
  return Math.max(1, Math.round(chars / 6)).toLocaleString() + ' words';
}

function setUploadStatus(text, isError) {
  const s = $('#uploadStatus');
  if (!text) { s.classList.add('hidden'); return; }
  s.className = 'upload-status' + (isError ? ' error' : '');
  s.textContent = text;
}

/* ---------------- resume and documents ---------------- */

function renderWorkspace() {
  const r = ws.resume;
  $('#resumeDrop').classList.toggle('hidden', Boolean(r));
  $('#resumeFile').classList.toggle('hidden', !r);
  if (r) {
    $('#resumeName').textContent = r.name;
    $('#resumeInfo').textContent = `${words(r.chars)} · added ${new Date(r.addedAt).toLocaleDateString()}`;
  }

  const list = $('#docList');
  list.textContent = '';
  for (const d of ws.docs) {
    list.append(el('li', {},
      el('div', { class: 'file-icon' }, d.ext.replace('.', '')),
      el('div', { class: 'file-meta' },
        el('div', { class: 'file-name' }, d.name),
        el('div', { class: 'hint' }, `${d.sections} sections · ${words(d.chars)}`)),
      el('button', { class: 'btn ghost small', onclick: () => showSections(d.id, d.name) }, 'Sections'),
      el('button', { class: 'btn ghost small danger', onclick: () => removeDoc(d) }, 'Remove')));
  }
  const total = ws.docs.reduce((n, d) => n + d.chars, 0);
  $('#contextNote').textContent = !ws.docs.length ? 'No documents yet. You can still start, answers will use your resume and general knowledge.'
    : total <= settings.fullDocCharLimit
      ? 'Small enough to send everything with every question, which gives the most accurate answers.'
      : 'Large set, so each question uses the best matching sections.';

  $('#levelSelect').value = settings.level || 'auto';
  const parts = [
    r ? `Resume: ${r.name}` : 'No resume yet',
    ws.docs.length ? `${ws.docs.length} document${ws.docs.length > 1 ? 's' : ''}` : 'no documents',
    `answers at ${LEVEL_NAMES[settings.level] || LEVEL_NAMES.auto}`
  ];
  $('#readyText').textContent = parts.join(', ') + '.';
}

async function refreshWorkspace() {
  ws = await api.getWorkspace();
  renderWorkspace();
}

async function addResume(filePath) {
  setUploadStatus('Reading resume...');
  const r = filePath ? await api.addResumePath(filePath) : await api.addResumeDialog();
  ws = r.workspace;
  renderWorkspace();
  if (r.errors.length) setUploadStatus(`Could not read ${r.errors[0].name}: ${r.errors[0].message}`, true);
  else setUploadStatus(ws.resume && Date.now() - ws.resume.addedAt < 5000 ? `Resume added: ${ws.resume.name}` : '');
}

async function addDocs(paths) {
  setUploadStatus(paths ? `Reading ${paths.length} file${paths.length > 1 ? 's' : ''}...` : 'Choose files...');
  const r = paths ? await api.addDocsPaths(paths) : await api.addDocsDialog();
  ws = r.workspace;
  renderWorkspace();
  const msg = [];
  if (r.added.length) msg.push(`Added ${r.added.join(', ')}.`);
  for (const e of r.errors) msg.push(`Could not read ${e.name}: ${e.message}`);
  setUploadStatus(msg.join(' '), r.errors.length > 0);
}

async function removeDoc(doc) {
  if (!confirm(`Remove ${doc.name}?`)) return;
  ws = await api.removeDoc(doc.id);
  $('#sectionsPanel').classList.add('hidden');
  renderWorkspace();
}

async function showSections(id, name) {
  const list = await api.docSections(id);
  $('#sectionsTitle').textContent = `${name}: ${list.length} sections`;
  const ol = $('#sectionsList');
  ol.textContent = '';
  for (const h of list) ol.append(el('li', {}, h));
  $('#sectionsPanel').classList.remove('hidden');
  $('#sectionsPanel').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function bindDrop(zone, onPaths) {
  ['dragenter', 'dragover'].forEach((ev) => zone.addEventListener(ev, (e) => { e.preventDefault(); zone.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((ev) => zone.addEventListener(ev, () => zone.classList.remove('over')));
  zone.addEventListener('drop', (e) => {
    e.preventDefault();
    const paths = [...e.dataTransfer.files].map((f) => api.pathForFile(f)).filter(Boolean);
    if (paths.length) onPaths(paths);
  });
}

/* ---------------- settings form ---------------- */

function getPath(obj, path) {
  return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

function setPath(obj, path, value) {
  const keys = path.split('.');
  let o = obj;
  keys.slice(0, -1).forEach((k) => { o = o[k] = o[k] || {}; });
  o[keys[keys.length - 1]] = value;
}

function fillSettingsForm() {
  const form = $('#settingsForm');
  for (const input of $$('[name]', form)) {
    const v = getPath(settings, input.name);
    if (input.type === 'checkbox') input.checked = Boolean(v);
    else if (input.type === 'radio') input.checked = input.value === v;
    else if (v !== undefined && v !== null) {
      if (input.tagName === 'SELECT' && v !== '' && ![...input.options].some((o) => o.value === String(v))) {
        input.append(el('option', { value: String(v) }, input.name === 'audio.micDeviceId' ? 'Saved microphone' : String(v)));
      }
      input.value = String(v);
    }
  }
  $('#sensValue').textContent = settings.audio.sensitivity;
  renderEngines();
}

/* ---------------- AI keys ---------------- */

const lastTest = {};

function hasAnyKey() {
  return Object.values(settings.keyStatus || {}).some(Boolean);
}

function canHear() {
  return Object.entries(settings.keyStatus || {}).some(([id, has]) => has && info.engines[id] && info.engines[id].hears);
}

function renderEngines() {
  const t = $('#engineTable');
  t.textContent = '';
  t.append(el('tr', {}, el('th', {}, 'Service'), el('th', {}, 'Key'), el('th', {}, 'Used for'), el('th', {}, 'Last test'), el('th', {})));
  for (const [id, e] of Object.entries(info.engines)) {
    const has = Boolean(settings.keyStatus && settings.keyStatus[id]);
    const test = lastTest[id];
    let testCell = '';
    let testClass = '';
    if (test) {
      const parts = [];
      if (test.answers) parts.push(test.answers.ok ? `answers OK (${test.answers.model}, ${(test.answers.ms / 1000).toFixed(1)} s)` : `answers failed: ${test.answers.error}`);
      if (test.stt) parts.push(test.stt.ok ? `hearing OK (${test.stt.model}, ${(test.stt.ms / 1000).toFixed(1)} s)` : `hearing failed: ${test.stt.error}`);
      testCell = parts.join(' · ');
      testClass = parts.length && [test.answers, test.stt].filter(Boolean).every((x) => x.ok) ? 'ok' : 'bad';
    }
    t.append(el('tr', {},
      el('td', {}, el('b', {}, e.label)),
      el('td', { class: has ? 'ok' : 'muted' }, has ? 'Saved' : 'Not added'),
      el('td', {}, e.hears ? 'Hearing, answers, screenshots' : 'Answers, screenshots'),
      el('td', { class: 'test-cell ' + testClass }, testCell),
      el('td', {}, has ? el('button', { type: 'button', class: 'btn ghost small danger', onclick: () => removeKey(id, e.label) }, 'Remove') : '')));
  }
}

async function addKey() {
  const input = $('#newKey');
  const out = $('#addKeyResult');
  const key = input.value.trim();
  if (!key) return;
  const r = await api.addKey(key);
  input.value = '';
  out.className = 'test-result ' + (r.ok ? 'ok' : 'bad');
  out.textContent = r.ok ? `${r.label} key saved. Testing it now...` : r.error;
  if (!r.ok) return;
  settings = r.settings;
  delete lastTest[r.engine];
  renderEngines();
  checkReady();
  await testAll();
  const row = lastTest[r.engine];
  const good = row && row.answers && row.answers.ok;
  out.className = 'test-result ' + (good ? 'ok' : 'bad');
  out.textContent = good ? `${r.label} key saved and working.` : `${r.label} key saved, but the test failed. See the table below.`;
}

async function removeKey(id, label) {
  if (!confirm(`Remove the saved ${label} key?`)) return;
  settings = await api.removeKey(id);
  delete lastTest[id];
  renderEngines();
  checkReady();
}

async function testAll() {
  const out = $('#testAllResult');
  if (!hasAnyKey()) {
    out.className = 'test-result bad';
    out.textContent = 'Add a key first.';
    return;
  }
  const btn = $('#testAll');
  btn.disabled = true;
  out.className = 'test-result';
  out.textContent = 'Testing every engine, this takes a few seconds...';
  try {
    const rows = await api.testAI();
    for (const r of rows) if (r.hasKey) lastTest[r.engine] = r;
    const tested = rows.filter((r) => r.hasKey);
    const working = tested.filter((r) => r.answers && r.answers.ok);
    const hearing = tested.filter((r) => r.stt && r.stt.ok);
    out.className = 'test-result ' + (working.length && hearing.length ? 'ok' : 'bad');
    out.textContent = !working.length ? 'No engine could write answers. Check the keys below.'
      : !hearing.length ? 'Answers work, but no engine can hear the meeting. Add an OpenAI, Groq or Gemini key.'
        : `Ready. ${working.length} of ${tested.length} services working.`;
  } catch (e) {
    out.className = 'test-result bad';
    out.textContent = e.message;
  } finally {
    btn.disabled = false;
    renderEngines();
  }
}

function collectSettings() {
  const patch = {};
  for (const input of $$('#settingsForm [name]')) {
    if (input.type === 'radio') { if (input.checked) setPath(patch, input.name, input.value); continue; }
    if (input.type === 'checkbox') { setPath(patch, input.name, input.checked); continue; }
    if (input.type === 'range' || input.hasAttribute('data-number')) { setPath(patch, input.name, Number(input.value)); continue; }
    setPath(patch, input.name, input.value.trim());
  }
  return patch;
}

async function saveSettings(quiet) {
  settings = await api.saveSettings(collectSettings());
  fillSettingsForm();
  renderWorkspace();
  checkReady();
  if (!quiet) {
    $('#saveStatus').textContent = 'Saved';
    setTimeout(() => { $('#saveStatus').textContent = ''; }, 2500);
  }
}

async function refreshMics() {
  const sel = $('#micSelect');
  try {
    const s = await navigator.mediaDevices.getUserMedia({ audio: true });
    s.getTracks().forEach((t) => t.stop());
  } catch (_) { /* labels stay generic */ }
  const devices = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
  const chosen = settings.audio.micDeviceId;
  sel.textContent = '';
  sel.append(el('option', { value: '' }, 'System default'));
  for (const d of devices) {
    if (d.deviceId === 'default' || d.deviceId === 'communications') continue;
    sel.append(el('option', { value: d.deviceId }, d.label || 'Microphone'));
  }
  sel.value = devices.some((d) => d.deviceId === chosen) ? chosen : '';
}

function checkReady() {
  if (!hasAnyKey()) {
    banner('Paste an AI key in Settings to get started.', 'warn', { label: 'Open settings', run: () => showTab('settings') });
  } else if (!$('#banner').classList.contains('error')) {
    $('#banner').classList.add('hidden');
  }
}

/* ---------------- meeting ---------------- */

async function startMeeting() {
  if (!hasAnyKey()) return banner('Paste an AI key in Settings first.', 'warn', { label: 'Open settings', run: () => showTab('settings') });
  const wantsAudio = settings.audio.system || settings.audio.mic;
  if (wantsAudio && !canHear()) {
    return banner('A Claude key can answer but cannot hear. Add an OpenAI, Groq or Gemini key so the meeting can be heard.', 'warn', { label: 'Open settings', run: () => showTab('settings') });
  }
  const buttons = [$('#startBtn'), $('#startBtn2')];
  buttons.forEach((b) => { b.disabled = true; b.textContent = 'Starting...'; });
  try {
    // listener.start() must run inside this click: capturing system audio needs a user gesture.
    const report = wantsAudio ? await listener.start(settings.audio) : { system: 'off', mic: 'off' };
    const r = await api.meetingStart(report);
    if (!r.ok) {
      listener.stop();
      banner(r.error || 'Could not start the meeting', 'error');
    } else if (wantsAudio && report.system !== 'on' && report.mic !== 'on') {
      banner(`Audio could not be captured (${report.systemError || report.micError}). Typed questions and screenshots still work.`, 'error');
    }
  } catch (e) {
    listener.stop();
    banner('Could not start: ' + e.message, 'error');
  } finally {
    buttons.forEach((b) => { b.disabled = false; b.textContent = 'Start meeting'; });
  }
}

/* ---------------- test question ---------------- */

function onCopilotEvent(e) {
  if (e.origin !== 'setup') return;
  const box = $('#testAnswer');
  if (e.type === 'answer-start') {
    testAnswerId = e.id;
    box.className = 'answer-box';
    box.textContent = '';
    box.append(el('div', { class: 'meta' }, `Answered at ${LEVEL_NAMES[settings.level] || LEVEL_NAMES.auto}`));
    box.append(el('span', { class: 'body' }));
  } else if (e.type === 'answer-delta' && e.id === testAnswerId) {
    $('.body', box).textContent += e.delta;
  } else if (e.type === 'answer-end' && e.id === testAnswerId && e.engine) {
    $('.meta', box).textContent += ` by ${e.engine}`;
  } else if (e.type === 'error') {
    box.className = 'answer-box error';
    box.textContent = e.message;
  }
}

/* ---------------- wiring ---------------- */

function bind() {
  $$('.tab-btn').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));
  $('#startBtn').addEventListener('click', startMeeting);
  $('#startBtn2').addEventListener('click', startMeeting);

  $('#resumeBrowse').addEventListener('click', () => addResume(null));
  $('#resumeReplace').addEventListener('click', () => addResume(null));
  $('#resumeRemove').addEventListener('click', async () => {
    if (!confirm('Remove your resume?')) return;
    ws = await api.removeResume();
    renderWorkspace();
  });
  $('#resumeSections').addEventListener('click', () => showSections('resume', ws.resume.name));
  bindDrop($('#resumeDrop'), (paths) => addResume(paths[0]));
  $('#docsBrowse').addEventListener('click', () => addDocs(null));
  bindDrop($('#docsDrop'), addDocs);
  // Stop files dropped outside a drop zone from navigating the window.
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => e.preventDefault());

  $('#levelSelect').addEventListener('change', async (e) => {
    settings = await api.saveSettings({ level: e.target.value });
    renderWorkspace();
  });
  $('#closeSections').addEventListener('click', () => $('#sectionsPanel').classList.add('hidden'));
  $('#testForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const q = $('#testQuestion').value.trim();
    if (!q) return;
    const box = $('#testAnswer');
    box.className = 'answer-box';
    box.textContent = 'Thinking...';
    api.ask(q, 'setup');
  });

  $('#settingsForm').addEventListener('submit', (e) => { e.preventDefault(); saveSettings(false); });
  $('[name="audio.sensitivity"]').addEventListener('input', (e) => { $('#sensValue').textContent = e.target.value; });
  $('#addKey').addEventListener('click', addKey);
  $('#newKey').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addKey(); } });
  $('#testAll').addEventListener('click', async () => { await saveSettings(true); testAll(); });
  $('#refreshMics').addEventListener('click', refreshMics);

  api.on('copilot:event', onCopilotEvent);
  api.on('audio:control', ({ cmd }) => {
    if (cmd === 'stop') listener.stop();
    else if (cmd === 'pause') listener.pause();
    else if (cmd === 'resume') listener.resume();
  });
  api.on('meeting:ended', ({ notesPath }) => {
    listener.stop();
    if (notesPath) banner('Meeting ended. The questions, answers and transcript were saved.', 'info', { label: 'Open notes', run: () => api.openNotes(notesPath) });
  });
}

function renderHotkeys() {
  const t = $('#hotkeyTable');
  t.textContent = '';
  for (const h of info.hotkeys) t.append(el('tr', {}, el('td', {}, el('kbd', {}, h.keys)), el('td', {}, h.label)));
}

(async function init() {
  info = await api.info();
  settings = await api.getSettings();
  ws = await api.getWorkspace();
  fillSettingsForm();
  renderWorkspace();
  renderHotkeys();
  bind();
  checkReady();
  if (settings.audio.mic) refreshMics();
})();
