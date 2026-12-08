'use strict';
/**
 * Local storage for settings, the resume, documents and meeting notes.
 * Everything stays on this computer. API keys are encrypted with the OS keychain
 * (Windows DPAPI / macOS Keychain) when available.
 */
const fs = require('fs');
const path = require('path');
const { detectEngine } = require('./ai');

const ENGINE_IDS = ['openai', 'groq', 'gemini', 'anthropic'];

const DEFAULT_SETTINGS = {
  userName: '',
  level: 'auto',
  answerLength: 'short',
  // One key per AI service (stored encrypted). Engines and models are chosen automatically.
  keys: { openai: '', groq: '', gemini: '', anthropic: '' },
  engines: { stt: 'auto', answers: 'auto' },
  models: { openai: '', openaiStt: '', groq: '', groqStt: '', gemini: '', geminiStt: '', anthropic: '' },
  resolved: {},
  language: 'en',
  audio: { system: true, mic: false, micDeviceId: '', sensitivity: 5 },
  answerMode: 'auto',
  contextMode: 'auto',
  fullDocCharLimit: 80000,
  stealth: true,
  overlay: { opacity: 0.94, fontSize: 15, bounds: null }
};

function deepMerge(base, patch) {
  const out = Array.isArray(base) ? base.slice() : { ...base };
  for (const [k, v] of Object.entries(patch || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && base && typeof base[k] === 'object' && base[k] !== null) {
      out[k] = deepMerge(base[k], v);
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

class Store {
  constructor(dir, { safeStorage } = {}) {
    this.dir = dir;
    this.safe = safeStorage;
    this.docsDir = path.join(dir, 'documents');
    this.sessionsDir = path.join(dir, 'meeting-notes');
    for (const d of [dir, this.docsDir, this.sessionsDir]) fs.mkdirSync(d, { recursive: true });
    this.settingsFile = path.join(dir, 'settings.json');
    this.workspaceFile = path.join(dir, 'workspace.json');
    this._settings = deepMerge(DEFAULT_SETTINGS, this._read(this.settingsFile, {}));
    this._ws = { resume: null, docs: [], ...this._read(this.workspaceFile, {}) };
    this._migrateOldKeys();
  }

  /** Version 1.0 stored one key for "speech to text" and one for "answers". Sort them by service. */
  _migrateOldKeys() {
    const s = this._settings;
    let changed = false;
    for (const old of ['stt', 'llm']) {
      const stored = s[old] && s[old].apiKey;
      if (!stored) continue;
      const plain = this._decrypt(stored);
      const engine = detectEngine(plain);
      if (engine && !s.keys[engine]) s.keys[engine] = this._encrypt(plain);
      if (old === 'stt' && s[old].language) s.language = s[old].language;
      delete s[old];
      changed = true;
    }
    if (changed) this._write(this.settingsFile, s);
  }

  _read(file, fallback) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return fallback; }
  }

  _write(file, data) {
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, file);
  }

  /* ---------- API key protection ---------- */

  _encrypt(plain) {
    if (!plain) return '';
    if (this.safe && this.safe.isEncryptionAvailable()) {
      return 'enc:' + this.safe.encryptString(plain).toString('base64');
    }
    return 'b64:' + Buffer.from(plain, 'utf8').toString('base64');
  }

  _decrypt(stored) {
    if (!stored) return '';
    try {
      if (stored.startsWith('enc:') && this.safe) return this.safe.decryptString(Buffer.from(stored.slice(4), 'base64'));
      if (stored.startsWith('b64:')) return Buffer.from(stored.slice(4), 'base64').toString('utf8');
    } catch (_) { /* key unreadable, treat as missing */ }
    return '';
  }

  /* ---------- settings ---------- */

  /** Keys are only returned when asked for (main process). The windows get keyStatus instead. */
  getSettings({ withKeys = false } = {}) {
    const s = JSON.parse(JSON.stringify(this._settings));
    s.keyStatus = {};
    for (const id of ENGINE_IDS) {
      s.keyStatus[id] = Boolean(s.keys[id]);
      s.keys[id] = withKeys ? this._decrypt(s.keys[id]) : '';
    }
    return s;
  }

  saveSettings(patch = {}) {
    const p = JSON.parse(JSON.stringify(patch));
    delete p.keyStatus;
    delete p.keys; // keys only change through setKey and removeKey
    this._settings = deepMerge(this._settings, p);
    this._write(this.settingsFile, this._settings);
    return this.getSettings();
  }

  /** Saves a key under the service it belongs to. Returns the service id. */
  setKey(key, engine = detectEngine(key)) {
    const k = String(key || '').trim();
    if (!k) throw new Error('Paste a key first');
    if (!engine || !ENGINE_IDS.includes(engine)) {
      throw new Error('This does not look like an OpenAI (sk-), Groq (gsk_), Gemini (AIza or AQ.) or Claude (sk-ant-) key');
    }
    this._settings.keys[engine] = this._encrypt(k);
    // a new key may unlock different models
    for (const r of Object.keys(this._settings.resolved || {})) if (r.startsWith(engine + ':')) delete this._settings.resolved[r];
    this._write(this.settingsFile, this._settings);
    return engine;
  }

  removeKey(engine) {
    if (!ENGINE_IDS.includes(engine)) return;
    this._settings.keys[engine] = '';
    this._write(this.settingsFile, this._settings);
  }

  /* ---------- resume and documents ---------- */

  getWorkspace() {
    return JSON.parse(JSON.stringify(this._ws));
  }

  _saveWorkspace() {
    this._write(this.workspaceFile, this._ws);
  }

  _chunkFile(id) {
    return path.join(this.docsDir, `${id}.json`);
  }

  setResume({ id, name, ext, size, chars, chunks }) {
    if (this._ws.resume) this.removeResume();
    this._write(this._chunkFile(id), chunks);
    this._ws.resume = { id, name, ext, size, chars, addedAt: Date.now() };
    this._saveWorkspace();
    return this.getWorkspace();
  }

  removeResume() {
    if (this._ws.resume) fs.rmSync(this._chunkFile(this._ws.resume.id), { force: true });
    this._ws.resume = null;
    this._saveWorkspace();
    return this.getWorkspace();
  }

  loadResume() {
    const r = this._ws.resume;
    if (!r) return [];
    return this._read(this._chunkFile(r.id), []).map((c) => ({ ...c, docName: r.name }));
  }

  /** Adding a file with the same name as an existing one replaces it (new version). */
  addDoc({ id, name, ext, size, chars, chunks }) {
    const existing = this._ws.docs.find((d) => d.name.toLowerCase() === name.toLowerCase());
    if (existing) this.removeDoc(existing.id);
    this._write(this._chunkFile(id), chunks);
    this._ws.docs.push({
      id, name, ext, size, chars,
      sections: new Set(chunks.map((c) => c.heading)).size,
      addedAt: Date.now(),
      replaced: Boolean(existing)
    });
    this._saveWorkspace();
    return this.getWorkspace();
  }

  removeDoc(docId) {
    this._ws.docs = this._ws.docs.filter((d) => d.id !== docId);
    fs.rmSync(this._chunkFile(docId), { force: true });
    this._saveWorkspace();
    return this.getWorkspace();
  }

  loadChunks() {
    const out = [];
    for (const d of this._ws.docs) {
      for (const c of this._read(this._chunkFile(d.id), [])) out.push({ ...c, docName: d.name });
    }
    return out;
  }

  /* ---------- meeting notes ---------- */

  saveSessionNotes(session, markdown) {
    const d = new Date(session.startedAt);
    const pad = (n) => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}${pad(d.getMinutes())}`;
    const file = path.join(this.sessionsDir, `Meeting ${stamp}.md`);
    fs.writeFileSync(file, markdown);
    return file;
  }
}

module.exports = { Store, DEFAULT_SETTINGS, deepMerge };
