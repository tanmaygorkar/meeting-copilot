'use strict';
/**
 * Chooses the AI service and model for each job, with no setup needed beyond pasting keys.
 *  - Keys are recognised by their prefix.
 *  - Each job (hearing, answering, reading screenshots) tries the best service you have a key for.
 *  - If a model is not available on your account the next one is tried; if a service fails
 *    (bad key, no credit, outage) the next service is tried. Working choices are remembered.
 */
const P = require('./providers');

const ENGINES = {
  openai: {
    label: 'OpenAI',
    detect: (k) => /^sk-(?!ant-)/.test(k),
    baseUrl: 'https://api.openai.com/v1',
    chat: ['gpt-4.1-mini', 'gpt-4o-mini', 'gpt-4.1', 'gpt-4o', 'gpt-5-mini'],
    vision: ['gpt-4.1-mini', 'gpt-4o-mini', 'gpt-4.1', 'gpt-4o'],
    stt: ['gpt-4o-transcribe', 'gpt-4o-mini-transcribe', 'whisper-1']
  },
  groq: {
    label: 'Groq',
    detect: (k) => /^gsk_/.test(k),
    baseUrl: 'https://api.groq.com/openai/v1',
    chat: ['openai/gpt-oss-120b', 'qwen/qwen3.8-27b', 'openai/gpt-oss-20b', 'llama-3.3-70b-versatile'],
    vision: ['qwen/qwen3.8-27b', 'meta-llama/llama-4-scout-17b-16e-instruct', 'meta-llama/llama-4-maverick-17b-128e-instruct'],
    stt: ['whisper-large-v3', 'whisper-large-v3-turbo']
  },
  gemini: {
    label: 'Google Gemini',
    detect: (k) => /^(AIza|AQ\.)/.test(k),
    // Google retires models for new accounts quickly; newer ones first, older ones for older accounts.
    chat: ['gemini-3.5-flash-lite', 'gemini-3.5-flash', 'gemini-2.5-flash'],
    vision: ['gemini-3.5-flash-lite', 'gemini-3.5-flash', 'gemini-2.5-flash'],
    stt: ['gemini-3.5-transcribe', 'gemini-3.5-flash-lite', 'gemini-2.5-flash']
  },
  anthropic: {
    label: 'Anthropic Claude',
    detect: (k) => /^sk-ant-/.test(k),
    chat: ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-haiku-4-5'],
    vision: ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-haiku-4-5'],
    stt: []
  }
};

/* Automatic order, from measured tests (December 2026): Groq starts answering in about half a second,
   Gemini took 5 to 15 seconds. Hearing: most accurate first. Screenshots: strongest reader first. */
const ORDER = {
  stt: ['openai', 'groq', 'gemini'],
  chat: ['groq', 'openai', 'gemini', 'anthropic'],
  vision: ['openai', 'groq', 'gemini', 'anthropic']
};

function detectEngine(key) {
  const k = String(key || '').trim();
  return Object.keys(ENGINES).find((id) => ENGINES[id].detect(k)) || null;
}

const SKIP_MODEL = new Set(['model', 'vision', 'bad_request']); // try the next model of the same service
const ACCOUNT = new Set(['auth', 'quota', 'too_large']); // the key, the plan or the account is the problem, not the model
const COOLDOWN_MS = 10 * 60 * 1000; // a service with an account problem waits at the back of the line this long
// A live answer cannot wait on one slow service: if no words arrive by then, the next service is tried.
const FIRST_WORDS_MS = { chat: 12000, vision: 15000 };
// How long the first service has to start answering before the next one is asked as well.
const HEDGE_MS = { chat: 4000, vision: 6000 };
const STT_ATTEMPT_MS = 10000; // one service may take this long to turn speech into text

/** A signal that fires when the caller gives up or when ms pass, whichever is first. */
function attemptSignal(outer, ms) {
  const c = new AbortController();
  const timer = setTimeout(() => c.abort(new P.ApiError('no answer in time', { kind: 'slow' })), ms);
  const onOuter = () => c.abort(outer.reason);
  if (outer) {
    if (outer.aborted) c.abort(outer.reason);
    else outer.addEventListener('abort', onOuter, { once: true });
  }
  return { signal: c.signal, started: () => clearTimeout(timer), done: () => { clearTimeout(timer); if (outer) outer.removeEventListener('abort', onOuter); } };
}

/* When every listed model is gone (services retire models often), the service's own model list
   is searched for one that fits the job. Higher score is tried first. */
