const CODEC = "vp8";
const MICROS_PER_SECOND = 1_000_000;
const NANOS_PER_SECOND = 1_000_000_000;
const NANOS_PER_TICK = 100_000;
const AUDIO_RATE = 48_000;
const AUDIO_CHANNELS = 2;
const AUDIO_PACKET_MICROS = 20_000;
const AUDIO_PACKET_SAMPLES = AUDIO_RATE * AUDIO_PACKET_MICROS / MICROS_PER_SECOND;
const MAX_QUEUED_FRAMES = 8;
const textEncoder = new TextEncoder();

function unsignedBytes(value, width) {
  const bytes = new Uint8Array(width ?? Math.max(1, Math.ceil(Math.log2(value + 1) / 8)));
  for (let i = bytes.length - 1; i >= 0; i--) {
    bytes[i] = value % 256;
    value = Math.floor(value / 256);
  }
  return bytes;
}

function elementHeader(id, size) {
  let width = 1;
  // The all-ones size value is reserved for elements of unknown length.
  while (size >= 2 ** (7 * width) - 1) width++;
  const idBytes = unsignedBytes(id);
  const sizeBytes = unsignedBytes(size, width);
  sizeBytes[0] |= 1 << (8 - width);
  const header = new Uint8Array(idBytes.length + sizeBytes.length);
  header.set(idBytes);
  header.set(sizeBytes, idBytes.length);
  return header;
}

function element(id, ...children) {
  const size = children.reduce((total, child) => total + child.byteLength, 0);
  const header = elementHeader(id, size);
  const bytes = new Uint8Array(header.length + size);
  bytes.set(header);
  let offset = header.length;
  for (const child of children) {
    bytes.set(child, offset);
    offset += child.byteLength;
  }
  return bytes;
}

function numberElement(id, value, width) {
  return element(id, unsignedBytes(value, width));
}

function stringElement(id, value) {
  return element(id, textEncoder.encode(value));
}

function floatBytes(value) {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setFloat64(0, value);
  return bytes;
}

function opusTrack(description, preSkip) {
  return element(0xae,
    numberElement(0xd7, 2), numberElement(0x73c5, 2), numberElement(0x83, 2),
    numberElement(0x9c, 0), stringElement(0x86, "A_OPUS"), element(0x63a2, description),
    numberElement(0x56aa, Math.round(preSkip * NANOS_PER_SECOND / AUDIO_RATE)),
    numberElement(0x56bb, 80_000_000),
    element(0xe1, element(0xb5, floatBytes(AUDIO_RATE)), numberElement(0x9f, AUDIO_CHANNELS)),
  );
}

function makeSeekHead(entries) {
  return element(0x114d9b74, ...entries.map(([id, offset]) => element(0x4dbb,
    element(0x53ab, unsignedBytes(id)),
    // Fix the position width so filling in offsets cannot shift subsequent data.
    numberElement(0x53ac, offset, 8),
  )));
}

// Keep compressed packets for the audio/video merge. Silent exports can
// assemble each cluster on receipt because they already arrive in order.
class WebmVideo {
  constructor(width, height, fps, audio) {
    this.width = width;
    this.height = height;
    this.fps = fps;
    this.clusters = [];
    this.cues = [];
    this.clusterParts = [];
    this.clusterTime = 0;
    this.clusterLength = 0;
    this.clusterOffset = 0;
    this.videoPackets = audio ? [] : null;
    this.audioPackets = audio ? [] : null;
  }

  addChunk(chunk, track = 1) {
    const list = track === 1 ? this.videoPackets : this.audioPackets;
    // Opus packets have a fixed duration and originate from contiguous PCM.
    const timestampMicros = track === 1 ? chunk.timestamp : list.length * AUDIO_PACKET_MICROS;
    const timestamp = Math.round(timestampMicros * 1000 / NANOS_PER_TICK);
    const key = chunk.type === "key";
    const blockHeader = elementHeader(0xa3, 4 + chunk.byteLength);
    const block = new Uint8Array(blockHeader.length + 4 + chunk.byteLength);
    block.set(blockHeader);
    const start = blockHeader.length;
    block[start] = 0x80 | track;
    block[start + 3] = key ? 0x80 : 0;
    chunk.copyTo(block.subarray(start + 4));
    const packet = { block, start, timestamp, cue: key && track === 1 };
    if (list) list.push(packet);
    else this.addPacket(packet);
  }

