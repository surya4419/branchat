/**
 * Helpers for recorded speech. Gemini tends to invent text when given silence, so silent
 * recordings are detected and never sent for transcription.
 */

/** Below this root-mean-square level (on a 0..1 scale) a recording is treated as silence. */
export const SILENCE_RMS = 0.01;

/**
 * Root-mean-square level of a 16-bit PCM WAV file, or null if the buffer is not a WAV file
 * this function understands (then the caller should not assume anything).
 */
export function wavRms(buffer: Buffer): number | null {
  if (buffer.length < 44 || buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
    return null;
  }
  let offset = 12;
  let bitsPerSample = 0;
  let format = 0;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (id === 'fmt ') {
      format = buffer.readUInt16LE(start);
      bitsPerSample = buffer.readUInt16LE(start + 14);
    } else if (id === 'data') {
      if (format !== 1 || bitsPerSample !== 16) return null;
      const end = Math.min(buffer.length, start + size);
      let sum = 0;
      let count = 0;
      for (let i = start; i + 1 < end; i += 2) {
        const sample = buffer.readInt16LE(i) / 32768;
        sum += sample * sample;
        count++;
      }
      return count === 0 ? 0 : Math.sqrt(sum / count);
    }
    offset = start + size + (size % 2);
  }
  return null;
}
