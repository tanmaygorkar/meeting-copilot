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
    chat: ['llama-3.3-70b-versatile', 'openai/gpt-oss-120b', 'llama-3.1-8b-instant'],
    vision: ['meta-llama/llama-4-scout-17b-16e-instruct', 'meta-llama/llama-4-maverick-17b-128e-instruct'],
    stt: ['whisper-large-v3', 'whisper-large-v3-turbo']
  },
  gemini: {
    label: 'Google Gemini',
    detect: (k) => /^(AIza|AQ\.)/.test(k),
    chat: ['gemini-2.5-flash', 'gemini-flash-latest', 'gemini-2.0-flash', 'gemini-2.5-flash-lite'],
    vision: ['gemini-2.5-flash', 'gemini-flash-latest', 'gemini-2.0-flash'],
    stt: ['gemini-2.5-flash', 'gemini-flash-latest', 'gemini-2.0-flash']
  },
  anthropic: {
    label: 'Anthropic Claude',
    detect: (k) => /^sk-ant-/.test(k),
    chat: ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-haiku-4-5'],
    vision: ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-haiku-4-5'],
    stt: []
  }
};

/* Automatic order. Hearing: best accuracy first. Answers: fast and accurate first. */
const ORDER = {
  stt: ['openai', 'groq', 'gemini'],
  chat: ['openai', 'gemini', 'anthropic', 'groq'],
  vision: ['openai', 'gemini', 'anthropic', 'groq']
};

function detectEngine(key) {
  const k = String(key || '').trim();
  return Object.keys(ENGINES).find((id) => ENGINES[id].detect(k)) || null;
}

const SKIP_MODEL = new Set(['model', 'vision', 'bad_request']); // try the next model of the same service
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
  }

  settings() {
    return this.store.getSettings({ withKeys: true });
  }

  /** Services with a key, in the order to try for a job. */
  order(job, s = this.settings()) {
    const chosen = (s.engines || {})[job === 'vision' ? 'answers' : job === 'chat' ? 'answers' : 'stt'];
    const base = ORDER[job].filter((id) => s.keys && s.keys[id] && ENGINES[id][job].length);
    if (chosen && chosen !== 'auto' && base.includes(chosen)) return [chosen, ...base.filter((x) => x !== chosen)];
    return base;
  }

  /** Models to try for a service and job: your override, the last one that worked, then defaults. */
  models(engine, job, s = this.settings()) {
    const overrideKey = job === 'stt' ? `${engine}Stt` : engine;
    const list = [(s.models || {})[overrideKey], (s.resolved || {})[`${engine}:${job}`], ...ENGINES[engine][job]];
    return [...new Set(list.filter(Boolean))];
  }

  geminiEndpoints(key, s = this.settings()) {
    const remembered = (s.resolved || {})['gemini:endpoint'];
    const pref = /^AQ\./.test(key) ? ['vertex', 'studio'] : ['studio', 'vertex'];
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
        ? 'Reading screenshots needs an OpenAI, Gemini or Claude key. Add one in Settings.'
        : 'Add an AI key in Settings (OpenAI, Gemini, Claude or Groq).', { kind: 'auth' });
    }
    const errors = [];
    for (const engine of engines) {
      const key = s.keys[engine];
      const endpoints = engine === 'gemini' ? this.geminiEndpoints(key, s) : [null];
      let nextEngine = false;
      for (const endpoint of endpoints) {
        let nextEndpoint = false;
        for (const model of this.models(engine, job, s)) {
          let started = false;
          for (let attempt = 0; attempt < 2; attempt++) {
            try {
              for await (const piece of this.chatOnce(engine, model, key, { systemBlocks, user, images, maxTokens, signal, endpoint })) {
                started = true;
                yield piece;
              }
              if (!started) throw new P.ApiError(`${ENGINES[engine].label}: empty answer`, { kind: 'server' });
              this.remember(engine, job, model, endpoint ? { 'gemini:endpoint': endpoint } : {});
              return;
            } catch (e) {
              if (started || (signal && signal.aborted)) throw e;
              if (RETRY_SAME.has(e.kind) && attempt === 0) { await new Promise((r) => setTimeout(r, 600)); continue; }
              errors.push(shortError(engine, model, e));
              if (SKIP_MODEL.has(e.kind)) break; // next model
              if (engine === 'gemini' && e.kind === 'auth') nextEndpoint = true; // other Gemini endpoint
              else nextEngine = true;
              break;
            }
          }
          if (nextEngine || nextEndpoint) break;
        }
        if (nextEngine) break;
      }
    }
    throw new P.ApiError(`Every AI service failed. ${errors.slice(0, 4).join(' | ')}`, { kind: 'all_failed' });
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
      for (const endpoint of endpoints) {
        let nextEndpoint = false;
        for (const model of this.models(engine, 'stt', s)) {
          try {
            const text = engine === 'gemini'
              ? await P.geminiTranscribe({ endpoint, apiKey: key, model, wav, language: s.language, prompt, fetchImpl: this.fetchImpl, signal })
              : await P.openaiTranscribe({ baseUrl: ENGINES[engine].baseUrl, apiKey: key, model, language: s.language, prompt, wav, fetchImpl: this.fetchImpl, signal, label: ENGINES[engine].label });
            this.remember(engine, 'stt', model, endpoint ? { 'gemini:endpoint': endpoint } : {});
            return text;
          } catch (e) {
            if (signal && signal.aborted) throw e;
            errors.push(shortError(engine, model, e));
            if (SKIP_MODEL.has(e.kind)) continue;
            if (engine === 'gemini' && e.kind === 'auth') nextEndpoint = true;
            else nextEngine = true;
            break;
          }
        }
        if (nextEngine) break;
        // otherwise (all models refused or this Gemini endpoint refused the key) try the other endpoint
        void nextEndpoint;
      }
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

module.exports = { AI, ENGINES, ORDER, detectEngine };
