// Microphone capture (raw samples for analysis) + optional recording.

let sharedCtx = null;
let workletReady = null;

/** One AudioContext for the whole app (iOS dislikes creating many). */
export function audioContext() {
  if (!sharedCtx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    sharedCtx = new AC({ latencyHint: 'interactive' });
  }
  return sharedCtx;
}

/** Call from a user gesture (tap) so iOS lets audio start. */
export async function unlockAudio() {
  const ctx = audioContext();
  if (ctx.state !== 'running') {
    try { await ctx.resume(); } catch { /* ignore */ }
  }
  return ctx;
}

function pickMime() {
  if (!window.MediaRecorder || !MediaRecorder.isTypeSupported) return '';
  for (const m of ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus']) {
    if (MediaRecorder.isTypeSupported(m)) return m;
  }
  return '';
}

export class Mic {
  constructor() {
    this.onSamples = null;   // (Float32Array) => void
    this.running = false;
  }

  get sampleRate() { return audioContext().sampleRate; }

  async start({ record = true } = {}) {
    const ctx = await unlockAudio();
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('This browser cannot access the microphone. Open the app over https in Safari or Chrome.');
    }
    // Music needs the raw signal: switch off voice processing.
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 1,
      },
    });
    this.source = ctx.createMediaStreamSource(this.stream);
    this.sink = ctx.createGain();
    this.sink.gain.value = 0;
    this.sink.connect(ctx.destination);

    let node = null;
    if (ctx.audioWorklet && window.AudioWorkletNode) {
      try {
        if (!workletReady) workletReady = ctx.audioWorklet.addModule(new URL('./capture-worklet.js', import.meta.url).href);
        await workletReady;
        node = new AudioWorkletNode(ctx, 'capture-processor', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1 });
        node.port.onmessage = (e) => { if (this.running && this.onSamples) this.onSamples(e.data); };
      } catch (err) {
        console.warn('AudioWorklet unavailable, using ScriptProcessor', err);
        workletReady = null;
        node = null;
      }
    }
    if (!node) {
      node = ctx.createScriptProcessor(2048, 1, 1);
      node.onaudioprocess = (e) => {
        if (this.running && this.onSamples) this.onSamples(new Float32Array(e.inputBuffer.getChannelData(0)));
      };
    }
    this.node = node;
    this.source.connect(node);
    node.connect(this.sink);

    this.chunks = [];
    this.recorder = null;
    this.mime = '';
    if (record && window.MediaRecorder) {
      this.mime = pickMime();
      try {
        this.recorder = new MediaRecorder(this.stream, this.mime ? { mimeType: this.mime } : undefined);
        this.recorder.ondataavailable = (e) => { if (e.data && e.data.size) this.chunks.push(e.data); };
        this.recorder.start(1000);
        this.mime = this.recorder.mimeType || this.mime;
      } catch (err) {
        console.warn('Recording unavailable', err);
        this.recorder = null;
      }
    }
    this.running = true;
  }

  /** Stops everything. Resolves to the recording {blob, mime} or null. */
  async stop() {
    this.running = false;
    let result = null;
    if (this.recorder && this.recorder.state !== 'inactive') {
      result = await new Promise((resolve) => {
        this.recorder.onstop = () => {
          const blob = new Blob(this.chunks, { type: this.mime || 'audio/mp4' });
          resolve(blob.size ? { blob, mime: blob.type } : null);
        };
        try { this.recorder.stop(); } catch { resolve(null); }
      });
    }
    try { this.source && this.source.disconnect(); } catch { /* ignore */ }
    try { this.node && this.node.disconnect(); } catch { /* ignore */ }
    try { this.sink && this.sink.disconnect(); } catch { /* ignore */ }
    if (this.node && this.node.port) this.node.port.onmessage = null;
    if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.node = null;
    return result;
  }
}
