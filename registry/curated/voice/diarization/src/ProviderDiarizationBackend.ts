/**
 * @file ProviderDiarizationBackend.ts
 * @description Extracts speaker labels from STT provider transcript events
 * containing word-level speaker annotations, supporting both single-segment
 * majority attribution and multi-speaker / overlapping-speech separation.
 *
 * Many cloud STT providers (Deepgram, AssemblyAI, …) support native
 * diarization that produces a `speaker` label on each word in the transcript.
 * This backend consumes those events and produces {@link DiarizedSegment}
 * entries without any additional audio compute.
 *
 * @module diarization/ProviderDiarizationBackend
 */

import type { TranscriptEvent, DiarizedSegment, TranscriptWord } from './types.js';

interface SegmentBuilder {
  speakerId: string;
  words: TranscriptWord[];
  startSec: number;
  endSec: number;
  firstIndex: number;
  interruptedByOther: boolean;
}

// ---------------------------------------------------------------------------
// Main class
// ---------------------------------------------------------------------------

/**
 * Extracts speaker labels from word-level STT results.
 *
 * Stateless — each call to {@link pushTranscriptEvent} or
 * {@link pushTranscriptSegments} is independent.
 *
 * @example
 * ```ts
 * const backend = new ProviderDiarizationBackend();
 * sttSession.on('transcript', (event) => {
 *   for (const segment of backend.pushTranscriptSegments(event)) {
 *     console.log(segment.speakerId, segment.text, segment.overlapping);
 *   }
 * });
 * ```
 */
export class ProviderDiarizationBackend {
  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  /**
   * Process a transcript event and extract the dominant speaker label as a
   * single {@link DiarizedSegment}.
   *
   * The dominant speaker is determined by majority vote across the word-level
   * `speaker` annotations.  If no words carry speaker labels, `null` is
   * returned.  To separate multi-speaker turns and overlapping cross-talk into
   * individual segments, use {@link pushTranscriptSegments}.
   *
   * @param event - Transcript event from an STT provider session.
   * @returns A {@link DiarizedSegment} if speaker information is available,
   *   or `null` if the event lacks word-level speaker labels.
   */
  pushTranscriptEvent(event: TranscriptEvent): DiarizedSegment | null {
    const words = event.words;

    if (!words || words.length === 0) {
      return null;
    }

    const labelledWords = words.filter((w) => w.speaker !== undefined && w.speaker !== '');

    if (labelledWords.length === 0) {
      return null;
    }

    const speakerId = this.dominantSpeaker(labelledWords);
    const firstWord = labelledWords[0]!;
    const lastWord = labelledWords[labelledWords.length - 1]!;
    const avgConfidence =
      labelledWords.reduce((sum, w) => sum + (w.confidence ?? 1), 0) / labelledWords.length;

    return {
      speakerId,
      text: event.text,
      startMs: Math.round(firstWord.start * 1000),
      endMs: Math.round(lastWord.end * 1000),
      confidence: avgConfidence,
    };
  }