  addPacket({ block, start, timestamp, cue }, discardNanos = 0) {
    if (!this.clusterLength || cue || timestamp - this.clusterTime > 32767) {
      this.flushCluster();
      this.clusterTime = timestamp;
      const timecode = numberElement(0xe7, timestamp);
      this.clusterParts.push(timecode);
      this.clusterLength = timecode.byteLength;
      if (cue) this.cues.push({ timestamp, offset: this.clusterOffset });
    }

    new DataView(block.buffer).setInt16(start + 1, timestamp - this.clusterTime);
    // DiscardPadding is a signed integer on a BlockGroup. Only the final
    // Opus packet needs one. Preserve its encoded payload and relative time.
    let part = block;
    if (discardNanos > 0) {
      block[0] = 0xa1;
      block[start + 3] = 0;
      part = element(0xa0, block, numberElement(0x75a2, discardNanos, 4));
    }
    this.clusterLength += part.byteLength;
    this.clusterParts.push(part);
  }

  async interleave(audio, checkOpen) {
    const wantedSamples = audio.samples + audio.preSkip;
    const packetCount = Math.ceil(wantedSamples / AUDIO_PACKET_SAMPLES);
    if (this.audioPackets.length < packetCount) throw new Error("The audio encoder ended before the clip.");
    const discardNanos = Math.round((packetCount * AUDIO_PACKET_SAMPLES - wantedSamples)
      * NANOS_PER_SECOND / AUDIO_RATE);
    let videoIndex = 0;
    let audioIndex = 0;
    while (videoIndex < this.videoPackets.length || audioIndex < packetCount) {
      const video = this.videoPackets[videoIndex];
      const sound = audioIndex < packetCount ? this.audioPackets[audioIndex] : null;
      if (video && (!sound || video.timestamp <= sound.timestamp)) {
        this.addPacket(video);
        this.videoPackets[videoIndex++] = null;
      } else {
        this.addPacket(sound, ++audioIndex === packetCount ? discardNanos : 0);
        this.audioPackets[audioIndex - 1] = null;
      }
      if ((videoIndex + audioIndex) % 4096 === 0) {
        await new Promise(resolve => setTimeout(resolve, 0));
        checkOpen();
      }
    }
    this.videoPackets.length = 0;
    this.audioPackets.length = 0;
  }

  flushCluster() {
    if (!this.clusterLength) return;
    const header = elementHeader(0x1f43b675, this.clusterLength);
    this.clusters.push(new Blob([header, ...this.clusterParts]));
    this.clusterOffset += header.byteLength + this.clusterLength;
    this.clusterParts.length = 0;
    this.clusterLength = 0;
  }

