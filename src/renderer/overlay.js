'use strict';
/* global api */ // provided by the preload script
const $ = (s, el = document) => el.querySelector(s);

const MAX_ANSWERS = 50;
const KIND_TAG = { auto: 'Heard', forced: 'Heard', typed: 'Typed', screenshot: 'Screenshot' };
const answers = []; // { id, question, kind, thumb, text, done, error }
const speaking = {};
let current = -1;
let busy = 0;
let status = { audio: {} };
let toastTimer = null;
let liveEdited = false;
const earlyTrim = {};
let trimState = null; // set after the backspace button keeps only the question

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}

function toast(message, kind = 'error', ms = 7000) {
  const t = $('#toast');
  t.className = 'toast ' + kind;
  t.textContent = message;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), ms);
}

/* ---------------- header and live bar ---------------- */

function isListening() {
  const a = status.audio || {};
  return a.system === 'on' || a.mic === 'on';
}

function renderHeader() {
  const listen = $('#listenBtn');
  const isSpeaking = Object.values(speaking).some(Boolean);
  listen.className = 'tile listen ' + (!isListening() ? 'off' : status.paused ? 'paused' : 'active');
  if (isSpeaking && isListening() && !status.paused) listen.classList.add('speaking');
  $('#expandBtn').classList.toggle('speaking', isSpeaking && !status.paused);
  $('#ctBtn').classList.toggle('on', Boolean(status.clickThrough));

  const line = $('#statusLine');
  line.classList.toggle('thinking', busy > 0);
  if (busy > 0) line.textContent = 'Thinking...';
  else if (!isListening()) line.textContent = 'Not listening';
  else if (status.paused) line.textContent = 'Paused';
  else line.textContent = 'Listening';

  const a = status.audio || {};
  const src = a.system === 'on' && a.mic === 'on' ? 'system audio and mic' : a.mic === 'on' ? 'microphone' : 'system audio';
  $('#liveInput').placeholder = !isListening()
    ? 'Not listening. Type your question in the box below'
    : status.paused ? 'Listening paused' : `Listening to ${src}...`;
}

function sendLive() {
  const v = $('#liveInput').value.trim();
  if (liveEdited && v) {
    api.ask(v, 'overlay', 'Heard');
    api.clearBuffer();
    $('#liveInput').value = '';
  } else {
    api.answerNow();
  }
  liveEdited = false;
  trimState = null;
}

function clearLive() {
  api.clearBuffer();
  $('#liveInput').value = '';
  liveEdited = false;
  trimState = null;
}

/**
 * Backspace button: the first press keeps only the latest question (earlier discussion is removed),
 * a second press clears everything.
 */
async function trimLive() {
  const input = $('#liveInput');
  const v = input.value.trim();
  if (!v || (trimState && input.value === trimState.shown)) { clearLive(); return; }
  const r = await api.trim(v);
  if (!r || !r.quick) { clearLive(); return; }
  const early = earlyTrim[r.id];
  input.value = early || r.quick;
  liveEdited = true;
  trimState = { id: r.id, shown: input.value };
  for (const k of Object.keys(earlyTrim)) delete earlyTrim[k];
  toast('Kept only the question. Press send to answer, or the button again to clear.', 'info', 2500);
}

/* ---------------- answers ---------------- */

/** Formats the model's plain text answer. Always textContent, never HTML. */
function renderFormatted(body, text) {
  body.className = 'a';
  body.textContent = '';
  const lines = text.split('\n').map((s) => s.trim()).filter(Boolean);
  lines.forEach((line, i) => {
    let node;
    if (/^source:/i.test(line)) node = el('div', 'source', line.replace(/^source:\s*/i, ''));
    else if (/^[•*-]\s+/.test(line)) node = el('div', 'bullet', line.replace(/^[•*-]\s+/, ''));
    else if (i === 0) node = el('div', /^not in your resume/i.test(line) ? 'lead warn' : 'lead', line);
    else node = el('div', 'para', line);
    body.append(node);
  });
}

