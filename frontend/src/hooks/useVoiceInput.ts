import { useState, useRef, useCallback, useEffect } from 'react';
import { voiceApi } from '../lib/api';

interface UseVoiceInputProps {
  /** Called with the transcribed text once recording stops and Gemini has transcribed it. */
  onTranscript: (text: string) => void;
  onError?: (error: string) => void;
}

const TARGET_SAMPLE_RATE = 16000;
/** Recordings quieter than this (root-mean-square, 0..1) are treated as silence and not sent. */
const SILENCE_RMS = 0.01;

function rms(samples: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  return samples.length ? Math.sqrt(sum / samples.length) : 0;
}
const MAX_RECORDING_MS = 4 * 60 * 1000;

/** Encode mono float samples as a 16-bit PCM WAV file. */
function encodeWav(samples: Float32Array, sampleRate: number): Blob {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const write = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };

  write(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  write(8, 'WAVE');
  write(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  write(36, 'data');
  view.setUint32(40, samples.length * 2, true);

  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Blob([buffer], { type: 'audio/wav' });
}

/**
 * Decode a recording and resample it to 16 kHz mono WAV, a format Gemini accepts everywhere.
 * Returns null when the recording is silent.
 */
async function toWav(recording: Blob): Promise<Blob | null> {
  const arrayBuffer = await recording.arrayBuffer();
  const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const context = new AudioCtx();
  try {
    const decoded = await context.decodeAudioData(arrayBuffer);
    const length = Math.ceil(decoded.duration * TARGET_SAMPLE_RATE);
    const offline = new OfflineAudioContext(1, length, TARGET_SAMPLE_RATE);
    const source = offline.createBufferSource();
    source.buffer = decoded;
    source.connect(offline.destination);
    source.start();
    const rendered = await offline.startRendering();
    const samples = rendered.getChannelData(0);
    if (rms(samples) < SILENCE_RMS) return null;
    return encodeWav(samples, TARGET_SAMPLE_RATE);
  } finally {
    await context.close();
  }
}

/**
 * Voice input: records from the microphone, then sends the audio to the backend,
 * which transcribes it with Gemini.
 */
export function useVoiceInput({ onTranscript, onError }: UseVoiceInputProps) {
  const [isRecording, setIsRecording] = useState(false);
  const [isTranscribing, setIsTranscribing] = useState(false);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const timeoutRef = useRef<number | null>(null);

  const releaseMicrophone = useCallback(() => {
    if (timeoutRef.current) window.clearTimeout(timeoutRef.current);
    timeoutRef.current = null;
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
  }, []);

  useEffect(() => releaseMicrophone, [releaseMicrophone]);

  const stopRecording = useCallback(() => {
    const recorder = recorderRef.current;
    if (recorder && recorder.state !== 'inactive') recorder.stop();
  }, []);

  const startRecording = useCallback(async () => {
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      onError?.('Voice input is not supported in this browser.');
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      chunksRef.current = [];

      const recorder = new MediaRecorder(stream);
      recorderRef.current = recorder;

      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunksRef.current.push(event.data);
      };

      recorder.onstop = async () => {
        setIsRecording(false);
        releaseMicrophone();
        const recording = new Blob(chunksRef.current, { type: recorder.mimeType });
        chunksRef.current = [];
        if (recording.size === 0) return;

        setIsTranscribing(true);
        try {
          const wav = await toWav(recording);
          const text = wav ? await voiceApi.transcribe(wav) : '';
          if (text) onTranscript(text);
          else onError?.('No speech was detected. Please try again.');
        } catch (error) {
          onError?.(error instanceof Error ? error.message : 'Voice transcription failed.');
        } finally {
          setIsTranscribing(false);
        }
      };

      recorder.start();
      setIsRecording(true);
      timeoutRef.current = window.setTimeout(stopRecording, MAX_RECORDING_MS);
    } catch (error) {
      releaseMicrophone();
      const denied = error instanceof DOMException && error.name === 'NotAllowedError';
      onError?.(denied ? 'Microphone access was denied.' : 'Could not start recording.');
    }
  }, [onError, onTranscript, releaseMicrophone, stopRecording]);

  return { isRecording, isTranscribing, startRecording, stopRecording };
}
