/**
 * @file SpeakerEmbeddingCache.ts
 * @description Stores and matches speaker voiceprints using cosine similarity.
 *
 * Each speaker is represented as a running centroid — the mean of all
 * embeddings observed so far.  New audio embeddings are matched against
 * existing centroids; if the best match reaches the similarity threshold the
 * frame is attributed to that speaker and the centroid is updated.  Otherwise
 * a new `Speaker_N` identity is created.
 *
 * @module diarization/SpeakerEmbeddingCache
 */

// ---------------------------------------------------------------------------
// Internal types
// ---------------------------------------------------------------------------

/** Running centroid entry stored per speaker. */
interface CentroidEntry {
  /** Current mean embedding vector. */
  embedding: Float32Array;
  /** Number of frames that have contributed to this centroid. */
  count: number;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Compute the cosine similarity between two equal-length embedding vectors.
 *
 * Returns a value in the range `[-1, 1]`.  A small epsilon is added to the
 * denominator to prevent division-by-zero on silent/zero frames.
 *
 * @param a - First embedding vector.
 * @param b - Second embedding vector.
 * @returns Cosine similarity.
 */
export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) {
    throw new RangeError(
      `Embedding dimension mismatch: cannot compare ${a.length}-dim vector with ${b.length}-dim vector.`,
    );
  }
  let dot = 0;
  let magA = 0;
  let magB = 0;

  for (let i = 0; i < a.length; i++) {
    const va = a[i] ?? 0;
    const vb = b[i] ?? 0;
    dot += va * vb;
    magA += va * va;
    magB += vb * vb;
  }

  return dot / (Math.sqrt(magA) * Math.sqrt(magB) + 1e-8);
}

const assertFiniteEmbedding = (embedding: Float32Array, expectedDims: number | null): void => {
  if (embedding.length === 0) {
    throw new RangeError('Speaker embedding must not be empty.');
  }
  if (expectedDims !== null && embedding.length !== expectedDims) {
    throw new RangeError(
      `Embedding dimension mismatch: expected ${expectedDims} dimensions, got ${embedding.length}.`,
    );
  }
  for (let i = 0; i < embedding.length; i++) {
    if (!Number.isFinite(embedding[i])) {
      throw new RangeError('Speaker embedding contains non-finite values.');
    }
  }
};

// ---------------------------------------------------------------------------
// Main class
// ---------------------------------------------------------------------------

/**
 * In-memory cache of speaker voiceprint centroids.
 *
 * Centroids are updated with an online running-average as new embeddings
 * arrive, so memory usage is O(speakers × embedding dimensions) regardless of
 * the number of frames observed.
 *
 * @example
 * ```ts
 * const cache = new SpeakerEmbeddingCache(0.7);
 * const { speakerId, isNew } = cache.getOrCreateSpeaker(embedding);
 * ```
 */
export class SpeakerEmbeddingCache {
  // -------------------------------------------------------------------------
  // Private state
  // -------------------------------------------------------------------------

  /**
   * Centroid map: `speakerId → { embedding, count }`.
   *
   * Access via {@link centroids} for testing/introspection.
   */
  private readonly _centroids = new Map<string, CentroidEntry>();

  /** Enforced embedding dimensionality once the first centroid is stored. */
  private expectedDims: number | null = null;

  /** Monotonic counter for generated `Speaker_N` identifiers. */
  private nextSpeakerIndex = 0;

  // -------------------------------------------------------------------------
  // Constructor
  // -------------------------------------------------------------------------

  /**
   * @param threshold - Minimum cosine similarity required to attribute a new
   *   embedding to an existing speaker.  Embeddings below this threshold
   *   create a new speaker identity.
   *   @defaultValue 0.7
   */
  constructor(private readonly threshold: number = 0.7) {}

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  /**
   * Update the running centroid for `speakerId` with a new embedding.
   *
   * The centroid is recalculated as an online running average:
   * `new_mean = old_mean + (x - old_mean) / (count + 1)`.
   *
   * @param speakerId - Speaker identity to update.
   * @param embedding - New embedding vector to incorporate.
   */
  addEmbedding(speakerId: string, embedding: Float32Array): void {
    assertFiniteEmbedding(embedding, this.expectedDims);
    if (this.expectedDims === null) {
      this.expectedDims = embedding.length;
    }

    const existing = this._centroids.get(speakerId);

    if (!existing) {
      this._centroids.set(speakerId, {
        embedding: embedding.slice(),
        count: 1,
      });
      return;
    }

    const newCount = existing.count + 1;
    const len = existing.embedding.length;
    const newEmbedding = new Float32Array(len);

    for (let i = 0; i < len; i++) {
      const prev = existing.embedding[i] ?? 0;
      const next = embedding[i] ?? 0;
      newEmbedding[i] = prev + (next - prev) / newCount;
    }

    this._centroids.set(speakerId, { embedding: newEmbedding, count: newCount });
  }