function render() {
  const has = answers.length > 0;
  $('#emptyState').classList.toggle('hidden', has);
  $('#card').classList.toggle('hidden', !has);
  $('#navCount').textContent = has ? `${current + 1} / ${answers.length}` : '0 / 0';
  $('#prevBtn').disabled = current <= 0;
  $('#nextBtn').disabled = current >= answers.length - 1;
  if (!has) return;
  const a = answers[current];
  $('#qTag').textContent = a.tag || KIND_TAG[a.kind] || 'Q';
  $('#qText').textContent = a.question;
  const thumb = $('#qThumb');
  thumb.classList.toggle('hidden', !a.thumb);
  if (a.thumb) thumb.src = a.thumb;
  else thumb.removeAttribute('src');
  const body = $('#aBody');
  if (a.done) renderFormatted(body, a.text);
  else {
    body.className = 'a streaming';
    body.textContent = a.text;
  }
  if (a.error) body.append(el('div', 'err', a.error));
  if (a.done && a.engine) body.append(el('div', 'engine', a.engine));
}

function go(delta) {
  if (!answers.length) return;
  current = Math.max(0, Math.min(answers.length - 1, current + delta));
  render();
  $('#answerView').scrollTop = 0;
}

function onEvent(e) {
  switch (e.type) {
    case 'buffer':
      if (!liveEdited) $('#liveInput').value = e.text;
      break;
    case 'trimmed': {
      // The AI clean-up of "keep only the question" arrived; use it if nothing was typed meanwhile.
      const input = $('#liveInput');
      if (trimState && trimState.id === e.id && input.value === trimState.shown) {
        input.value = e.text;
        trimState.shown = e.text;
      } else if (!trimState || trimState.id !== e.id) {
        earlyTrim[e.id] = e.text; // arrived before the quick result was shown
      }
      break;
    }
    case 'vad':
      speaking[e.source] = e.speaking;
      renderHeader();
      break;
    case 'busy':
      busy = Math.max(0, busy + e.delta);
      renderHeader();
      break;
    case 'answer-start':
      answers.push({ id: e.id, question: e.question, kind: e.kind, tag: e.tag, thumb: e.thumb, text: '', done: false });
      while (answers.length > MAX_ANSWERS) answers.shift();
      current = answers.length - 1;
      render();
      $('#answerView').scrollTop = 0;
      break;
    case 'answer-delta': {
      const i = answers.findIndex((a) => a.id === e.id);
      if (i < 0) break;
      answers[i].text += e.delta;
      if (i === current) $('#aBody').textContent = answers[i].text;
      break;
    }
    case 'answer-end': {
      const i = answers.findIndex((a) => a.id === e.id);
      if (i < 0) break;
      Object.assign(answers[i], { text: e.text || answers[i].text, done: true, error: e.error, engine: e.engine });
      if (i === current) render();
      break;
    }
    case 'status':
      if (e.message) toast(e.message, 'info', 3000);
      break;
    case 'error':
      toast(`${e.where ? e.where + ': ' : ''}${e.message}`);
      break;
    default:
      break;
  }
}

