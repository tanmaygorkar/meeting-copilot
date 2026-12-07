'use strict';
/**
 * The meeting brain: speech -> transcript -> question check -> resume + document lookup -> streamed answer.
 * Emits 'event' objects that main.js forwards to the popup and setup windows.
 */
const EventEmitter = require('events');
const crypto = require('crypto');
const { pcm16ToWav } = require('./audio-utils');
const { isLikelyQuestion, isNoise } = require('./questions');
const { buildPrompt, formatTime } = require('./prompts');
const providers = require('./providers');

const MAX_PARALLEL_AUTO = 2;
const TRANSCRIPT_WINDOW = 8;

function newId() {
  return crypto.randomBytes(6).toString('hex');
}

class Copilot extends EventEmitter {
  constructor({ store, retrieval, fetchImpl = fetch, providerImpl = providers }) {
    super();
    this.store = store;
    this.retrieval = retrieval;
    this.fetchImpl = fetchImpl;
    this.providers = providerImpl;
    this.session = null;
    this.autoInFlight = 0;
    this.pendingAuto = false;
  }

  emitEvent(e) {
    this.emit('event', e);
  }

  /* ---------- session ---------- */

  startSession() {
    this.session = {
      id: newId(),
      startedAt: Date.now(),
      transcript: [],
      answers: [],
      lastAnswered: new Set(),
      bufferStart: 0
    };
    this.retrieval.get(); // warm the index so the first answer is fast
    return this.session;
  }

  endSession() {
    const s = this.session;
    this.session = null;
    if (!s) return null;
    if (!s.transcript.length && !s.answers.length) return null;
    return this.store.saveSessionNotes(s, this.renderNotes(s));
  }

  renderNotes(s) {
    const date = new Date(s.startedAt);
    const lines = [
      '# Meeting notes',
      '',
      `Date: ${date.toLocaleDateString()} ${date.toLocaleTimeString()}`,
      `Duration: ${Math.max(1, Math.round((Date.now() - s.startedAt) / 60000))} min`,
      ''
    ];
    if (s.answers.length) {
      lines.push('## Questions and answers', '');
      for (const a of s.answers) lines.push(`### [${formatTime(a.ts)}] ${a.question}`, '', a.answer, '');
    }
    if (s.transcript.length) {
      lines.push('## Transcript', '');
      for (const e of s.transcript) lines.push(`[${formatTime(e.ts)}] ${e.source === 'mic' ? 'Mic' : 'Meeting'}: ${e.text}`);
    }
    return lines.join('\n') + '\n';
  }

  /* ---------- live buffer: what was heard since the last answer or clear ---------- */

  bufferEntries() {
    const s = this.session;
    return s ? s.transcript.slice(s.bufferStart) : [];
  }

  emitBuffer() {
    this.emitEvent({ type: 'buffer', text: this.bufferEntries().map((e) => e.text).join(' ') });
  }

  clearBuffer() {
    if (!this.session) return;
    this.session.bufferStart = this.session.transcript.length;
    this.emitBuffer();
  }

  /* ---------- speech ---------- */

  async handleUtterance({ source = 'meeting', pcm, sampleRate = 16000, startedAt = Date.now() }) {
    const s = this.session;
    if (!s) return;
    const settings = this.store.getSettings({ withKeys: true });
    const glossary = this.retrieval.glossary();
    const prompt = glossary.length ? 'Terms: ' + glossary.join(', ') + '.' : '';
    let text;
    try {
      text = await this.providers.transcribe(settings.stt, pcm16ToWav(pcm, sampleRate), {
        prompt,
        keyterms: glossary,
        fetchImpl: this.fetchImpl,
        signal: AbortSignal.timeout(20000)
      });
    } catch (e) {
      this.emitEvent({ type: 'error', where: 'Speech to text', message: e.message });
      return;
    }
    text = String(text || '').replace(/\s+/g, ' ').trim();
    if (this.session !== s || isNoise(text, { prompt })) return;

    const entry = { id: newId(), source, text, ts: startedAt };
    // Requests can finish out of order, keep the transcript sorted by when speech started.
    let i = s.transcript.length;
    while (i > Math.min(s.bufferStart, s.transcript.length) && s.transcript[i - 1].ts > entry.ts) i--;
    s.transcript.splice(i, 0, entry);
    this.emitEvent({ type: 'transcript', entry });
    this.emitBuffer();

    if (settings.answerMode === 'auto' && isLikelyQuestion(text, { names: [settings.userName] })) {
      // When answers are still streaming, remember that a newer question is waiting and
      // answer it (using the latest transcript) as soon as one finishes. Nothing is dropped.
      if (this.autoInFlight >= MAX_PARALLEL_AUTO) { this.pendingAuto = true; return; }
      this.answer({ kind: 'auto' });
    }
  }