const DISCOVER = {
  openai: {
    chat: { ok: /^(gpt-|o\d)/, no: /audio|realtime|transcribe|tts|search|image|instruct|codex|nano|\d{4}-\d\d-\d\d/, score: (m) => (/mini/.test(m) ? 2 : 0) + (/^gpt-4\.1|^gpt-5/.test(m) ? 1 : 0) },
    stt: { ok: /transcribe|whisper/, no: /diarize|realtime|\d{4}-\d\d-\d\d/, score: (m) => (/^gpt-4o-transcribe$/.test(m) ? 2 : /transcribe/.test(m) ? 1 : 0) }
  },
  groq: {
    chat: { ok: /./, no: /whisper|guard|tts|orpheus|playai|safeguard|compound|distil/, score: (m) => (/120b|70b|maverick|kimi|qwen3-32b/.test(m) ? 2 : 0) + (/gpt-oss|llama|qwen|kimi/.test(m) ? 1 : 0) },
    vision: { ok: /scout|maverick|vision|llama-4|-vl|vl-/i, no: /guard/, score: (m) => (/maverick/.test(m) ? 1 : 0) },
    stt: { ok: /whisper/, no: /distil/, score: (m) => (/turbo/.test(m) ? 0 : 1) }
  },
  gemini: {
    chat: { ok: /^gemini-.*flash/, no: /tts|image|audio|live|embedding|exp|preview-\d\d-\d\d/, score: (m) => (/lite/.test(m) ? 0 : 2) + (parseFloat((m.match(/gemini-(\d+(\.\d+)?)/) || [])[1]) || 0) / 10 },
    stt: { ok: /^gemini-.*flash/, no: /tts|image|live|embedding|exp/, score: (m) => (/lite/.test(m) ? 0 : 2) + (parseFloat((m.match(/gemini-(\d+(\.\d+)?)/) || [])[1]) || 0) / 10 }
  },
  anthropic: { chat: { ok: /^claude-/, no: /^$/, score: (m) => (/haiku/.test(m) ? 2 : /sonnet/.test(m) ? 1 : 0) } }
};
const discoverRule = (engine, job) => (DISCOVER[engine] || {})[job] || (job === 'vision' && engine !== 'groq' ? (DISCOVER[engine] || {}).chat : null);
const RETRY_SAME = new Set(['rate', 'server']); // retry once, then move on

function shortError(engine, model, e) {
  return `${ENGINES[engine].label}${model ? ` (${model})` : ''}: ${String(e.message || e).replace(/^[^:]*:\s*/, '').slice(0, 140)}`;
}

class AI {
  /**
   * store: getSettings({withKeys}) and saveSettings(patch)
   * fetchImpl: fetch implementation
   */
  constructor({ store, fetchImpl = fetch }) {
    this.store = store;
    this.fetchImpl = fetchImpl;
    this.last = {};
    this.down = {}; // `${engine}:${job}` -> { until, reason, key }
    this.lists = {}; // model lists fetched from each service
  }

  /* ---------- services with account problems wait at the back of the line ---------- */

  isDown(engine, job, key) {
    const d = this.down[`${engine}:${job}`];
    return Boolean(d && d.until > Date.now() && d.key === String(key).slice(-8));
  }

  setDown(engine, job, key, reason, ms = COOLDOWN_MS) {
    this.down[`${engine}:${job}`] = { until: Date.now() + ms, reason, key: String(key).slice(-8) };
  }

  /** Model names the service itself offers for this job, best first, skipping ones already tried. */
  async discover(engine, job, key, endpoint, tried) {
    const rule = discoverRule(engine, job);
    if (!rule || engine === 'anthropic') return [];
    const id = `${engine}:${endpoint || ''}:${String(key).slice(-8)}`;
    if (!this.lists[id]) {
      try {
        this.lists[id] = engine === 'gemini'
          ? await P.geminiListModels({ endpoint, apiKey: key, fetchImpl: this.fetchImpl })
          : await P.openaiListModels({ baseUrl: ENGINES[engine].baseUrl, apiKey: key, fetchImpl: this.fetchImpl });
      } catch (_) {
        this.lists[id] = [];
      }
    }
    return this.lists[id]
      .filter((m) => rule.ok.test(m) && !rule.no.test(m) && !tried.has(m))
      .sort((a, b) => rule.score(b) - rule.score(a))
      .slice(0, 4);
  }

  settings() {
    return this.store.getSettings({ withKeys: true });
  }

