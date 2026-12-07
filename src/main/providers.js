'use strict';
/**
 * Speech to text and answer model adapters.
 * Every call takes a fetch implementation so the app can use Electron's net.fetch
 * (which follows the Windows proxy and corporate certificates) and tests can use Node fetch.
 */
const { buildMultipart } = require('./audio-utils');
const { parseSSE } = require('./sse');

const STT_PRESETS = {
  groq: { label: 'Groq (Whisper, fastest)', baseUrl: 'https://api.groq.com/openai/v1', model: 'whisper-large-v3-turbo' },
  openai: { label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini-transcribe' },
  deepgram: { label: 'Deepgram', baseUrl: 'https://api.deepgram.com/v1', model: 'nova-3' },
  azure: { label: 'Azure OpenAI', baseUrl: '', model: '' },
  custom: { label: 'Other OpenAI-compatible', baseUrl: '', model: '' }
};

const LLM_PRESETS = {
  anthropic: { label: 'Anthropic Claude', baseUrl: 'https://api.anthropic.com/v1', model: 'claude-haiku-5-5' },
  openai: { label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: '' },
  groq: { label: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', model: '' },
  gemini: { label: 'Google Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: '' },
  azure: { label: 'Azure OpenAI', baseUrl: '', model: '' },
  custom: { label: 'Other OpenAI-compatible', baseUrl: '', model: '' }
};

function trimSlash(u) {
  return String(u || '').trim().replace(/\/+$/, '');
}

function resolve(cfg, presets) {
  const p = presets[cfg.provider] || {};
  return {
    ...cfg,
    baseUrl: trimSlash(cfg.baseUrl || p.baseUrl),
    model: String(cfg.model || p.model || '').trim(),
    apiVersion: cfg.apiVersion || '2024-10-21'
  };
}

async function failFrom(res, label) {
  let detail = '';
  try {
    const text = await res.text();
    try {
      const j = JSON.parse(text);
      detail = (j.error && (j.error.message || j.error)) || j.err_msg || j.message || text;
    } catch (_) {
      detail = text;
    }
  } catch (_) { /* ignore */ }
  const hint = res.status === 401 || res.status === 403 ? ' (check the API key)'
    : res.status === 404 ? ' (check the model, deployment or URL)'
      : /image|vision|multimodal/i.test(String(detail)) ? ' (this model cannot read screenshots, pick a vision model)' : '';
  return new Error(`${label} error ${res.status}${hint}: ${String(detail).slice(0, 240)}`);
}

function requireFields(c, label) {
  if (!c.apiKey) throw new Error(`${label}: add an API key in Settings`);
  if (!c.baseUrl) throw new Error(`${label}: add the endpoint URL in Settings`);
  if (!c.model) throw new Error(`${label}: add the model ${c.provider === 'azure' ? 'deployment name' : 'name'} in Settings`);
}

/* ---------------- Speech to text ---------------- */

async function transcribe(cfg, wav, { prompt = '', keyterms = [], fetchImpl = fetch, signal } = {}) {
  const c = resolve(cfg, STT_PRESETS);
  requireFields(c, 'Speech to text');

  if (c.provider === 'deepgram') {
    const u = new URL(c.baseUrl + '/listen');
    u.searchParams.set('model', c.model);
    u.searchParams.set('smart_format', 'true');
    u.searchParams.set('punctuate', 'true');
    if (c.language) u.searchParams.set('language', c.language);
    if (/^nova-3/.test(c.model)) for (const k of keyterms.slice(0, 20)) u.searchParams.append('keyterm', k);
    const res = await fetchImpl(u.toString(), {
      method: 'POST',
      headers: { Authorization: `Token ${c.apiKey}`, 'Content-Type': 'audio/wav' },
      body: wav,
      signal
    });
    if (!res.ok) throw await failFrom(res, 'Deepgram');
    const j = await res.json();
    return (j.results && j.results.channels && j.results.channels[0].alternatives[0].transcript) || '';
  }

  const isAzure = c.provider === 'azure';
  const azureV1 = isAzure && /\/openai\/v1$/.test(c.baseUrl);
  const url = isAzure && !azureV1
    ? `${c.baseUrl}/openai/deployments/${encodeURIComponent(c.model)}/audio/transcriptions?api-version=${c.apiVersion}`
    : `${c.baseUrl}/audio/transcriptions`;
  const { body, contentType } = buildMultipart(
    {
      model: c.model,
      response_format: 'json',
      language: c.language || '',
      prompt: prompt ? prompt.slice(0, 700) : '',
      temperature: '0'
    },
    { name: 'audio.wav', type: 'audio/wav', data: wav }
  );
  const headers = { 'Content-Type': contentType };
  if (isAzure) headers['api-key'] = c.apiKey;
  else headers.Authorization = `Bearer ${c.apiKey}`;
  const res = await fetchImpl(url, { method: 'POST', headers, body, signal });
  if (!res.ok) throw await failFrom(res, 'Speech to text');
  const j = await res.json();
  return j.text || '';
}

/* ---------------- Answer model (streaming) ---------------- */

/**
 * systemBlocks: [{ text, cache }]  (cache marks the end of the reusable prefix)
 * images: [{ mediaType: 'image/jpeg', data: <base64> }] for screenshot questions (needs a vision model)
 * Yields text deltas.
 */
async function* streamChat(cfg, { systemBlocks, user, images = [], maxTokens = 400, fetchImpl = fetch, signal }) {
  const c = resolve(cfg, LLM_PRESETS);
  requireFields(c, 'Answer model');
  const blocks = systemBlocks.filter((b) => b && b.text && b.text.trim());

  if (c.provider === 'anthropic') {
    const res = await fetchImpl(`${c.baseUrl}/messages`, {
      method: 'POST',
      headers: {
        'x-api-key': c.apiKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        model: c.model,
        max_tokens: maxTokens,
        stream: true,
        system: blocks.map((b) => ({
          type: 'text',
          text: b.text,
          ...(b.cache ? { cache_control: { type: 'ephemeral' } } : {})
        })),
        messages: [{
          role: 'user',
          content: images.length
            ? [
              ...images.map((im) => ({ type: 'image', source: { type: 'base64', media_type: im.mediaType, data: im.data } })),
              { type: 'text', text: user }
            ]
            : user
        }]
      }),
      signal
    });
    if (!res.ok) throw await failFrom(res, 'Claude');
    for await (const ev of parseSSE(res.body)) {
      let j;
      try { j = JSON.parse(ev.data); } catch (_) { continue; }
      if (j.type === 'content_block_delta' && j.delta && j.delta.type === 'text_delta') yield j.delta.text;
      else if (j.type === 'error') throw new Error('Claude error: ' + ((j.error && j.error.message) || 'stream failed'));
      else if (j.type === 'message_stop') break;
    }
    return;
  }

  // OpenAI-compatible (OpenAI, Groq, Gemini, OpenRouter, local) and Azure OpenAI
  const isAzure = c.provider === 'azure';
  const azureV1 = isAzure && /\/openai\/v1$/.test(c.baseUrl);
  const url = isAzure && !azureV1
    ? `${c.baseUrl}/openai/deployments/${encodeURIComponent(c.model)}/chat/completions?api-version=${c.apiVersion}`
    : `${c.baseUrl}/chat/completions`;
  const headers = { 'Content-Type': 'application/json' };
  if (isAzure) headers['api-key'] = c.apiKey;
  else headers.Authorization = `Bearer ${c.apiKey}`;
  // No max_tokens or temperature on purpose: newer reasoning models reject them. The prompt keeps answers short.
  const res = await fetchImpl(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: c.model,
      stream: true,
      messages: [
        { role: 'system', content: blocks.map((b) => b.text).join('\n\n') },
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
  });
  if (!res.ok) throw await failFrom(res, 'Answer model');
  for await (const ev of parseSSE(res.body)) {
    if (ev.data === '[DONE]') break;
    let j;
    try { j = JSON.parse(ev.data); } catch (_) { continue; }
    if (j.error) throw new Error('Answer model error: ' + (j.error.message || JSON.stringify(j.error)));
    const delta = j.choices && j.choices[0] && j.choices[0].delta && j.choices[0].delta.content;
    if (delta) yield delta;
  }
}

module.exports = { transcribe, streamChat, STT_PRESETS, LLM_PRESETS, resolve };