  /* ---------- answers ---------- */

  answerNow() {
    if (!this.session) return;
    if (!this.session.transcript.length) {
      this.emitEvent({ type: 'status', message: 'Nothing heard yet' });
      return;
    }
    this.answer({ kind: 'forced' });
  }

  ask(text, { origin = 'overlay' } = {}) {
    const q = String(text || '').trim();
    if (!q) return;
    this.answer({ kind: 'typed', typedQuestion: q, origin });
  }

  screenshot({ image, thumb, note = '', origin = 'overlay' }) {
    this.answer({ kind: 'screenshot', typedQuestion: String(note || '').trim(), image, thumb, origin });
  }

  async answer({ kind, typedQuestion = '', image = null, thumb = null, origin = 'overlay' }) {
    const s = origin === 'overlay' ? this.session : null;
    const settings = this.store.getSettings({ withKeys: true });
    const transcript = s ? s.transcript.slice(-TRANSCRIPT_WINDOW) : [];
    const buffered = kind === 'forced' ? this.bufferEntries() : [];
    const focus = buffered.length ? buffered : transcript.slice(-2);

    let question;
    if (kind === 'screenshot') question = typedQuestion || 'Screenshot';
    else if (kind === 'typed') question = typedQuestion;
    else question = kind === 'forced' && buffered.length ? buffered.map((e) => e.text).join(' ') : (focus.length ? focus[focus.length - 1].text : '');
    if (!question) return;

    if (kind === 'auto') {
      if (!s || s.lastAnswered.has(question)) return;
      s.lastAnswered.add(question);
    }

    // Questions are often split across two utterances ("about callbacks..." / "what's the retry limit?").
    const query = typedQuestion || focus.map((e) => e.text).join(' ');
    const ctx = this.retrieval.buildContext(query, {
      contextMode: settings.contextMode,
      fullDocCharLimit: settings.fullDocCharLimit
    });
    const { systemBlocks, user } = buildPrompt({
      ctx,
      transcript,
      kind,
      typedQuestion,
      userName: settings.userName,
      level: settings.level,
      answerLength: settings.answerLength
    });

    const id = newId();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 45000);
    const mayDecline = kind === 'auto';
    let started = false;
    let buf = '';
    const start = () => {
      started = true;
      if (s) { s.bufferStart = s.transcript.length; this.emitBuffer(); }
      this.emitEvent({ type: 'answer-start', id, question, kind, origin, mode: ctx.mode, thumb });
    };
    if (!mayDecline) start();
    if (kind === 'auto') this.autoInFlight++;
    this.emitEvent({ type: 'busy', delta: 1, origin });

    try {
      for await (const delta of this.providers.streamChat(settings.llm, {
        systemBlocks,
        user,
        images: image ? [{ mediaType: 'image/jpeg', data: image }] : [],
        maxTokens: settings.answerLength === 'detailed' ? 800 : 450,
        fetchImpl: this.fetchImpl,
        signal: controller.signal
      })) {
        buf += delta;
        if (!started) {
          const head = buf.trimStart();
          if (head.startsWith('NO_ANSWER')) { controller.abort(); return; }
          if ('NO_ANSWER'.startsWith(head)) continue; // could still become NO_ANSWER
          start();
          this.emitEvent({ type: 'answer-delta', id, delta: head, origin });
          continue;
        }
        this.emitEvent({ type: 'answer-delta', id, delta, origin });
      }
      const text = buf.trim();
      if (!started) {
        if (!text || text.startsWith('NO_ANSWER')) return;
        start();
        this.emitEvent({ type: 'answer-delta', id, delta: text, origin });
      }
      this.emitEvent({ type: 'answer-end', id, text, origin });
      if (s && this.session === s) s.answers.push({ question, answer: text, ts: Date.now(), kind });
    } catch (e) {
      if (controller.signal.aborted && !started) return;
      const message = controller.signal.aborted ? 'Answer timed out' : e.message;
      if (started) this.emitEvent({ type: 'answer-end', id, text: buf.trim(), origin, error: message });
      this.emitEvent({ type: 'error', where: 'Answer', message, origin });
    } finally {
      clearTimeout(timer);
      if (kind === 'auto') this.autoInFlight--;
      this.emitEvent({ type: 'busy', delta: -1, origin });
      if (kind === 'auto' && this.pendingAuto && this.session) {
        this.pendingAuto = false;
        setImmediate(() => this.answer({ kind: 'auto' }));
      }
    }
  }
}

module.exports = { Copilot };