  /** Services with a key, in the order to try for a job. */
  order(job, s = this.settings()) {
    const chosen = (s.engines || {})[job === 'vision' ? 'answers' : job === 'chat' ? 'answers' : 'stt'];
    let base = ORDER[job].filter((id) => s.keys && s.keys[id] && ENGINES[id][job].length);
    if (chosen && chosen !== 'auto' && base.includes(chosen)) base = [chosen, ...base.filter((x) => x !== chosen)];
    // Services that just failed because of the account are still tried, but last.
    const down = base.filter((id) => this.isDown(id, job, s.keys[id]));
    return [...base.filter((id) => !down.includes(id)), ...down];
  }

  /** Models to try for a service and job: your override, the last one that worked, then defaults. */
  models(engine, job, s = this.settings()) {
    const overrideKey = job === 'stt' ? `${engine}Stt` : engine;
    const list = [(s.models || {})[overrideKey], (s.resolved || {})[`${engine}:${job}`], ...ENGINES[engine][job]];
    return [...new Set(list.filter(Boolean))];
  }

  geminiEndpoints(key, s = this.settings()) {
    const remembered = (s.resolved || {})['gemini:endpoint'];
    const pref = ['studio', 'vertex']; // AI Studio keys (AIza or the newer AQ.) are the common case
    return [...new Set([remembered, ...pref].filter(Boolean))];
  }

  remember(engine, job, model, extra = {}) {
    const s = this.store.getSettings();
    const key = `${engine}:${job}`;
    const patch = {};
    if ((s.resolved || {})[key] !== model) patch[key] = model;
    for (const [k, v] of Object.entries(extra)) if ((s.resolved || {})[k] !== v) patch[k] = v;
    if (Object.keys(patch).length) this.store.saveSettings({ resolved: patch });
    this.last[job] = { engine, model, label: ENGINES[engine].label };
  }

  /* ---------- one attempt against one service and model ---------- */

  async *chatOnce(engine, model, key, { systemBlocks, user, images, maxTokens, signal, endpoint }) {
    const system = systemBlocks.filter((b) => b && b.text && b.text.trim()).map((b) => b.text).join('\n\n');
    const common = { model, user, images, fetchImpl: this.fetchImpl, signal, label: ENGINES[engine].label };
    if (engine === 'anthropic') {
      yield* P.anthropicChat({ ...common, apiKey: key, systemBlocks: systemBlocks.filter((b) => b && b.text && b.text.trim()), maxTokens });
    } else if (engine === 'gemini') {
      yield* P.geminiChat({ ...common, apiKey: key, endpoint, system, maxTokens });
    } else {
      yield* P.openaiChat({ ...common, apiKey: key, baseUrl: ENGINES[engine].baseUrl, system });
    }
  }

  /**
   * Streams an answer. Falls back to other models and services until one starts answering.
   * Yields text pieces. Throws one combined error only if every service fails.
   */
  async *chat({ systemBlocks, user, images = [], maxTokens = 500, signal }) {
    const s = this.settings();
    const job = images.length ? 'vision' : 'chat';
    const engines = this.order(job, s);
    if (!engines.length) {
      throw new P.ApiError(images.length
        ? 'Reading screenshots needs an OpenAI, Gemini, Groq or Claude key. Add one in Settings.'
        : 'Add an AI key in Settings (OpenAI, Gemini, Claude or Groq).', { kind: 'auth' });
    }
    const errors = [];
    const running = [];
    let next = 0;
    const start = () => {
      if (next >= engines.length) return;
      const engine = engines[next++];
      const ctrl = new AbortController();
      const onOuter = () => ctrl.abort(signal.reason);
      if (signal) { if (signal.aborted) ctrl.abort(signal.reason); else signal.addEventListener('abort', onOuter, { once: true }); }
      const gen = this.engineStream(engine, job, { systemBlocks, user, images, maxTokens, signal: ctrl.signal }, s, errors);
      const r = { engine, gen, ctrl, unlink: () => signal && signal.removeEventListener('abort', onOuter) };
      r.next = gen.next().then((v) => ({ r, v }), (e) => ({ r, e }));
      running.push(r);
    };
    const stop = (r) => { r.ctrl.abort(); r.unlink(); r.gen.return().catch(() => {}); };

    // The first service gets a head start. If it has not started answering by then, the next one is
    // asked as well, and whichever starts first gives the answer; the other is cancelled.
    start();
    while (running.length) {
      let timer = null;
      const waits = running.map((r) => r.next);
      if (next < engines.length) waits.push(new Promise((res) => { timer = setTimeout(() => res({ hedge: true }), HEDGE_MS[job]); }));
      const out = await Promise.race(waits);
      clearTimeout(timer);
      if (out.hedge) { start(); continue; }
      const { r, v, e } = out;
      running.splice(running.indexOf(r), 1);
      if (e || v.done) {
        r.unlink();
        if (e && signal && signal.aborted) { running.forEach(stop); throw e; }
        if (!running.length) start(); // lost a candidate: ask the next service now
        continue;
      }
      running.forEach(stop);
      running.length = 0;
      let finished = false;
      try {
        yield v.value;
        for (;;) {
          const n = await r.gen.next();
          if (n.done) break;
          yield n.value;
        }
        finished = true;
      } finally {
        if (!finished) stop(r); // the caller stopped reading: close the connection
        else r.unlink();
      }
      return;
    }
    throw new P.ApiError(`Every AI service failed. ${errors.slice(0, 4).join(' | ')}`, { kind: 'all_failed' });
  }