  /**
   * Separate a transcript event into per-speaker {@link DiarizedSegment}
   * entries, preserving sequential turn switches and separating overlapping
   * speech (cross-talk).
   *
   * - Sequential turns (speaker A finishes before speaker B starts) emit
   *   distinct segments in chronological order.
   * - Overlapping turns (speaker B begins before speaker A's active turn has
   *   ended) keep each speaker's words coherent in their own segment and set
   *   `overlapping: true` on each intersecting segment.
   * - Once an overlapping interval finishes and another speaker has intervened,
   *   a subsequent utterance by an earlier speaker begins a fresh turn rather
   *   than bridging across the gap.
   * - Unlabelled words inherit the most recently active speaker (or the first
   *   labelled speaker for leading unlabelled words); if no word in the event
   *   carries a speaker label, an empty array is returned.
   *
   * @param event - Transcript event from an STT provider session.
   * @returns Chronologically ordered list of per-speaker segments.
   */
  pushTranscriptSegments(event: TranscriptEvent): DiarizedSegment[] {
    const words = event.words;
    if (!words || words.length === 0) return [];

    // Resolve word list in start-time order while preserving original index as tie-breaker.
    const indexed = words.map((word, index) => ({ word, index }));
    indexed.sort((a, b) => a.word.start - b.word.start || a.index - b.index);

    const firstLabelled = indexed.find(
      (item) => item.word.speaker !== undefined && item.word.speaker !== '',
    );
    if (!firstLabelled) return [];
    const firstLabelledSpeaker = firstLabelled.word.speaker!;

    const activeBySpeaker = new Map<string, SegmentBuilder>();
    const completed: SegmentBuilder[] = [];
    let lastSpeaker: string | null = null;

    for (const { word, index } of indexed) {
      const explicitSpeaker = word.speaker !== undefined && word.speaker !== '' ? word.speaker : null;
      const speakerId: string = explicitSpeaker ?? lastSpeaker ?? firstLabelledSpeaker;

      // Check whether any other speaker is still actively speaking at word.start
      // and mark any overlapping other-speaker builders as interrupted.
      let hasActiveOtherOverlap = false;
      for (const [otherSpeaker, builder] of activeBySpeaker) {
        if (otherSpeaker !== speakerId && builder.endSec > word.start) {
          hasActiveOtherOverlap = true;
          builder.interruptedByOther = true;
        }
      }

      // Finalise any other speaker's active segment that already finished before word.start.
      for (const [otherSpeaker, builder] of activeBySpeaker) {
        if (otherSpeaker !== speakerId && builder.endSec <= word.start) {
          completed.push(builder);
          activeBySpeaker.delete(otherSpeaker);
        }
      }

      // If this speaker's previous segment already ended, another speaker
      // intervened during it, and no active overlap remains, start a fresh turn
      // instead of bridging across the gap.
      const prevSelf = activeBySpeaker.get(speakerId);
      if (
        prevSelf &&
        prevSelf.endSec <= word.start &&
        (prevSelf.interruptedByOther || (lastSpeaker !== null && lastSpeaker !== speakerId)) &&
        !hasActiveOtherOverlap
      ) {
        completed.push(prevSelf);
        activeBySpeaker.delete(speakerId);
      }

      const existing = activeBySpeaker.get(speakerId);
      if (existing) {
        existing.words.push(word);
        if (word.start < existing.startSec) existing.startSec = word.start;
        if (word.end > existing.endSec) existing.endSec = word.end;
      } else {
        activeBySpeaker.set(speakerId, {
          speakerId,
          words: [word],
          startSec: word.start,
          endSec: word.end,
          firstIndex: index,
          interruptedByOther: hasActiveOtherOverlap,
        });
      }

      lastSpeaker = speakerId;
    }

    for (const builder of activeBySpeaker.values()) {
      completed.push(builder);
    }

    completed.sort((a, b) => a.startSec - b.startSec || a.firstIndex - b.firstIndex);

    const singleWholeEvent = completed.length === 1 && completed[0]!.words.length === words.length;

    const segments: DiarizedSegment[] = completed.map((builder) => {
      const avgConfidence =
        builder.words.reduce((sum, w) => sum + (w.confidence ?? 1), 0) / builder.words.length;
      return {
        speakerId: builder.speakerId,
        text: singleWholeEvent ? event.text : builder.words.map((w) => w.word).join(' '),
        startMs: Math.round(builder.startSec * 1000),
        endMs: Math.round(builder.endSec * 1000),
        confidence: avgConfidence,
      };
    });

    // Flag segments whose time ranges intersect another speaker's segment.
    // Segments are sorted by startMs, so we can stop once b starts at or after a ends.
    for (let i = 0; i < segments.length; i++) {
      const a = segments[i]!;
      for (let j = i + 1; j < segments.length; j++) {
        const b = segments[j]!;
        if (b.startMs >= a.endMs) break;
        if (a.speakerId !== b.speakerId && a.startMs < b.endMs) {
          a.overlapping = true;
          b.overlapping = true;
        }
      }
    }

    return segments;
  }

  // -------------------------------------------------------------------------
  // Internal helpers
  // -------------------------------------------------------------------------

  /**
   * Determine the most-frequently-occurring speaker label among a set of words.
   *
   * @param words - Words that all have a defined `speaker` property.
   * @returns The dominant `speaker` label.
   */
  private dominantSpeaker(words: TranscriptWord[]): string {
    const counts = new Map<string, number>();

    for (const word of words) {
      const label = word.speaker!;
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }

    let best = words[0]!.speaker!;
    let bestCount = 0;

    for (const [label, count] of counts) {
      if (count > bestCount) {
        bestCount = count;
        best = label;
      }
    }

    return best;
  }
}
