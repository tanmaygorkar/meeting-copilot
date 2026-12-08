'use strict';
/* Captures meeting audio (system loopback) and optionally the microphone, cuts it into
   utterances with a simple voice activity detector, and sends 16 kHz PCM to the main process. */

const TARGET_RATE = 16000;
const FRAME = 320; // 20 ms at 16 kHz
const PREROLL_FRAMES = 15; // keep 300 ms before speech starts
const START_FRAMES = 5; // 100 ms of voice to start an utterance
// Pause needed to end an utterance. Short ones wait 1 s so a question is not cut while the
// speaker thinks; the longer someone talks, the shorter the pause that ends it, so a question
// at the end of a long monologue is still answered quickly.
const END_SILENCE_FRAMES = 50; // 1 s for the first 10 s of speech
const END_SILENCE_LONG = 30; // 0.6 s after 10 s
const END_SILENCE_VERY_LONG = 18; // 0.36 s after 20 s
const MAX_FRAMES = 1500; // 30 s hard cut for people who never pause
const MIN_VOICED_FRAMES = 18; // ignore blips under ~360 ms of voice

/** Box filter decimator, good enough for speech. */
class Resampler {
  constructor(inRate, outRate) {
    this.step = inRate / outRate;
    this.pos = 0;
    this.acc = 0;
    this.n = 0;
  }
  process(input) {
    if (this.step === 1) return input;
    const out = new Float32Array(Math.ceil(input.length / this.step) + 1);
    let k = 0;
    for (let i = 0; i < input.length; i++) {
      this.acc += input[i];
      this.n++;
      this.pos += 1;
      if (this.pos >= this.step) {
        out[k++] = this.acc / this.n;
        this.acc = 0;
        this.n = 0;
        this.pos -= this.step;
      }
    }
    return out.subarray(0, k);
  }
}

class VoiceDetector {
  constructor({ source, sensitivity = 5, onUtterance, onState }) {
    this.source = source;
    this.onUtterance = onUtterance;
    this.onState = onState;
    this.setSensitivity(sensitivity);
    this.frameBuf = new Float32Array(FRAME);
    this.fi = 0;
    this.noise = 0.002;
    this.reset();
  }
  setSensitivity(s) {
    const v = Math.min(10, Math.max(1, Number(s) || 5));
    this.mult = 4.2 - v * 0.3; // 1 -> 3.9x noise, 10 -> 1.2x noise
    this.floor = 0.012 - v * 0.001; // absolute minimum level counted as voice
  }
  reset() {
    if (this.speaking && this.onState) this.onState(false);
    this.speaking = false;
    this.preroll = [];
    this.frames = [];
    this.run = 0;
    this.silence = 0;
    this.voiced = 0;
  }
  push(samples) {
    for (let i = 0; i < samples.length; i++) {
      this.frameBuf[this.fi++] = samples[i];
      if (this.fi === FRAME) {
        this.processFrame(this.frameBuf.slice());
        this.fi = 0;
      }
    }
  }
  processFrame(frame) {
    let sum = 0;
    for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i];
    const rms = Math.sqrt(sum / frame.length);
    const voiced = rms > Math.max(this.noise * this.mult, this.floor);

    if (!this.speaking) {
      if (!voiced) this.noise = Math.max(0.0005, this.noise + (rms - this.noise) * (rms < this.noise ? 0.1 : 0.01));
      this.preroll.push(frame);
      if (this.preroll.length > PREROLL_FRAMES) this.preroll.shift();
      this.run = voiced ? this.run + 1 : 0;
      if (this.run >= START_FRAMES) {
        this.speaking = true;
        this.frames = this.preroll;
        this.preroll = [];
        this.voiced = this.run;
        this.silence = 0;
        this.startedAt = Date.now() - this.frames.length * 20;
        this.onState(true);
      }
      return;
    }