  /** One service: its endpoints and models in turn. Yields the answer; throws if nothing on it works. */
  async *engineStream(engine, job, { systemBlocks, user, images, maxTokens, signal }, s, errors) {
    const key = s.keys[engine];
    const endpoints = engine === 'gemini' ? this.geminiEndpoints(key, s) : [null];
    let nextEngine = false;
    let accountError = null;
    let lastKind = '';
    for (const endpoint of endpoints) {
      let nextEndpoint = false;
      const tried = new Set();
      const list = this.models(engine, job, s);
      let discovered = false;
      for (let i = 0; i < list.length; i++) {
        const model = list[i];
        tried.add(model);
        let started = false;
        for (let attempt = 0; attempt < 2; attempt++) {
          const att = attemptSignal(signal, FIRST_WORDS_MS[job]);
          try {
            for await (const piece of this.chatOnce(engine, model, key, { systemBlocks, user, images, maxTokens, signal: att.signal, endpoint })) {
              if (!started) att.started();
              started = true;
              yield piece;
            }
            if (!started) throw new P.ApiError(`${ENGINES[engine].label}: empty answer`, { kind: 'server' });
            this.remember(engine, job, model, endpoint ? { 'gemini:endpoint': endpoint } : {});
            delete this.down[`${engine}:${job}`];
            return;
          } catch (err) {
            const slow = !started && att.signal.aborted && !(signal && signal.aborted);
            const e = slow ? new P.ApiError(`${ENGINES[engine].label}: no answer within ${FIRST_WORDS_MS[job] / 1000} s`, { kind: 'slow' }) : err;
            if (started || (signal && signal.aborted)) throw e;
            if (slow) { errors.push(shortError(engine, model, e)); lastKind = 'slow'; nextEngine = true; break; }
            if (RETRY_SAME.has(e.kind) && attempt === 0) { await new Promise((res) => setTimeout(res, 600)); continue; }
            errors.push(shortError(engine, model, e));
            lastKind = e.kind;
            if (SKIP_MODEL.has(e.kind)) break; // next model
            if (engine === 'gemini' && e.kind === 'auth') nextEndpoint = true; // other Gemini endpoint
            else nextEngine = true;
            if (ACCOUNT.has(e.kind)) accountError = e;
            break;
          } finally {
            att.done();
          }
        }
        if (nextEngine || nextEndpoint) break;
        if (i === list.length - 1 && !discovered) {
          discovered = true;
          list.push(...await this.discover(engine, job, key, endpoint, tried));
        }
      }
      if (nextEngine) break;
    }
    // Nothing on this service worked: let the others go first for a while (briefly for a passing glitch).
    this.setDown(engine, job, key, accountError ? accountError.message : lastKind === 'slow' ? 'too slow' : 'no model worked',
      accountError || SKIP_MODEL.has(lastKind) || lastKind === 'slow' ? COOLDOWN_MS : 60 * 1000);
    throw new P.ApiError(`${ENGINES[engine].label} failed`, { kind: 'engine_failed' });
  }

  /** Collects a whole (short) answer. */
  async complete(opts) {
    let text = '';
    for await (const piece of this.chat(opts)) text += piece;
    return text.trim();
  }

  /* ---------- speech to text ---------- */