  /**
   * Find the existing speaker whose centroid is most similar to `embedding`.
   *
   * Returns `null` if no speaker reaches the similarity threshold or the cache
   * is empty.
   *
   * @param embedding - Query embedding vector.
   * @returns Best match at or above threshold, or `null`.
   */
  findClosestSpeaker(embedding: Float32Array): { speakerId: string; similarity: number } | null {
    if (this._centroids.size === 0) return null;
    assertFiniteEmbedding(embedding, this.expectedDims);

    let bestId: string | null = null;
    let bestSim = -Infinity;

    for (const [id, entry] of this._centroids) {
      const sim = cosineSimilarity(embedding, entry.embedding);
      if (sim > bestSim) {
        bestSim = sim;
        bestId = id;
      }
    }

    if (bestId === null || bestSim < this.threshold) {
      return null;
    }

    return { speakerId: bestId, similarity: bestSim };
  }

  /**
   * Look up or create a speaker identity for `embedding`.
   *
   * If a match at or above the threshold is found, the centroid is updated and
   * the existing ID is returned.  Otherwise a new `Speaker_N` identity is
   * registered.
   *
   * @param embedding - Audio embedding to resolve.
   * @returns Speaker ID, whether a new identity was created, and match similarity.
   */
  getOrCreateSpeaker(embedding: Float32Array): { speakerId: string; isNew: boolean; similarity: number } {
    assertFiniteEmbedding(embedding, this.expectedDims);
    const match = this.findClosestSpeaker(embedding);

    if (match) {
      this.addEmbedding(match.speakerId, embedding);
      return { speakerId: match.speakerId, isNew: false, similarity: match.similarity };
    }

    while (this._centroids.has(`Speaker_${this.nextSpeakerIndex}`)) {
      this.nextSpeakerIndex++;
    }
    const newId = `Speaker_${this.nextSpeakerIndex++}`;
    this.addEmbedding(newId, embedding);
    return { speakerId: newId, isNew: true, similarity: 1 };
  }

  /**
   * Pre-register a known speaker voiceprint, overwriting any existing centroid
   * for this ID.
   *
   * @param id - Human-readable speaker identifier.
   * @param voiceprint - Reference embedding for this speaker.
   */
  enrollSpeaker(id: string, voiceprint: Float32Array): void {
    const existingOtherCount = this._centroids.has(id) ? this._centroids.size - 1 : this._centroids.size;
    assertFiniteEmbedding(voiceprint, existingOtherCount > 0 ? this.expectedDims : null);
    this.expectedDims = voiceprint.length;
    this._centroids.set(id, { embedding: voiceprint.slice(), count: 1 });
  }

  /**
   * Apply a cluster rename map (`oldId → canonicalId`) returned by
   * {@link ClusteringStrategy.mergeClusters}, resolving transitive chains,
   * combining each subsumed centroid into its canonical entry weighted by
   * observation count, and removing the subsumed key.
   *
   * @param renameMap - Mapping from subsumed speaker IDs to canonical IDs.
   */
  applyMergeMap(renameMap: Map<string, string>): void {
    const resolveTarget = (id: string): string => {
      const visited = new Set<string>([id]);
      let current = renameMap.get(id) ?? id;
      while (renameMap.has(current) && !visited.has(current)) {
        visited.add(current);
        current = renameMap.get(current)!;
      }
      return current;
    };

    for (const oldId of renameMap.keys()) {
      const canonicalId = resolveTarget(oldId);
      if (oldId === canonicalId) continue;
      const dropped = this._centroids.get(oldId);
      if (!dropped) continue;

      const kept = this._centroids.get(canonicalId);
      if (!kept) {
        this._centroids.set(canonicalId, {
          embedding: dropped.embedding.slice(),
          count: dropped.count,
        });
      } else {
        if (kept.embedding.length !== dropped.embedding.length) {
          throw new RangeError(
            `Embedding dimension mismatch while merging "${oldId}" into "${canonicalId}".`,
          );
        }
        const totalCount = kept.count + dropped.count;
        const len = kept.embedding.length;
        const combined = new Float32Array(len);
        for (let i = 0; i < len; i++) {
          combined[i] =
            ((kept.embedding[i] ?? 0) * kept.count + (dropped.embedding[i] ?? 0) * dropped.count) /
            totalCount;
        }
        this._centroids.set(canonicalId, { embedding: combined, count: totalCount });
      }
      this._centroids.delete(oldId);
    }
  }

  // -------------------------------------------------------------------------
  // Accessors (useful for testing and ClusteringStrategy)
  // -------------------------------------------------------------------------

  /**
   * Read-only view of the internal centroid map.
   *
   * Returns a snapshot — modifications to the returned map do not affect the
   * cache.
   */
  get centroids(): Map<string, Float32Array> {
    const result = new Map<string, Float32Array>();
    for (const [id, entry] of this._centroids) {
      result.set(id, entry.embedding.slice());
    }
    return result;
  }

  /** Number of distinct speaker identities currently tracked. */
  get size(): number {
    return this._centroids.size;
  }

  /**
   * Remove all centroids from the cache, enrolled ones included.
   *
   * {@link DiarizationSession.close} calls it, so a closed session keeps no
   * speaker vector.
   */
  clear(): void {
    this._centroids.clear();
    this.expectedDims = null;
    this.nextSpeakerIndex = 0;
  }
}
