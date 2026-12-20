// Minimal PCM 16-bit WAV encoder (stereo or mono Float32 channels -> Uint8Array).

export function encodeWav(channels, sampleRate) {
  const numChannels = Math.max(1, channels.length);
  const numFrames = channels[0] ? channels[0].length : 0;
  const bytesPerSample = 2;
  const blockAlign = numChannels * bytesPerSample;
  const dataSize = numFrames * blockAlign;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);
  const writeStr = (offset, str) => {
    for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM fmt chunk size
  view.setUint16(20, 1, true); // format = PCM
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true); // byte rate
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true); // bits per sample
  writeStr(36, 'data');
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (let i = 0; i < numFrames; i++) {
    for (let c = 0; c < numChannels; c++) {
      let s = channels[c][i] || 0;
      s = Math.max(-1, Math.min(1, s));
      // Asymmetric scaling gives slightly more headroom on positive peaks.
      const int16 = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
      view.setInt16(offset, Math.max(-32768, Math.min(32767, int16)), true);
      offset += 2;
    }
  }
  return new Uint8Array(buffer);
}

/** Parse a PCM WAV byte array (used by tests and sanity checks). */
export function decodeWav(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (o) => String.fromCharCode(view.getUint8(o), view.getUint8(o + 1), view.getUint8(o + 2), view.getUint8(o + 3));
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new Error('Not a WAV file');
  let offset = 12;
  let fmt = null;
  let data = null;
  let dataOffset = 0; // byte offset of PCM payload relative to the start of `bytes`
  while (offset + 8 <= bytes.length) {
    const id = tag(offset);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (id === 'fmt ') {
      fmt = {
        audioFormat: view.getUint16(body, true),
        channels: view.getUint16(body + 2, true),
        sampleRate: view.getUint32(body + 4, true),
        byteRate: view.getUint32(body + 8, true),
        blockAlign: view.getUint16(body + 12, true),
        bitsPerSample: view.getUint16(body + 14, true),
      };
    } else if (id === 'data') {
      data = bytes.subarray(body, Math.min(bytes.length, body + size));
      dataOffset = body;
    }
    offset = body + size + (size % 2);
  }
  if (!fmt || !data) throw new Error('Missing fmt or data chunk');
  if (fmt.bitsPerSample !== 16) throw new Error(`Unsupported bit depth: ${fmt.bitsPerSample}`);
  const frames = Math.floor(data.length / fmt.blockAlign);
  const channels = [];
  for (let c = 0; c < fmt.channels; c++) channels.push(new Float32Array(frames));
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < fmt.channels; c++) {
      const p = dataOffset + i * fmt.blockAlign + c * 2;
      channels[c][i] = view.getInt16(p, true) / 32768;
    }
  }
  return { ...fmt, frames, durationSec: frames / fmt.sampleRate, channels };
}