  async finish(frameCount, audio, checkOpen) {
    if (audio) await this.interleave(audio, checkOpen);
    this.flushCluster();
    const header = element(0x1a45dfa3,
      numberElement(0x4286, 1), numberElement(0x42f7, 1),
      numberElement(0x42f2, 4), numberElement(0x42f3, 8),
      stringElement(0x4282, "webm"),
      numberElement(0x4287, 2), numberElement(0x4285, 2),
    );
    const duration = floatBytes(frameCount * NANOS_PER_SECOND / this.fps / NANOS_PER_TICK);
    const infoId = 0x1549a966;
    const trackId = 0x1654ae6b;
    const cuesId = 0x1c53bb6b;
    const info = element(infoId,
      numberElement(0x2ad7b1, NANOS_PER_TICK), element(0x4489, duration),
      stringElement(0x4d80, "Killfield TAS"), stringElement(0x5741, "Killfield TAS"),
    );
    const videoTrack = element(0xae,
      numberElement(0xd7, 1), numberElement(0x73c5, 1), numberElement(0x83, 1),
      numberElement(0x9c, 0), stringElement(0x86, "V_VP8"),
      numberElement(0x23e383, Math.round(NANOS_PER_SECOND / this.fps)),
      element(0xe0, numberElement(0xb0, this.width), numberElement(0xba, this.height)),
    );
    const tracks = audio ? element(trackId, videoTrack, opusTrack(audio.description, audio.preSkip))
      : element(trackId, videoTrack);
    const seekHeadLength = makeSeekHead([[infoId, 0], [trackId, 0], [cuesId, 0]]).length;
    const firstCluster = seekHeadLength + info.length + tracks.length;
    const cuesOffset = firstCluster + this.clusterOffset;
    const seekHead = makeSeekHead([
      [infoId, seekHeadLength], [trackId, seekHeadLength + info.length], [cuesId, cuesOffset],
    ]);
    // Cues can number in the thousands, so avoid spreading them into a call.
    const cuePoints = this.cues.map(({ timestamp, offset }) => element(0xbb,
      numberElement(0xb3, timestamp),
      element(0xb7, numberElement(0xf7, 1), numberElement(0xf1, firstCluster + offset)),
    ));
    const cueLength = cuePoints.reduce((total, point) => total + point.byteLength, 0);
    const cueHeader = elementHeader(cuesId, cueLength);
    const segmentHeader = elementHeader(0x18538067, cuesOffset + cueHeader.length + cueLength);
    return new Blob([header, segmentHeader, seekHead, info, tracks,
      ...this.clusters, cueHeader, ...cuePoints], { type: "video/webm" });
  }

  clear() {
    this.clusterParts.length = 0;
    this.clusters.length = 0;
    this.cues.length = 0;
    if (this.videoPackets) this.videoPackets.length = 0;
    if (this.audioPackets) this.audioPackets.length = 0;
  }
}

const RENDER_HEADER_SLOTS = 18;
const RENDER_PAINT_SLOTS = 12 * 10;
const RENDER_HEADER = RENDER_HEADER_SLOTS + RENDER_PAINT_SLOTS;

function frozenRoundKey(buf) {
  if (!buf || buf.length < RENDER_HEADER) return "";
  const nWalls = buf[5] | 0;
  const nTanks = buf[6] | 0;
  const tankBase = RENDER_HEADER + nWalls * 4;
  if (nWalls < 0 || nTanks < 0 || buf.length < tankBase + nTanks * 6) return "";
  // Across all 54 frozen frames of a round, maze walls, scores, round number
  // and tank poses are bit-identical because tank_update() returns immediately
  // while frozen. Hashing them uniquely identifies this exact frozen scene.
  let h = 2166136261 >>> 0;
  const mix = (v) => {
    const q = Math.round((v || 0) * 100) | 0;
    h ^= q & 0xff; h = Math.imul(h, 16777619) >>> 0;
    h ^= (q >>> 8) & 0xff; h = Math.imul(h, 16777619) >>> 0;
    h ^= (q >>> 16) & 0xff; h = Math.imul(h, 16777619) >>> 0;
    h ^= (q >>> 24) & 0xff; h = Math.imul(h, 16777619) >>> 0;
  };
  mix(buf[0]); mix(buf[1]); mix(buf[2]); mix(nWalls); mix(nTanks);
  mix(buf[9]); mix(buf[10]); mix(buf[11]); mix(buf[12]);
  for (let i = 0; i < nWalls * 4; i++) mix(buf[RENDER_HEADER + i]);
  for (let i = 0; i < nTanks * 6; i++) mix(buf[tankBase + i]);
  return `${buf[9] | 0}:${nWalls}:${nTanks}:${h.toString(16)}`;
}

/** Tracks frozen bullets per round purely for visual rendering across ALL modes
 *  (Watch, Play, Step Play, History Replay, TAS playback/scrubbing, Video Export).
 *  Engine physics clears bullets at end_count == 0, four frozen frames (160 ms)
 *  before NewRound; restoring them visually avoids premature bullet disappearance
 *  without perturbing simulation determinism. */
