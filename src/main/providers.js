'use strict';
/**
 * Low level adapters for each AI service. They report failures as ApiError with a kind
 * (auth, model, vision, quota, server, network, bad_request) so the engine layer (ai.js)
 * can decide whether to try another model or another service.
 * Every call takes a fetch implementation: Electron's net.fetch in the app (uses the
 * system proxy and certificates), Node fetch in tests.
 */
const { buildMultipart } = require('./audio-utils');
const { parseSSE } = require('./sse');

class ApiError extends Error {
  constructor(message, { status = 0, kind = 'bad_request' } = {}) {
    super(message);
    this.status = status;
    this.kind = kind;
  }
}

function classify(status, detail) {
  const d = String(detail || '');
  if (status === 401 || status === 403) return 'auth';
  // Too much text for this plan (Groq's free plan limits tokens per request and per minute).
  // One request with more text than the plan allows. ("Rate limit reached ... tokens per minute" is a
  // short wait, not this.)
  if (status === 413 || /request too large|context length|context window|maximum context|too many tokens/i.test(d)) return 'too_large';
  if (status === 429) return /quota|billing|credit|insufficient/i.test(d) ? 'quota' : 'rate';
  if (status === 404) return 'model';
  if (status >= 500) return 'server';
  if (/image|vision|multimodal|image_url/i.test(d) && /support|valid|allowed/i.test(d)) return 'vision';
  if (/model/i.test(d) && /not found|does not exist|not supported|decommission|deprecat|invalid|unknown|not available|no access|does not support/i.test(d)) return 'model';
  if (/api key|apikey|api_key|permission|unauthori/i.test(d)) return 'auth';
  return 'bad_request';
}

async function failFrom(res, label) {
  let detail = '';
  try {
    const text = await res.text();
    try {
      let j = JSON.parse(text);
      if (Array.isArray(j)) j = j[0]; // Gemini sometimes wraps errors in an array
      detail = (j && j.error && (j.error.message || j.error.status)) || (j && j.message) || text;
    } catch (_) {
      detail = text;
    }
  } catch (_) { /* ignore */ }
  const kind = classify(res.status, detail);
  return new ApiError(`${label} ${res.status}: ${String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 200)}`, { status: res.status, kind });
}

async function send(fetchImpl, url, init, label) {
  let res;
  try {
    res = await fetchImpl(url, init);
  } catch (e) {
    if (init.signal && init.signal.aborted) throw e;
    throw new ApiError(`${label}: could not connect (${e.message})`, { kind: 'network' });
  }
  if (!res.ok) throw await failFrom(res, label);
  return res;
}

/* ---------------- OpenAI compatible (OpenAI, Groq) ---------------- */

async function openaiTranscribe({ baseUrl, apiKey, model, language = '', prompt = '', wav, fetchImpl = fetch, signal, label = 'Speech to text' }) {
  const { body, contentType } = buildMultipart(
    {
      model,
      response_format: 'json',
      language: language || '',
      prompt: prompt ? prompt.slice(-800) : '',
      temperature: '0'
    },
    { name: 'audio.wav', type: 'audio/wav', data: wav }
  );
  const res = await send(fetchImpl, `${baseUrl}/audio/transcriptions`, {
    method: 'POST',
    headers: { 'Content-Type': contentType, Authorization: `Bearer ${apiKey}` },
    body,
    signal
  }, label);
  const j = await res.json();
  return String(j.text || '');
}

async function* openaiChat({ baseUrl, apiKey, model, system, user, images = [], fetchImpl = fetch, signal, label = 'Answer' }) {
  // No max_tokens or temperature: some newer models reject them. The prompt keeps answers short.
  const res = await send(fetchImpl, `${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model,
      stream: true,
      // gpt-oss thinks before answering; keep that short so live answers stay fast.
      ...(/gpt-oss/.test(model) ? { reasoning_effort: 'low' } : {}),
      messages: [
        { role: 'system', content: system },
        {
          role: 'user',
          content: images.length
            ? [
              { type: 'text', text: user },
              ...images.map((im) => ({ type: 'image_url', image_url: { url: `data:${im.mediaType};base64,${im.data}` } }))
            ]
            : user
        }
      ]
    }),
    signal
  }, label);
  for await (const ev of parseSSE(res.body)) {
    if (ev.data === '[DONE]') break;
    let j;
    try { j = JSON.parse(ev.data); } catch (_) { continue; }
    if (j.error) throw new ApiError(`${label}: ${j.error.message || JSON.stringify(j.error)}`, { kind: classify(0, j.error.message) });
    const delta = j.choices && j.choices[0] && j.choices[0].delta && j.choices[0].delta.content;
    if (delta) yield delta;
  }
}

async function openaiListModels({ baseUrl, apiKey, fetchImpl = fetch }) {
  const res = await send(fetchImpl, `${baseUrl}/models`, { headers: { Authorization: `Bearer ${apiKey}` } }, 'List models');
  const j = await res.json();
  return (j.data || []).map((m) => m.id);
}

/* ---------------- Anthropic Claude ---------------- */

async function* anthropicChat({ apiKey, model, systemBlocks, user, images = [], maxTokens = 500, fetchImpl = fetch, signal, label = 'Claude' }) {
  const res = await send(fetchImpl, 'https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({
      model,
      max_tokens: maxTokens,
      stream: true,
      system: systemBlocks.map((b) => ({ type: 'text', text: b.text, ...(b.cache ? { cache_control: { type: 'ephemeral' } } : {}) })),
      messages: [{
        role: 'user',
        content: images.length
          ? [...images.map((im) => ({ type: 'image', source: { type: 'base64', media_type: im.mediaType, data: im.data } })), { type: 'text', text: user }]
          : user
      }]
    }),
    signal
  }, label);
  for await (const ev of parseSSE(res.body)) {
    let j;
    try { j = JSON.parse(ev.data); } catch (_) { continue; }
    if (j.type === 'content_block_delta' && j.delta && j.delta.type === 'text_delta') yield j.delta.text;
    else if (j.type === 'error') throw new ApiError(`${label}: ${(j.error && j.error.message) || 'stream failed'}`, { kind: 'server' });
    else if (j.type === 'message_stop') break;
  }
}

/* ---------------- Google Gemini ----------------
 * Two kinds of keys exist: Google AI Studio keys ("AIza...") use generativelanguage.googleapis.com,
 * Vertex AI express keys ("AQ....") use aiplatform.googleapis.com. Both take the same request body. */

function geminiUrl(endpoint, model, apiKey, stream) {
  const method = stream ? 'streamGenerateContent?alt=sse' : 'generateContent';
  const sep = stream ? '&' : '?';
  if (endpoint === 'vertex') {
    return `https://aiplatform.googleapis.com/v1/publishers/google/models/${encodeURIComponent(model)}:${method}${sep}key=${encodeURIComponent(apiKey)}`;
  }
  return `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:${method}`;
}

