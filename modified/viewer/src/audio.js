/**
 * Small Web Audio soundboard for simulation events.
 *
 * Ported verbatim from killfield/src/audio.js — pure Web Audio glue with no
 * engine dependency. Browsers do not allow a page to start audio until the
 * user interacts with it, so unlock() is deliberately separate from
 * playEvent(). The main module calls it from pointer/keyboard handlers and
 * game events remain synchronous.
 */

const FILES = {
  fire: [new URL("../assets/audio/fire.wav", import.meta.url)],
  destroy: [
    new URL("../assets/audio/destroy.wav", import.meta.url),
    new URL("../assets/audio/destroy-2.wav", import.meta.url),
    new URL("../assets/audio/destroy-3.wav", import.meta.url),
  ],
  expire: [new URL("../assets/audio/expire.wav", import.meta.url)],
};

const GAINS = {
  fire: 0.48,
  // The three destruction samples are deliberately layered. Keep each layer
  // below the single-effect gain so their sum retains headroom.
  destroy: 0.34,
  expire: 0.35,
};

// kf_step ABI. Destruction uses all three samples, as in live playback.
export const SOUND_EVENTS = [[2, "fire"], [16, "destroy"], [32, "expire"]];
export const SOUND_EVENT_MASK = SOUND_EVENTS.reduce((mask, [flag]) => mask | flag, 0);
export const VIDEO_AUDIO_RATE = 48_000;

async function loadBuffers(context, fetcher, buffers) {
  await Promise.all(Object.entries(FILES).flatMap(([kind, urls]) =>
    urls.map(async (url, index) => {
      const response = await fetcher(url);
      if (!response.ok) throw new Error(`Could not load sound: ${url}`);
      const data = await response.arrayBuffer();
      buffers.set(`${kind}:${index}`, await context.decodeAudioData(data));
    })));
}

let exportEffects;
export function loadVideoSoundEffects() {
  exportEffects ??= (async () => {
    const context = new OfflineAudioContext(2, 1, VIDEO_AUDIO_RATE);
    const buffers = new Map();
    await loadBuffers(context, fetch, buffers);
    return SOUND_EVENTS.map(([flag, kind]) => ({
      flag, gain: GAINS[kind], clips: FILES[kind].map((_, index) => {
        const buffer = buffers.get(`${kind}:${index}`);
        return [buffer.getChannelData(0), buffer.getChannelData(buffer.numberOfChannels > 1 ? 1 : 0)];
      }),
    }));
  })().catch(error => { exportEffects = undefined; throw error; });
  return exportEffects;
}

/** Mix only the samples needed by the next Opus input block. Events are
 * ordered [sample offset, engine flags] pairs on the video timeline. */
export function* mixVideoAudio(events, effects, samples) {
  const blockSamples = VIDEO_AUDIO_RATE / 10;
  let nextEvent = 0;
  let playing = [];
  for (let start = 0; start < samples; start += blockSamples) {
    const end = Math.min(samples, start + blockSamples);
    const block = new Float32Array((end - start) * 2);
    while (nextEvent < events.length && events[nextEvent][0] < end) {
      const [at, flags] = events[nextEvent++];
      for (const { flag, gain, clips } of effects) {
        if (flags & flag) for (const [left, right] of clips) playing.push({ at, gain, left, right });
      }
    }
    for (const { at, gain, left, right } of playing) {
      const stop = Math.min(end, at + left.length);
      for (let sample = Math.max(start, at); sample < stop; sample++) {
        const dest = (sample - start) * 2;
        block[dest] += left[sample - at] * gain;
        block[dest + 1] += right[sample - at] * gain;
      }
    }
    if (playing.length) {
      for (let i = 0; i < block.length; i++) block[i] = Math.max(-1, Math.min(1, block[i]));
      playing = playing.filter(({ at, left }) => at + left.length > end);
    }
    yield block;
  }
}

export class SoundEffects {
  constructor({
    Context = globalThis.AudioContext || globalThis.webkitAudioContext,
    fetcher = (...args) => globalThis.fetch(...args),
  } = {}) {
    this.Context = Context;
    this.fetcher = fetcher;
    this.context = null;
    this.buffers = new Map();
    this.loadPromise = null;
    this.enabled = true;
  }

  /** Start the audio context from a user gesture and begin decoding assets. */
  unlock() {
    if (!this.Context) return;
    if (this.context === null) {
      this.context = new this.Context();
      this.loadPromise = this.load().catch(() => {
        // Audio is enhancement-only. A missing/unsupported asset must never
        // interrupt the fixed-step game loop.
      });
    }
    if (this.context.state === "suspended") this.context.resume().catch(() => {});
  }

  async load() {
    await loadBuffers(this.context, this.fetcher, this.buffers);
  }

  setEnabled(enabled) {
    this.enabled = !!enabled;
  }

  playEvent(event) {
    const kind = event[0];
    if (kind !== "fire" && kind !== "destroy" && kind !== "expire") return;
    this.play(kind);
  }

  play(kind) {
    if (!this.enabled || this.context === null || this.context.state !== "running") return;
    const variants = FILES[kind];
    if (kind === "destroy") {
      // Tank Trouble's destruction is a composite effect, not a choice among
      // three alternatives. Starting them on the same audio clock keeps the
      // attack aligned even when several simulation events arrive together.
      const when = this.context.currentTime;
      for (let index = 0; index < variants.length; index++) {
        this.playBuffer(kind, index, when);
      }
      return;
    }
    this.playBuffer(kind, 0);
  }

  playBuffer(kind, index, when = 0) {
    const buffer = this.buffers.get(`${kind}:${index}`);
    if (!buffer) return;

    const source = this.context.createBufferSource();
    const gain = this.context.createGain();
    source.buffer = buffer;
    gain.gain.value = GAINS[kind];
    source.connect(gain);
    gain.connect(this.context.destination);
    source.start(when);
  }
}