export class FrozenBulletTracker {
  constructor(maxEntries = 128) {
    this._maxEntries = Math.max(8, maxEntries | 0);
    this._map = new Map();
  }

  clear() {
    this._map.clear();
  }

  observe(buf) {
    if (!buf || buf.length < RENDER_HEADER || buf[14] <= 0.5 || buf[13] <= 0.5) return;
    const nWalls = buf[5] | 0;
    const nTanks = buf[6] | 0;
    const nBullets = buf[7] | 0;
    const bulletBase = RENDER_HEADER + nWalls * 4 + nTanks * 6;
    if (nWalls < 0 || nTanks < 0 || nBullets < 0 || buf.length < bulletBase + nBullets * 2) return;
    const key = frozenRoundKey(buf);
    if (!key) return;
    if (nBullets === 0) {
      this._map.delete(key);
      return;
    }
    const bullets = buf.slice(bulletBase, bulletBase + nBullets * 2);
    if (this._map.has(key)) this._map.delete(key);
    this._map.set(key, bullets);
    while (this._map.size > this._maxEntries) {
      const oldest = this._map.keys().next().value;
      this._map.delete(oldest);
    }
  }

  apply(buf, fallbackPrev = null) {
    if (!buf || buf.length < RENDER_HEADER || buf[14] <= 0.5) return buf;
    if (buf[13] > 0.5) {
      this.observe(buf);
      return buf;
    }
    if ((buf[7] | 0) > 0) return buf;
    const nWalls = buf[5] | 0;
    const nTanks = buf[6] | 0;
    const bulletBase = RENDER_HEADER + nWalls * 4 + nTanks * 6;
    if (nWalls < 0 || nTanks < 0 || buf.length < bulletBase) return buf;
    const key = frozenRoundKey(buf);
    let bullets = key ? this._map.get(key) : null;
    if ((!bullets || !bullets.length) && fallbackPrev?.frozen && fallbackPrev.round === buf[9] && fallbackPrev.bullets?.length > 0) {
      bullets = new Float32Array(fallbackPrev.bullets.length * 2);
      for (let i = 0; i < fallbackPrev.bullets.length; i++) {
        bullets[i * 2] = fallbackPrev.bullets[i].x;
        bullets[i * 2 + 1] = fallbackPrev.bullets[i].y;
      }
      if (key) {
        this._map.set(key, bullets);
        while (this._map.size > this._maxEntries) {
          const oldest = this._map.keys().next().value;
          this._map.delete(oldest);
        }
      }
    }
    if (!bullets || !bullets.length) return buf;
    const out = new Float32Array(bulletBase + bullets.length);
    out.set(buf.subarray(0, bulletBase), 0);
    out[7] = bullets.length / 2;
    out.set(bullets, bulletBase);
    return out;
  }
}

/** The engine clears bullets on end_count == 0, four frozen frames before
 *  NewRound (NUMBEROFFRAMESBEFORERESET). Keep frozen bullets visible in the
 *  exported video right up to the exact map transition frame. */
export function preserveFrozenBullets(world, prevWorld) {
  if (!prevWorld || world[14] <= 0.5 || prevWorld[14] <= 0.5) return world;
  if (world[9] !== prevWorld[9] || world[7] > 0 || prevWorld[7] <= 0) return world;
  const out = prevWorld.slice();
  out[4] = world[4];
  out[8] = world[8];
  out[13] = world[13];
  return out;
}