function geminiHeaders(endpoint, apiKey) {
  const h = { 'Content-Type': 'application/json' };
  if (endpoint !== 'vertex') h['x-goog-api-key'] = apiKey;
  return h;
}

function geminiVersion(model) {
  return parseFloat((String(model).match(/gemini-(\d+(\.\d+)?)/) || [])[1]) || 0;
}

function geminiBody({ model, system, parts, maxTokens, thinking = true }) {
  const generationConfig = { maxOutputTokens: maxTokens || 800 };
  // Flash models think before answering by default; keep that to a minimum for live answers.
  // Gemini 3 and later take a thinking level, Gemini 2.5 a thinking budget.
  if (thinking && /flash|transcribe/i.test(model)) {
    const v = geminiVersion(model);
    if (v >= 3) generationConfig.thinkingConfig = { thinkingLevel: 'minimal' };
    else if (v >= 2.5) generationConfig.thinkingConfig = { thinkingBudget: 0 };
  }
  return {
    ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
    contents: [{ role: 'user', parts }],
    generationConfig
  };
}

function geminiText(j) {
  const parts = (j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts) || [];
  return parts.filter((p) => p.text && !p.thought).map((p) => p.text).join('');
}

/** Sends a Gemini request; if the model does not accept the thinking setting, sends it again without. */
async function geminiSend(fetchImpl, endpoint, model, apiKey, stream, bodyArgs, signal, label) {
  const init = (thinking) => ({ method: 'POST', headers: geminiHeaders(endpoint, apiKey), body: JSON.stringify(geminiBody({ model, ...bodyArgs, thinking })), signal });
  try {
    return await send(fetchImpl, geminiUrl(endpoint, model, apiKey, stream), init(true), label);
  } catch (e) {
    if (e.status === 400 && /thinking/i.test(e.message)) return send(fetchImpl, geminiUrl(endpoint, model, apiKey, stream), init(false), label);
    throw e;
  }
}

async function* geminiChat({ endpoint, apiKey, model, system, user, images = [], maxTokens = 800, fetchImpl = fetch, signal, label = 'Gemini' }) {
  const parts = [{ text: user }, ...images.map((im) => ({ inlineData: { mimeType: im.mediaType, data: im.data } }))];
  const res = await geminiSend(fetchImpl, endpoint, model, apiKey, true, { system, parts, maxTokens }, signal, label);
  for await (const ev of parseSSE(res.body)) {
    let j;
    try { j = JSON.parse(ev.data); } catch (_) { continue; }
    if (j.error) throw new ApiError(`${label}: ${j.error.message}`, { kind: classify(j.error.code || 0, j.error.message) });
    const t = geminiText(j);
    if (t) yield t;
  }
}

async function geminiTranscribe({ endpoint, apiKey, model, wav, language = 'en', prompt = '', fetchImpl = fetch, signal, label = 'Gemini speech' }) {
  const instruction = `Transcribe the speech in this audio exactly, in ${({ en: 'English', hi: 'Hindi' })[language || 'en'] || language}. ` +
    'Output only the spoken words with normal punctuation. If nobody speaks, output nothing.' +
    (prompt ? ` Words that may appear: ${prompt.slice(0, 400)}` : '');
  const res = await geminiSend(fetchImpl, endpoint, model, apiKey, false,
    { parts: [{ text: instruction }, { inlineData: { mimeType: 'audio/wav', data: Buffer.from(wav).toString('base64') } }], maxTokens: 400 }, signal, label);
  return geminiText(await res.json()).trim();
}

async function geminiListModels({ endpoint, apiKey, fetchImpl = fetch }) {
  const url = endpoint === 'vertex'
    ? `https://aiplatform.googleapis.com/v1/publishers/google/models?key=${encodeURIComponent(apiKey)}`
    : 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=200';
  const res = await send(fetchImpl, url, { headers: geminiHeaders(endpoint, apiKey) }, 'List models');
  const j = await res.json();
  return (j.models || j.publisherModels || []).map((m) => String(m.name || '').split('/').pop());
}

module.exports = {
  ApiError,
  classify,
  openaiTranscribe,
  openaiChat,
  openaiListModels,
  anthropicChat,
  geminiChat,
  geminiTranscribe,
  geminiListModels
};
