const API_BASE = ''; // keep in sync with services/api.ts

declare global {
  interface Window {
    /** Bridge exposed by the Electron (RAGSUITE) preload script; absent in a plain browser */
    electron?: {
      requestMicAccess?: () => Promise<boolean>;
    };
  }
}

export const MIC_DENIED_MESSAGE =
  'Microphone access denied. Enable it in System Settings → Privacy & Security → Microphone.';

/**
 * Open the microphone. Inside Electron the OS-level permission is requested through the
 * preload bridge first; in a plain browser getUserMedia shows its own prompt.
 */
export async function requestMicrophone(): Promise<MediaStream> {
  if (window.electron?.requestMicAccess) {
    const ok = await window.electron.requestMicAccess();
    if (!ok) throw new Error(MIC_DENIED_MESSAGE);
  }
  return navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  });
}

const TARGET_RATE = 16000;
const SPEECH_LEVEL = 0.012; // RMS above this counts as speech
const SILENCE_END_MS = 700; // pause that ends an utterance
const MAX_SEGMENT_MS = 25000; // Sarvam accepts up to 30 s per clip
const MIN_SPEECH_MS = 250;

function downsample(input: Float32Array, fromRate: number): Float32Array {
  if (fromRate === TARGET_RATE) return input;
  const ratio = fromRate / TARGET_RATE;
  const out = new Float32Array(Math.floor(input.length / ratio));
  for (let i = 0; i < out.length; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(input.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    for (let k = start; k < end; k++) sum += input[k];
    out[i] = sum / Math.max(1, end - start);
  }
  return out;
}

function floatToInt16(samples: Float32Array): Int16Array {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    out[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
  }
  return out;
}

function encodeWav(samples: Float32Array): Blob {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const write = (offset: number, text: string) =>
    [...text].forEach((c, i) => view.setUint8(offset + i, c.charCodeAt(0)));
  write(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  write(8, 'WAVE');
  write(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, TARGET_RATE, true);
  view.setUint32(28, TARGET_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  write(36, 'data');
  view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(44 + i * 2, v < 0 ? v * 0x8000 : v * 0x7fff, true);
  }
  return new Blob([buffer], { type: 'audio/wav' });
}

async function transcribe(wav: Blob, language: string, model: string): Promise<string> {
  const form = new FormData();
  form.append('file', wav, 'segment.wav');
  form.append('language', language);
  if (model) form.append('model', model);
  const response = await fetch(`${API_BASE}/api/speech/transcribe`, { method: 'POST', body: form });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `Transcription failed (${response.status})`);
  return body.transcript || '';
}

export class AudioLevelAnalyzer {
  private audioCtx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private microphone: MediaStreamAudioSourceNode | null = null;
  private dataArray: Uint8Array<ArrayBuffer> | null = null;
  private animationFrameId: number | null = null;

  start(stream: MediaStream, onLevel: (level: number) => void) {
    try {
      this.audioCtx = new (window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext)();
      this.analyser = this.audioCtx.createAnalyser();
      this.analyser.fftSize = 256;
      this.microphone = this.audioCtx.createMediaStreamSource(stream);
      this.microphone.connect(this.analyser);

      const bufferLength = this.analyser.frequencyBinCount;
      const dataArray = new Uint8Array(bufferLength);
      this.dataArray = dataArray;

      const update = () => {
        if (!this.analyser || !this.dataArray) return;
        this.analyser.getByteFrequencyData(this.dataArray);
        let sum = 0;
        for (let i = 0; i < this.dataArray.length; i++) {
          sum += this.dataArray[i];
        }
        const avg = sum / this.dataArray.length;
        // Normalize 0 - 100
        const normalized = Math.min(100, Math.round((avg / 128) * 100));
        onLevel(normalized);
        this.animationFrameId = requestAnimationFrame(update);
      };
      update();
    } catch (err) {
      console.warn('AudioLevelAnalyzer failed to initialize:', err);
    }
  }

  stop() {
    if (this.animationFrameId !== null) {
      cancelAnimationFrame(this.animationFrameId);
      this.animationFrameId = null;
    }
    if (this.microphone) {
      this.microphone.disconnect();
      this.microphone = null;
    }
    if (this.audioCtx && this.audioCtx.state !== 'closed') {
      this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
    }
    this.analyser = null;
    this.dataArray = null;
  }
}

/**
 * Dictation through Sarvam Saaras (served by RAGSUITE via the backend).
 * Cuts the microphone stream into utterances at pauses, sends each as a WAV clip,
 * and reports the transcripts in order.
 */
export class SarvamSpeechManager {
  private audioCtx: AudioContext | null = null;
  private processor: ScriptProcessorNode | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private chunks: Float32Array[] = [];
  private segmentMs = 0;
  private speechMs = 0;
  private silenceMs = 0;
  private active = false;
  private pending = 0;
  private queue: Promise<void> = Promise.resolve();
  private language = 'en-IN';
  private model = '';

  constructor(
    private onFinalResult: (transcript: string) => void,
    private onInterimResult: (transcript: string) => void,
    private onError: (errorMsg: string) => void,
    private onStateChange: (listening: boolean) => void
  ) {}

  start(stream: MediaStream, lang = 'en-IN', model = '') {
    this.language = lang;
    this.model = model;
    try {
      const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.audioCtx = new Ctx();
      this.source = this.audioCtx.createMediaStreamSource(stream);
      this.processor = this.audioCtx.createScriptProcessor(4096, 1, 1);
      this.processor.onaudioprocess = (e) => this.handleAudio(e.inputBuffer.getChannelData(0));
      this.source.connect(this.processor);
      this.processor.connect(this.audioCtx.destination); // required for the node to run; output is silent
      this.active = true;
      this.onStateChange(true);
    } catch (e) {
      this.onError(`Failed to start audio capture: ${e}`);
      this.onStateChange(false);
    }
  }

  private handleAudio(frame: Float32Array) {
    if (!this.active || !this.audioCtx) return;
    const ms = (frame.length / this.audioCtx.sampleRate) * 1000;
    let sum = 0;
    for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i];
    const loud = Math.sqrt(sum / frame.length) > SPEECH_LEVEL;

    if (loud) {
      this.speechMs += ms;
      this.silenceMs = 0;
    } else {
      this.silenceMs += ms;
    }
    // Ignore leading silence; keep audio only once speech has begun
    if (this.speechMs === 0) return;
    this.chunks.push(new Float32Array(frame));
    this.segmentMs += ms;

    if (this.silenceMs >= SILENCE_END_MS || this.segmentMs >= MAX_SEGMENT_MS) {
      this.flush();
    }
  }

  private flush() {
    const speechMs = this.speechMs;
    const chunks = this.chunks;
    const rate = this.audioCtx?.sampleRate ?? TARGET_RATE;
    this.chunks = [];
    this.segmentMs = 0;
    this.speechMs = 0;
    this.silenceMs = 0;
    if (speechMs < MIN_SPEECH_MS || chunks.length === 0) return;

    const total = chunks.reduce((n, c) => n + c.length, 0);
    const samples = new Float32Array(total);
    let offset = 0;
    for (const c of chunks) {
      samples.set(c, offset);
      offset += c.length;
    }
    const wav = encodeWav(downsample(samples, rate));

    this.pending++;
    this.onInterimResult('Transcribing…');
    this.queue = this.queue.then(async () => {
      try {
        const text = await transcribe(wav, this.language, this.model);
        if (text) this.onFinalResult(text);
      } catch (e) {
        this.onError(e instanceof Error ? e.message : String(e));
      } finally {
        this.pending--;
        if (this.pending === 0) this.onInterimResult('');
      }
    });
  }

  stop() {
    if (this.active) this.flush(); // send what was said before stopping
    this.active = false;
    this.processor?.disconnect();
    this.source?.disconnect();
    if (this.processor) this.processor.onaudioprocess = null;
    this.processor = null;
    this.source = null;
    if (this.audioCtx && this.audioCtx.state !== 'closed') this.audioCtx.close().catch(() => {});
    this.audioCtx = null;
    this.onStateChange(false);
  }
}

