// @ts-nocheck
/**
 * @file DiarizationSession.spec.ts
 * @description Integration tests for what {@link DiarizationSession.close}
 * leaves behind: a closed local session keeps no centroid and no enrolled
 * vector in its speaker cache.
 *
 * The session is built from the same classes, in the same order, as
 * {@link DiarizationEngine.startSession} builds a local session, so the test
 * holds the session's own {@link SpeakerEmbeddingCache} and can read it after
 * `close()`.
 */

import { describe, it, expect, vi } from 'vitest';
import { DiarizationSession } from '../src/DiarizationSession.js';
import { SpeakerEmbeddingCache } from '../src/SpeakerEmbeddingCache.js';
import { SlidingWindowExtractor } from '../src/SlidingWindowExtractor.js';
import { LocalDiarizationBackend } from '../src/LocalDiarizationBackend.js';
import type { AudioFrame } from '../src/types.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const SAMPLE_RATE = 16_000;

/** A local session with 100 ms chunks and 20 ms overlap, its cache and its extractor. */
function startLocalSession(threshold = 0.7) {
  const cache = new SpeakerEmbeddingCache(threshold);
  const extractor = new SlidingWindowExtractor(100, 20, SAMPLE_RATE);
  const backend = new LocalDiarizationBackend(cache, extractor);
  const session = new DiarizationSession({ kind: 'local', backend, cache, extractor });
  return { session, cache, extractor };
}

/** A sine burst of `durationMs` at `hz`. */
function sineFrame(hz: number, durationMs: number): AudioFrame {
  const n = Math.round((durationMs / 1000) * SAMPLE_RATE);
  const samples = new Float32Array(n);
  for (let i = 0; i < n; i++) samples[i] = Math.sin((2 * Math.PI * hz * i) / SAMPLE_RATE) * 0.5;
  return { samples, sampleRate: SAMPLE_RATE, timestamp: 0 };
}

/** A burst whose loudness rises across the frame, so its slices differ from a steady sine. */
function rampFrame(durationMs: number): AudioFrame {
  const n = Math.round((durationMs / 1000) * SAMPLE_RATE);
  const samples = new Float32Array(n);
  for (let i = 0; i < n; i++) samples[i] = (i / n) * (i % 7 < 3 ? 1 : -1);
  return { samples, sampleRate: SAMPLE_RATE, timestamp: 0 };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('DiarizationSession.close', () => {
  it('clears every centroid the session built from audio', () => {
    const { session, cache } = startLocalSession();
    const identified = vi.fn();
    session.on('speaker_identified', identified);

    // Two full chunks: 120 ms fills the first 100 ms chunk, the next 100 ms fills the second.
    session.pushAudio(sineFrame(440, 120));
    session.pushAudio(rampFrame(100));

    expect(identified).toHaveBeenCalledTimes(2);
    expect(cache.size).toBeGreaterThan(0);

    session.close();

    expect(cache.size).toBe(0);
    expect(cache.centroids.size).toBe(0);
  });

  it('clears an enrolled vector', () => {
    const { session, cache } = startLocalSession();
    session.enrollSpeaker('Alice', new Float32Array(16).fill(0.1));
    expect(cache.centroids.has('Alice')).toBe(true);

    session.close();

    expect(cache.centroids.has('Alice')).toBe(false);
    expect(cache.centroids.size).toBe(0);
  });

  it('has cleared the cache by the time the close event fires', () => {
    const { session, cache } = startLocalSession();
    session.enrollSpeaker('Alice', new Float32Array(16).fill(0.1));
    session.pushAudio(sineFrame(440, 120));

    let sizeAtClose = -1;
    session.on('close', () => {
      sizeAtClose = cache.size;
    });
    session.close();

    expect(sizeAtClose).toBe(0);
  });

  it('closes a session that never received audio, and a second close does nothing', () => {
    const { session, cache } = startLocalSession();
    const closed = vi.fn();
    session.on('close', closed);

    expect(() => session.close()).not.toThrow();
    expect(() => session.close()).not.toThrow();

    expect(closed).toHaveBeenCalledTimes(1);
    expect(cache.size).toBe(0);
  });

  it('keeps no audio when a speaker_identified listener closes the session mid-frame', () => {
    const { session, cache, extractor } = startLocalSession();
    const identified = vi.fn(() => session.close());
    session.on('speaker_identified', identified);

    // 400 ms spans several 100 ms chunks; the listener closes the session inside the first chunk's emit.
    session.pushAudio(sineFrame(440, 400));

    expect(identified).toHaveBeenCalledTimes(1);
    expect(extractor.bufferedSamples).toBe(0);
    expect(cache.size).toBe(0);
  });

  it('ignores enrolment after close', () => {
    const { session, cache } = startLocalSession();
    session.close();

    session.enrollSpeaker('Bob', new Float32Array(16).fill(0.2));

    expect(cache.size).toBe(0);
  });
});