function renderFeatures(hotkeys) {
  const keyFor = (label) => (hotkeys.find((h) => h.label.toLowerCase().startsWith(label)) || {}).keys || '';
  const rows = [
    ['Listening', 'Hears the meeting and answers questions on its own. The green headphones button pauses it.', keyFor('pause')],
    ['Answer now', 'Answers what is in the top bar right away. You can edit the text first.', keyFor('answer')],
    ['Keep only the question', 'The backspace button removes earlier discussion and keeps the latest question. Press it again to clear.', keyFor('keep')],
    ['Screenshot', 'Captures your screen and answers what is on it. Type in the box first to say what you need.', keyFor('screenshot')],
    ['Type', 'Ask anything yourself in the second box.', keyFor('type')],
    ['Answers', 'Arrows move between earlier answers.', `${keyFor('previous')} / PageDown`.replace(/^ \/ PageDown$/, '')],
    ['Collapse', 'Shrinks the popup into a small floating button. Click it to expand.', keyFor('collapse')],
    ['Hide', 'Hides the popup completely.', keyFor('hide')],
    ['Transparency', 'Makes the popup see-through.', keyFor('change transparency')],
    ['Click-through', 'Clicks go to the window behind the popup.', keyFor('click')]
  ];
  const body = $('#featureRows');
  body.textContent = '';
  for (const [c, d, k] of rows) {
    const tr = el('tr');
    tr.append(el('td', '', c), el('td', '', d), el('td', '', k || ''));
    body.append(tr);
  }
}

/* ---------------- wiring ---------------- */

function setFont(px) {
  document.documentElement.style.setProperty('--fs', Math.max(11, Math.min(24, px || 15)) + 'px');
}

$('#listenBtn').addEventListener('click', () => { if (isListening()) api.togglePause(); });
$('#collapseBtn').addEventListener('click', () => api.toggleCollapse());
$('#expandBtn').addEventListener('click', () => api.toggleCollapse());
$('#opacityBtn').addEventListener('click', () => api.cycleOpacity());
$('#ctBtn').addEventListener('click', () => api.toggleClickThrough());
$('#hideBtn').addEventListener('click', () => api.hideOverlay());
$('#endBtn').addEventListener('click', () => api.meetingEnd());
$('#prevBtn').addEventListener('click', () => go(-1));
$('#nextBtn').addEventListener('click', () => go(1));

$('#shotBtn').addEventListener('click', () => {
  const note = $('#askInput').value.trim();
  $('#askInput').value = '';
  api.screenshot(note);
});

$('#liveSend').addEventListener('click', sendLive);
$('#liveClear').addEventListener('click', trimLive);
$('#liveInput').addEventListener('input', (e) => { liveEdited = e.target.value.trim().length > 0; trimState = null; });
$('#liveInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') sendLive();
  if (e.key === 'Escape') e.target.blur();
});

const sendAsk = () => {
  const q = $('#askInput').value.trim();
  if (!q) return;
  api.ask(q, 'overlay');
  $('#askInput').value = '';
};
$('#askSend').addEventListener('click', sendAsk);
$('#askClear').addEventListener('click', () => { $('#askInput').value = ''; });
$('#askInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') sendAsk();
  if (e.key === 'Escape') { e.target.value = ''; e.target.blur(); }
});

api.on('copilot:event', onEvent);
api.on('overlay:status', (s) => {
  status = s;
  renderHeader();
  if (s.message) toast(s.message, 'info', 3500);
});
api.on('overlay:nav', (d) => go(d));
api.on('overlay:trim', () => trimLive());
api.on('overlay:focusAsk', () => $('#askInput').focus());
api.on('overlay:collapsed', (collapsed) => {
  $('#full').classList.toggle('hidden', collapsed);
  $('#bubble').classList.toggle('hidden', !collapsed);
});
api.on('settings:changed', (s) => setFont(s.overlay.fontSize));
api.on('meeting:started', (m) => {
  answers.length = 0;
  current = -1;
  busy = 0;
  liveEdited = false;
  $('#liveInput').value = '';
  $('#askInput').value = '';
  renderFeatures(m.hotkeys || []);
  render();
  const missing = [!m.hasResume ? 'resume' : '', !m.docCount ? 'documents' : ''].filter(Boolean);
  if (missing.length) toast(`No ${missing.join(' or ')} added. Answers will use general knowledge.`, 'info', 5000);
  if (m.answerMode === 'manual') toast('Automatic answers are off. Use the send button or the shortcut.', 'info', 5000);
});

api.getSettings().then((s) => setFont(s.overlay.fontSize));
renderHeader();
render();