export async function createTasVideoEncoder({
  width, height, fps = 25, bitrate = Math.round(width * height * fps * 0.24), signal, audio = false,
}) {
  signal?.throwIfAborted();
  if (typeof VideoEncoder !== "function" || typeof VideoFrame !== "function") {
    throw new DOMException("This browser does not support WebCodecs video encoding.", "NotSupportedError");
  }
  if (audio && (typeof AudioEncoder !== "function" || typeof AudioData !== "function")) {
    throw new DOMException("This browser does not support WebCodecs audio encoding.", "NotSupportedError");
  }
  if (![width, height, fps, bitrate].every(value => Number.isInteger(value) && value > 0) || fps > 240) {
    throw new RangeError("Invalid video dimensions, frame rate, or bitrate.");
  }
  const config = { codec: CODEC, width, height, framerate: fps, bitrate, latencyMode: "quality" };
  const audioConfig = {
    codec: "opus", sampleRate: AUDIO_RATE, numberOfChannels: AUDIO_CHANNELS, bitrate: 128_000,
    opus: { format: "opus", frameDuration: AUDIO_PACKET_MICROS },
  };
  const [videoSupport, audioSupport] = await Promise.all([
    VideoEncoder.isConfigSupported(config), audio ? AudioEncoder.isConfigSupported(audioConfig) : null,
  ]);
  signal?.throwIfAborted();
  if (!videoSupport.supported) throw new DOMException("VP8 encoding is unavailable at this resolution.", "NotSupportedError");
  if (audio && !audioSupport.supported) throw new DOMException("Opus audio encoding is unavailable.", "NotSupportedError");

  const video = new WebmVideo(width, height, fps, audio);
  const timestamp = frameIndex => Math.round(frameIndex * MICROS_PER_SECOND / fps);
  const keyFrameInterval = fps * 2;
  let submitted = 0;
  let emitted = 0;
  let submittedSamples = 0;
  let description, preSkip = 0;
  let cachedFrame;
  let audioEncoder;
  let stopped = false;
  let finishing = false;
  let failure;
  let queueWaiter;

  function wakeQueue() {
    const waiter = queueWaiter;
    queueWaiter = undefined;
    waiter?.();
  }

  function close() {
    if (stopped) return;
    stopped = true;
    signal?.removeEventListener("abort", close);
    encoder.removeEventListener("dequeue", wakeQueue);
    if (encoder.state !== "closed") encoder.close();
    if (audioEncoder) {
      audioEncoder.removeEventListener("dequeue", wakeQueue);
      if (audioEncoder.state !== "closed") audioEncoder.close();
    }
    cachedFrame?.close();
    cachedFrame = undefined;
    video.clear();
    wakeQueue();
  }

  function fail(error) {
    failure = error;
    close();
  }

  function checkOpen() {
    signal?.throwIfAborted();
    if (failure) throw failure;
    if (stopped) throw new DOMException("The video encoder is closed.", "InvalidStateError");
  }

  async function waitForQueue(codec) {
    while (codec.encodeQueueSize >= MAX_QUEUED_FRAMES) {
      await new Promise(resolve => { queueWaiter = resolve; });
      checkOpen();
    }
  }

  function submitAudio(pcm, offset) {
    const numberOfFrames = pcm.length / AUDIO_CHANNELS;
    const data = new AudioData({ format: "f32", sampleRate: AUDIO_RATE, numberOfFrames,
      numberOfChannels: AUDIO_CHANNELS, timestamp: Math.round(offset * MICROS_PER_SECOND / AUDIO_RATE), data: pcm });
    try { audioEncoder.encode(data); }
    finally { data.close(); }
  }

  const encoder = new VideoEncoder({
    output(chunk) {
      if (stopped) return;
      try {
        if (chunk.timestamp !== timestamp(emitted) || (!emitted && chunk.type !== "key")) {
          throw new Error("The video encoder skipped or reordered a TAS frame.");
        }
        video.addChunk(chunk);
        emitted++;
      } catch (error) {
        fail(error);
      }
    },
    error: fail,
  });
  try {
    encoder.configure(config);
    encoder.addEventListener("dequeue", wakeQueue);
    if (audio) {
      audioEncoder = new AudioEncoder({
        output(chunk, metadata) {
          if (stopped) return;
          try {
            const header = metadata?.decoderConfig?.description;
            if (!description && header) {
              const bytes = ArrayBuffer.isView(header)
                ? new Uint8Array(header.buffer, header.byteOffset, header.byteLength)
                : new Uint8Array(header);
              if (bytes.length < 19 || String.fromCharCode(...bytes.subarray(0, 8)) !== "OpusHead"
                || bytes[9] !== AUDIO_CHANNELS) throw new Error("Invalid Opus channel metadata.");
              description = bytes.slice();
              preSkip = new DataView(description.buffer).getUint16(10, true);
            }
            if (chunk.duration != null && chunk.duration !== AUDIO_PACKET_MICROS) {
              throw new Error("Unexpected Opus packet duration.");
            }
            video.addChunk(chunk, 2);
          } catch (error) { fail(error); }
        },
        error: fail,
      });
      audioEncoder.configure(audioConfig);
      audioEncoder.addEventListener("dequeue", wakeQueue);
    }
    signal?.addEventListener("abort", close, { once: true });
  } catch (error) {
    close();
    throw error;
  }

  return {
    // Append sequentially after drawing each complete game frame. An exact
    // visual repeat can keep the prior bitmap while using a fresh timestamp.
    async addFrame(canvas, { reuse = false } = {}) {
      checkOpen();
      if (finishing || queueWaiter) throw new DOMException("The video encoder is busy.", "InvalidStateError");
      if (canvas.width !== width || canvas.height !== height) throw new RangeError("The video frame size changed.");
      if (encoder.encodeQueueSize >= MAX_QUEUED_FRAMES) await waitForQueue(encoder);
      const time = timestamp(submitted);
      const previous = reuse ? cachedFrame : null;
      const frame = new VideoFrame(previous ?? canvas, { timestamp: time, duration: timestamp(submitted + 1) - time });
      try {
        encoder.encode(frame, { keyFrame: submitted % keyFrameInterval === 0 });
        submitted++;
        if (!previous) {
          cachedFrame?.close();
          cachedFrame = frame;
        }
      } finally {
        if (frame !== cachedFrame) frame.close();
      }
    },
    // Supply contiguous, interleaved stereo PCM at 48 kHz in modest blocks.
    async addAudio(pcm) {
      checkOpen();
      if (!audioEncoder) throw new DOMException("No audio track is configured.", "InvalidStateError");
      if (finishing || queueWaiter) throw new DOMException("The video encoder is busy.", "InvalidStateError");
      if (!(pcm instanceof Float32Array) || !pcm.length || pcm.length % AUDIO_CHANNELS) {
        throw new TypeError("Expected interleaved stereo Float32Array audio.");
      }
      if (audioEncoder.encodeQueueSize >= MAX_QUEUED_FRAMES) await waitForQueue(audioEncoder);
      submitAudio(pcm, submittedSamples);
      submittedSamples += pcm.length / AUDIO_CHANNELS;
    },
    async finish() {
      checkOpen();
      if (finishing || queueWaiter) throw new DOMException("The video encoder is busy.", "InvalidStateError");
      if (!submitted) throw new RangeError("The video contains no frames.");
      finishing = true;
      try {
        if (audioEncoder) {
          const expectedSamples = Math.round(submitted * AUDIO_RATE / fps);
          if (submittedSamples !== expectedSamples) throw new RangeError("Audio length does not match the video.");
          // Feed enough silence to drain Opus lookahead even if the encoder
          // pads only to its next full packet. Muxing discards unused samples.
          submitAudio(new Float32Array(AUDIO_PACKET_SAMPLES * AUDIO_CHANNELS), submittedSamples);
        }
        try {
          await Promise.all([encoder.flush(), audioEncoder?.flush()]);
        } catch (error) {
          checkOpen();
          throw error;
        }
        checkOpen();
        if (emitted !== submitted) throw new Error(`The video encoder returned ${emitted} of ${submitted} TAS frames.`);
        if (audioEncoder && !description) throw new Error("The audio encoder returned no Opus metadata.");
        return await video.finish(emitted, audioEncoder ? { description, preSkip, samples: submittedSamples } : null, checkOpen);
      } finally {
        close();
      }
    },
    close,
  };
}