    this.frames.push(frame);
    if (voiced) {
      this.silence = 0;
      this.voiced++;
    } else {
      this.silence++;
    }
    const n = this.frames.length;
    const needed = n > 1000 ? END_SILENCE_VERY_LONG : n > 500 ? END_SILENCE_LONG : END_SILENCE_FRAMES;
    if (this.silence >= needed) this.finish(false);
    else if (this.frames.length >= MAX_FRAMES) this.finish(true);
  }
  finish(keepGoing) {
    // Keep 200 ms of the trailing silence, drop the rest.
    const keep = this.frames.length - Math.max(0, this.silence - 10);
    const frames = this.frames.slice(0, keep);
    if (this.voiced >= MIN_VOICED_FRAMES) {
      const pcm = new Int16Array(frames.length * FRAME);
      let o = 0;
      for (const f of frames) {
        for (let i = 0; i < f.length; i++) {
          const v = Math.max(-1, Math.min(1, f[i]));
          pcm[o++] = v < 0 ? v * 0x8000 : v * 0x7fff;
        }
      }
      this.onUtterance({
        source: this.source,
        pcm,
        sampleRate: TARGET_RATE,
        startedAt: this.startedAt,
        durationMs: frames.length * 20
      });
    }
    if (keepGoing) {
      this.frames = [];
      this.voiced = 0;
      this.silence = 0;
      this.startedAt = Date.now();
    } else {
      this.speaking = false;
      this.frames = [];
      this.run = 0;
      this.onState(false);
    }
  }
}

async function getSystemAudioStream() {
  let stream;
  try {
    // Answered by setDisplayMediaRequestHandler in the main process (no picker shown).
    stream = await navigator.mediaDevices.getDisplayMedia({ audio: true, video: true });
  } catch (first) {
    // Older Windows path.
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { mandatory: { chromeMediaSource: 'desktop' } },
      video: { mandatory: { chromeMediaSource: 'desktop', maxWidth: 320, maxHeight: 180, maxFrameRate: 1 } }
    });
  }
  stream.getVideoTracks().forEach((t) => t.stop());
  const tracks = stream.getAudioTracks();
  if (!tracks.length) throw new Error('This computer did not provide system audio');
  return new MediaStream(tracks);
}

class Listener {
  constructor(api) {
    this.api = api;
    this.parts = [];
    this.paused = false;
    this.ctx = null;
    this.speaking = {};
  }

  /** Call directly from a click handler: screen audio capture needs a fresh user gesture. */
  async start({ system = true, mic = false, micDeviceId = '', sensitivity = 5 } = {}) {
    this.stop();
    this.paused = false;
    const report = { system: system ? 'pending' : 'off', mic: mic ? 'pending' : 'off' };
    const systemPromise = system ? getSystemAudioStream() : null; // must be the first await
    this.ctx = new AudioContext({ latencyHint: 'playback' });
    this.sink = this.ctx.createGain();
    this.sink.gain.value = 0; // processors must reach the destination to run, but stay silent
    this.sink.connect(this.ctx.destination);

    if (systemPromise) {
      try {
        this.attach('meeting', await systemPromise, sensitivity);
        report.system = 'on';
      } catch (e) {
        report.system = 'error';
        report.systemError = e.message || String(e);
      }
    }
    if (mic) {
      try {
        await this.api.askMicPermission();
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            deviceId: micDeviceId ? { exact: micDeviceId } : undefined,
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true
          }
        });
        this.attach('mic', stream, sensitivity);
        report.mic = 'on';
      } catch (e) {
        report.mic = 'error';
        report.micError = e.message || String(e);
      }
    }
    await this.ctx.resume();
    return report;
  }

  attach(source, stream, sensitivity) {
    const node = this.ctx.createMediaStreamSource(stream);
    const proc = this.ctx.createScriptProcessor(4096, 1, 1);
    const resampler = new Resampler(this.ctx.sampleRate, TARGET_RATE);
    const vad = new VoiceDetector({
      source,
      sensitivity,
      onUtterance: (u) => this.api.sendUtterance(u),
      onState: (speaking) => this.api.sendVad({ source, speaking })
    });
    proc.onaudioprocess = (ev) => {
      if (this.paused) return;
      vad.push(resampler.process(ev.inputBuffer.getChannelData(0)));
    };
    node.connect(proc);
    proc.connect(this.sink);
    for (const t of stream.getAudioTracks()) {
      t.addEventListener('ended', () => this.api.audioError(`${source === 'mic' ? 'Microphone' : 'Meeting audio'} stopped. End and restart the meeting to reconnect.`));
    }
    this.parts.push({ stream, node, proc, vad });
  }

  pause() {
    this.paused = true;
    for (const p of this.parts) p.vad.reset();
  }

  resume() {
    this.paused = false;
  }

  stop() {
    for (const p of this.parts) {
      try { p.proc.onaudioprocess = null; p.proc.disconnect(); p.node.disconnect(); } catch (_) { /* ignore */ }
      p.stream.getTracks().forEach((t) => t.stop());
    }
    this.parts = [];
    if (this.ctx) {
      this.ctx.close().catch(() => {});
      this.ctx = null;
    }
  }
}

window.AudioKit = { Listener, VoiceDetector, Resampler };
