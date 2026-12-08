'use strict';
/**
 * The meeting brain: speech -> transcript -> question check -> resume + document lookup -> streamed answer.
 * Emits 'event' objects that main.js forwards to the popup and setup windows.
 */
const EventEmitter = require('events');
const crypto = require('crypto');
const { pcm16ToWav } = require('./audio-utils');
const { isLikelyQuestion, isNoise, extractQuestion } = require('./questions');
const { buildPrompt, formatTime } = require('./prompts');

const MAX_PARALLEL_AUTO = 2;
const TRANSCRIPT_WINDOW = 8;

function newId() {
  return crypto.randomBytes(6).toString('hex');
}

class Copilot extends EventEmitter {
  /** ai: the engine layer (ai.js) or a test double with transcribe(), chat() and complete(). */
  constructor({ store, retrieval, ai }) {
    super();
    this.store = store;
    this.retrieval = retrieval;
    this.ai = ai;
    this.session = null;
    this.autoInFlight = 0;
    this.autoQueue = []; // questions heard while answers were still being written
  }

  emitEvent(e) {
    this.emit('event', e);
  }

  /* ---------- session ---------- */

  startSession() {
    this.autoQueue = [];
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
    const settings = this.store.getSettings();
    const glossary = this.retrieval.glossary();
    const terms = glossary.length ? 'Terms: ' + glossary.slice(0, 30).join(', ') + '.' : '';
    // The last thing said gives the speech model context, so sentences that were cut by a
    // pause are recognised correctly ("Tell me about W..." / "...indows services").
    const recent = s.transcript.slice(-2).map((e) => e.text).join(' ').slice(-400);
    let text;
    try {
      text = await this.ai.transcribe(pcm16ToWav(pcm, sampleRate), {
        prompt: [terms, recent].filter(Boolean).join(' '),
        signal: AbortSignal.timeout(20000)
      });
    } catch (e) {
      this.emitEvent({ type: 'error', where: 'Hearing', message: e.message });
      return;
    }
    text = String(text || '').replace(/\s+/g, ' ').trim();
    if (this.session !== s || isNoise(text, { prompt: terms })) return;

    const entry = { id: newId(), source, text, ts: startedAt };
    // Requests can finish out of order, keep the transcript sorted by when speech started.
    let i = s.transcript.length;
    while (i > Math.min(s.bufferStart, s.transcript.length) && s.transcript[i - 1].ts > entry.ts) i--;
    s.transcript.splice(i, 0, entry);
    this.emitEvent({ type: 'transcript', entry });
    this.emitBuffer();

    if (settings.answerMode === 'auto' && isLikelyQuestion(text, { names: [settings.userName] })) {
      // When answers are still being written, the question waits its turn (up to 3 wait) and is
      // answered as soon as one finishes, in the order they were asked.
      if (this.autoInFlight >= MAX_PARALLEL_AUTO) {
        this.autoQueue.push(entry.id);
        if (this.autoQueue.length > 3) this.autoQueue.shift();
        return;
      }
      this.answer({ kind: 'auto', entryId: entry.id });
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

  ask(text, { origin = 'overlay', tag } = {}) {
    const q = String(text || '').trim();
    if (!q) return;
    this.answer({ kind: 'typed', typedQuestion: q, origin, tag });
  }

  /**
   * "Keep only the question": removes earlier discussion from what was heard.
   * Returns a quick local result at once; an AI clean-up follows as a 'trimmed' event.
   */
  trimQuestion(text) {
    const source = String(text || this.bufferEntries().map((e) => e.text).join(' ')).trim();
    const quick = extractQuestion(source);
    if (!source) return { quick: '', id: null };
    const id = newId();
    this.ai.complete({
      systemBlocks: [{ text: 'You clean up live speech to text from meetings and interviews.' }],
      user: 'Transcript:\n' + source.slice(-1500) + '\n\n' +
        'Return only the last question that was asked, as one short, clean question in English. ' +
        'Drop earlier discussion, small talk and filler words. Fix obvious speech recognition mistakes. ' +
        'If there is no question, turn the last request or topic into a short question. Output only the question, nothing else.',
      maxTokens: 80,
      signal: AbortSignal.timeout(8000)
    }).then((refined) => {
      const clean = String(refined || '').replace(/^["'\s]+|["'\s]+$/g, '').split('\n')[0].trim();
      if (clean && clean.length < 300) this.emitEvent({ type: 'trimmed', id, text: clean });
    }).catch(() => { /* the quick result stays */ });
    return { quick, id };
  }

  screenshot({ image, thumb, note = '', origin = 'overlay' }) {
    this.answer({ kind: 'screenshot', typedQuestion: String(note || '').trim(), image, thumb, origin });
  }

  async answer({ kind, typedQuestion = '', image = null, thumb = null, origin = 'overlay', tag, entryId = null }) {
    const s = origin === 'overlay' ? this.session : null;
    const settings = this.store.getSettings();
    // An automatic answer is about the line that was heard as a question, even if more was said since.
    let end = s ? s.transcript.length : 0;
    if (s && entryId) {
      const i = s.transcript.findIndex((e) => e.id === entryId);
      if (i >= 0) end = i + 1;
    }
    const windowSize = kind === 'screenshot' ? 4 : TRANSCRIPT_WINDOW;
    const transcript = s ? s.transcript.slice(Math.max(0, end - windowSize), end) : [];
    const buffered = kind === 'forced' ? this.bufferEntries() : [];
    const focus = buffered.length ? buffered : transcript.slice(-2);

    let heard = '';
    let question;
    if (kind === 'screenshot') question = typedQuestion || 'Screenshot';
    else if (kind === 'typed') question = typedQuestion;
    else {
      heard = kind === 'forced' && buffered.length ? buffered.map((e) => e.text).join(' ') : (focus.length ? focus[focus.length - 1].text : '');
      // Show just the question on the card, not the chat before it ("...okay then what is a pivot table?").
      question = extractQuestion(heard) || heard;
    }
    if (!question) return;

    if (kind === 'auto') {
      if (!s || s.lastAnswered.has(heard)) return;
      s.lastAnswered.add(heard);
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
      this.emitEvent({ type: 'answer-start', id, question, kind, tag, origin, mode: ctx.mode, thumb });
    };
    if (!mayDecline) start();
    if (kind === 'auto') this.autoInFlight++;
    this.emitEvent({ type: 'busy', delta: 1, origin });

    try {
      for await (const delta of this.ai.chat({
        systemBlocks,
        user,
        images: image ? [{ mediaType: 'image/jpeg', data: image }] : [],
        maxTokens: settings.answerLength === 'detailed' ? 800 : 450,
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
      const used = (this.ai.last && this.ai.last[image ? 'vision' : 'chat']) || null;
      this.emitEvent({ type: 'answer-end', id, text, origin, engine: used ? `${used.label} ${used.model}` : '' });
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
      if (kind === 'auto' && this.autoQueue.length && this.session) {
        const waiting = this.autoQueue.shift();
        setImmediate(() => this.answer({ kind: 'auto', entryId: waiting }));
      }
    }
  }
}

module.exports = { Copilot };