/**
 * Streaming dictation through Sarvam Saaras live speech-to-text (RAGSUITE, via the backend).
 * Audio is pushed as 16 kHz linear16 PCM while the user speaks; partial transcripts are shown
 * as interim text and each finished utterance is reported through onFinalResult.
 */
export class SarvamLiveSpeechManager {
  private audioCtx: AudioContext | null = null;
  private processor: ScriptProcessorNode | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private sessionId: string | null = null;
  private sendQueue: Promise<void> = Promise.resolve();
  private active = false;
  private ended = false;
  private abort = new AbortController();

  constructor(
    private onFinalResult: (transcript: string) => void,
    private onInterimResult: (transcript: string) => void,
    private onError: (errorMsg: string) => void,
    private onStateChange: (listening: boolean) => void,
    /** Called instead of onError when live streaming is unavailable (e.g. no quota). */
    private onUnavailable: (reason: string) => void
  ) {}

  async start(stream: MediaStream, lang = 'en-IN', model = '') {
    try {
      const res = await fetch(`${API_BASE}/api/speech/live/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ language: lang, model: model || undefined }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || !body.session_id) {
        this.ended = true;
        this.onUnavailable(body.error || `Could not start live transcription (${res.status})`);
        return;
      }
      this.sessionId = body.session_id;
      // The session must be consumed right away or RAGSUITE drops it after ~10 s
      void this.readEvents(body.session_id);

      const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.audioCtx = new Ctx();
      this.source = this.audioCtx.createMediaStreamSource(stream);
      this.processor = this.audioCtx.createScriptProcessor(4096, 1, 1);
      const rate = this.audioCtx.sampleRate;
      this.processor.onaudioprocess = (e) => {
        if (!this.active) return;
        const pcm = floatToInt16(downsample(e.inputBuffer.getChannelData(0), rate));
        this.pushAudio(pcm);
      };
      this.source.connect(this.processor);
      this.processor.connect(this.audioCtx.destination);
      this.active = true;
      this.onStateChange(true);
    } catch (e) {
      this.ended = true;
      this.onUnavailable(`Live transcription failed to start: ${e}`);
    }
  }

  private pushAudio(pcm: Int16Array) {
    const id = this.sessionId;
    if (!id) return;
    const body = pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.byteLength) as ArrayBuffer;
    this.sendQueue = this.sendQueue.then(() =>
      fetch(`${API_BASE}/api/speech/live/${id}/audio`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body,
      }).then(() => undefined, () => undefined)
    );
  }

  private async readEvents(id: string) {
    try {
      const res = await fetch(`${API_BASE}/api/speech/live/${id}/events`, { signal: this.abort.signal });
      if (!res.ok || !res.body) throw new Error(`Event stream failed (${res.status})`);
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (line) this.handleEvent(line);
        }
      }
    } catch (e) {
      if (!this.abort.signal.aborted && !this.ended) this.onError(e instanceof Error ? e.message : String(e));
    } finally {
      this.onInterimResult('');
      if (this.active) {
        // The session ended on its own (silence timeout, server limit...)
        this.teardownAudio();
        this.onStateChange(false);
      }
      this.ended = true;
    }
  }

  private handleEvent(line: string) {
    let ev: { event?: string; text?: string; code?: string; is_fatal?: boolean; message?: string };
    try {
      ev = JSON.parse(line);
    } catch {
      return;
    }
    switch (ev.event) {
      case 'transcript.partial':
        this.onInterimResult(ev.text || '');
        break;
      case 'transcript.final':
        this.onInterimResult('');
        if (ev.text?.trim()) this.onFinalResult(ev.text);
        break;
      case 'error': {
        const msg = ev.message || 'Live transcription error';
        const unavailable = ev.code === 'insufficient_quota' || ev.code === 'invalid_config';
        if (ev.is_fatal) {
          this.ended = true;
          this.teardownAudio();
          this.active = false;
          if (unavailable) this.onUnavailable(msg);
          else {
            this.onError(msg);
            this.onStateChange(false);
          }
        } else {
          this.onError(msg);
        }
        break;
      }
    }
  }

  private teardownAudio() {
    this.active = false;
    this.processor?.disconnect();
    this.source?.disconnect();
    if (this.processor) this.processor.onaudioprocess = null;
    this.processor = null;
    this.source = null;
    if (this.audioCtx && this.audioCtx.state !== 'closed') this.audioCtx.close().catch(() => {});
    this.audioCtx = null;
  }

  stop() {
    const id = this.sessionId;
    const wasActive = this.active;
    this.teardownAudio();
    if (id && wasActive && !this.ended) {
      // Let queued audio go out, then ask for the final transcript; the event stream closes itself
      this.sendQueue = this.sendQueue.then(() =>
        fetch(`${API_BASE}/api/speech/live/${id}/end`, { method: 'POST' }).then(() => undefined, () => undefined)
      );
      setTimeout(() => {
        this.abort.abort();
        fetch(`${API_BASE}/api/speech/live/${id}/stop`, { method: 'POST' }).catch(() => undefined);
      }, 5000);
    } else {
      this.abort.abort();
    }
    this.onStateChange(false);
  }
}