  async transcribe(wav, { prompt = '', signal } = {}) {
    const s = this.settings();
    const engines = this.order('stt', s);
    if (!engines.length) throw new P.ApiError('Hearing the meeting needs an OpenAI, Groq or Gemini key. Add one in Settings.', { kind: 'auth' });
    const errors = [];
    for (const engine of engines) {
      const key = s.keys[engine];
      const endpoints = engine === 'gemini' ? this.geminiEndpoints(key, s) : [null];
      let nextEngine = false;
      let accountError = null;
      let lastKind = '';
      for (const endpoint of endpoints) {
        const tried = new Set();
        const list = this.models(engine, 'stt', s);
        let discovered = false;
        for (let i = 0; i < list.length; i++) {
          const model = list[i];
          tried.add(model);
          let retried = false;
          try {
            let text;
            for (;;) {
              const att = attemptSignal(signal, STT_ATTEMPT_MS);
              try {
                text = engine === 'gemini'
                  ? await P.geminiTranscribe({ endpoint, apiKey: key, model, wav, language: s.language, prompt, fetchImpl: this.fetchImpl, signal: att.signal })
                  : await P.openaiTranscribe({ baseUrl: ENGINES[engine].baseUrl, apiKey: key, model, language: s.language, prompt, wav, fetchImpl: this.fetchImpl, signal: att.signal, label: ENGINES[engine].label });
                break;
              } catch (err) {
                const slow = att.signal.aborted && !(signal && signal.aborted);
                const e = slow ? new P.ApiError(`${ENGINES[engine].label}: no text within ${STT_ATTEMPT_MS / 1000} s`, { kind: 'slow' }) : err;
                if (!slow && !retried && RETRY_SAME.has(e.kind) && !(signal && signal.aborted)) { retried = true; await new Promise((r) => setTimeout(r, 500)); continue; }
                throw e;
              } finally {
                att.done();
              }
            }
            this.remember(engine, 'stt', model, endpoint ? { 'gemini:endpoint': endpoint } : {});
            delete this.down[`${engine}:stt`];
            return text;
          } catch (e) {
            if (signal && signal.aborted) throw e;
            errors.push(shortError(engine, model, e));
            lastKind = e.kind;
            if (SKIP_MODEL.has(e.kind)) {
              if (i === list.length - 1 && !discovered) {
                discovered = true;
                list.push(...await this.discover(engine, 'stt', key, endpoint, tried));
              }
              continue;
            }
            if (ACCOUNT.has(e.kind)) accountError = e;
            if (!(engine === 'gemini' && e.kind === 'auth')) nextEngine = true;
            break;
          }
        }
        if (nextEngine) break;
      }
      this.setDown(engine, 'stt', key, accountError ? accountError.message : lastKind === 'slow' ? 'too slow' : 'no model worked',
        accountError || SKIP_MODEL.has(lastKind) || lastKind === 'slow' ? COOLDOWN_MS : 60 * 1000);
    }
    throw new P.ApiError(`Speech to text failed. ${errors.slice(0, 4).join(' | ')}`, { kind: 'all_failed' });
  }

  /* ---------- checking every key (Settings > Test all) ---------- */

  async testEngines({ wav } = {}) {
    const s = this.settings();
    const one = async (engine) => {
      const key = s.keys && s.keys[engine];
      const row = { engine, label: ENGINES[engine].label, hasKey: Boolean(key) };
      if (!key) return row;
      const only = { ...s, keys: { [engine]: key }, engines: { stt: engine, answers: engine } };
      const solo = new AI({ store: { getSettings: () => only, saveSettings: (p) => this.store.saveSettings(p) }, fetchImpl: this.fetchImpl });
      const t0 = Date.now();
      try {
        const text = await solo.complete({
          systemBlocks: [{ text: 'Reply with the single word OK.' }],
          user: 'Reply with OK.',
          maxTokens: 20,
          signal: AbortSignal.timeout(30000)
        });
        row.answers = { ok: true, model: solo.last.chat && solo.last.chat.model, ms: Date.now() - t0, text };
      } catch (e) {
        row.answers = { ok: false, error: e.message };
      }
      if (ENGINES[engine].stt.length && wav) {
        const t1 = Date.now();
        try {
          await solo.transcribe(wav, { signal: AbortSignal.timeout(30000) });
          row.stt = { ok: true, model: solo.last.stt && solo.last.stt.model, ms: Date.now() - t1 };
        } catch (e) {
          row.stt = { ok: false, error: e.message };
        }
      }
      return row;
    };
    return Promise.all(Object.keys(ENGINES).map(one));
  }
}

module.exports = { AI, ENGINES, ORDER, FIRST_WORDS_MS, HEDGE_MS, detectEngine };
