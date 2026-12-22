/* alignment.ts */

export interface Token {
    word: string;
    time: number; // milliseconds
}

export interface Transcript {
    id: string;
    tokens: Token[];
}

export interface Anchor {
    sourceTime: number;
    targetTime: number;
    confidence: number;
    score: number;
    phrase: string;
    ngramSize: number;
}

export interface AlignmentResult {
    sourceId: string;
    targetId: string;
    anchors: Anchor[];
}

interface Occurrence {
    time: number;
    index: number;
}

export interface NgramEntry {
    phrase: string;
    size: number;
    occurrences: Map<string, Occurrence[]>;
    documentFrequency: number;
}

interface Candidate extends Anchor {}

const MIN_NGRAM = 3;
const MAX_NGRAM = 8;

// Limit repeated phrases from creating huge numbers of candidate pairs.
const MAX_OCCURRENCES = 30;

// Candidates within this distance in BOTH videos are treated as
// potentially duplicate anchors.
const DEDUP_TOLERANCE_MS = 700;

/* =========================================================
   STAGE 2: NORMALISATION AND N-GRAM GENERATION
   ========================================================= */

function normaliseWord(word: string): string {
    return word
        .toLowerCase()
        .normalize("NFKC")
        .replace(/[^\p{L}\p{N}']/gu, "")
        .trim();
}

function cleanTokens(tokens: Token[]): Token[] {
    return tokens
        .map((token) => ({
            word: normaliseWord(token.word),
            time: token.time,
        }))
        .filter((token) => token.word.length > 0 && Number.isFinite(token.time))
        .sort((a, b) => a.time - b.time);
}

function generateNgrams(
    tokens: Token[],
    minSize = MIN_NGRAM,
    maxSize = MAX_NGRAM,
): Map<string, Occurrence[]> {
    const result = new Map<string, Occurrence[]>();

    for (let size = minSize; size <= maxSize; size++) {
        for (let i = 0; i <= tokens.length - size; i++) {
            const words = tokens.slice(i, i + size).map((token) => token.word);

            const phrase = words.join(" ");

            // Use the centre word's timestamp.
            const centre = Math.floor((size - 1) / 2);
            const centreToken = tokens[i + centre];
            if (!centreToken) continue;
            const time = centreToken.time;

            let occurrences = result.get(phrase);

            if (!occurrences) {
                occurrences = [];
                result.set(phrase, occurrences);
            }

            occurrences.push({
                time,
                index: i + centre,
            });
        }
    }

    return result;
}

/* =========================================================
   STAGE 3 + 4: INDEXING AND WEIGHTED PHRASE MATCHING
   ========================================================= */

function sampleOccurrences(
    occurrences: Occurrence[],
    limit = MAX_OCCURRENCES,
): Occurrence[] {
    if (occurrences.length <= limit) {
        return occurrences;
    }

    const sampled: Occurrence[] = [];

    for (let i = 0; i < limit; i++) {
        const index = Math.floor((i * (occurrences.length - 1)) / (limit - 1));
        const occurrence = occurrences[index];
        if (occurrence) sampled.push(occurrence);
    }

    return sampled;
}

export function buildNgramIndex(
    transcripts: Transcript[],
): Map<string, NgramEntry> {
    const index = new Map<string, NgramEntry>();

    for (const transcript of transcripts) {
        const tokens = cleanTokens(transcript.tokens);
        const ngrams = generateNgrams(tokens);

        for (const [phrase, occurrences] of ngrams) {
            let entry = index.get(phrase);

            if (!entry) {
                entry = {
                    phrase,
                    size: phrase.split(" ").length,
                    occurrences: new Map(),
                    documentFrequency: 0,
                };

                index.set(phrase, entry);
            }

            entry.occurrences.set(transcript.id, occurrences);

            entry.documentFrequency++;
        }
    }

    return index;
}

/**
 * Inverse document frequency.
 *
 * A phrase occurring in every POV receives less weight.
 * A phrase occurring in only two POVs receives more.
 */
function calculateIDF(
    documentFrequency: number,
    documentCount: number,
): number {
    return 1 + Math.log((documentCount + 1) / (documentFrequency + 1));
}

/* =========================================================
   STAGE 5: CANDIDATE GENERATION
   ========================================================= */

function generateCandidates(
    sourceId: string,
    targetId: string,
    ngramIndex: Map<string, NgramEntry>,
    documentCount: number,
): Candidate[] {
    const candidates: Candidate[] = [];

    let maxIDF = 1;

    for (const entry of ngramIndex.values()) {
        maxIDF = Math.max(
            maxIDF,
            calculateIDF(entry.documentFrequency, documentCount),
        );
    }

    for (const entry of ngramIndex.values()) {
        const sourceOccurrences = entry.occurrences.get(sourceId);

        const targetOccurrences = entry.occurrences.get(targetId);

        if (!sourceOccurrences || !targetOccurrences) {
            continue;
        }

        const source = sampleOccurrences(sourceOccurrences);
        const target = sampleOccurrences(targetOccurrences);

        const idf = calculateIDF(entry.documentFrequency, documentCount);

        // Longer phrases are generally more distinctive.
        const lengthMultiplier = 1 + (entry.size - MIN_NGRAM) * 0.12;

        const score = idf * lengthMultiplier;

        // Confidence is a heuristic, not a statistical probability.
        const rarityConfidence = idf / maxIDF;

        const lengthConfidence = entry.size / MAX_NGRAM;

        const confidence = rarityConfidence * 0.55 + lengthConfidence * 0.45;

        for (const a of source) {
            for (const b of target) {
                candidates.push({
                    sourceTime: a.time,
                    targetTime: b.time,
                    confidence,
                    score,
                    phrase: entry.phrase,
                    ngramSize: entry.size,
                });
            }
        }
    }

    return candidates;
}

/**
 * Remove nearby duplicate candidates.
 *
 * Overlapping n-grams often describe the same underlying
 * spoken phrase. Keeping only the strongest candidate in
 * each time bucket reduces redundant anchors.
 */
function deduplicateCandidates(candidates: Candidate[]): Candidate[] {
    const buckets = new Map<string, Candidate>();

    for (const candidate of candidates) {
        const sourceBucket = Math.round(
            candidate.sourceTime / DEDUP_TOLERANCE_MS,
        );

        const targetBucket = Math.round(
            candidate.targetTime / DEDUP_TOLERANCE_MS,
        );

        const key = `${sourceBucket}:${targetBucket}`;

        const existing = buckets.get(key);

        if (!existing || candidate.score > existing.score) {
            buckets.set(key, candidate);
        }
    }

    return [...buckets.values()].sort(
        (a, b) => a.sourceTime - b.sourceTime || a.targetTime - b.targetTime,
    );
}

/* =========================================================
   STAGE 5: WEIGHTED MONOTONIC SEQUENCE ALIGNMENT
   ========================================================= */

/**
 * Fenwick tree (Binary Indexed Tree).
 *
 * Stores the best-scoring chain ending at each target
 * timestamp coordinate.
 */
class FenwickTree {
    private tree: number[];
    private bestIndex: number[];
    private previous: number[];

    constructor(size: number, candidateCount: number) {
        this.tree = Array(size + 1).fill(0);
        this.bestIndex = Array(size + 1).fill(-1);
        this.previous = Array(candidateCount).fill(-1);
    }

    query(index: number): number {
        let best = -1;
        let bestScore = 0;

        while (index > 0) {
            const candidateIndex = this.bestIndex[index];
            const score = this.tree[index];

            if (
                candidateIndex !== undefined &&
                candidateIndex !== -1 &&
                score !== undefined &&
                score > bestScore
            ) {
                bestScore = score;
                best = candidateIndex;
            }

            index -= index & -index;
        }

        return best;
    }

    update(index: number, score: number, candidateIndex: number): void {
        while (index < this.tree.length) {
            const currentScore = this.tree[index];

            if (currentScore !== undefined && score > currentScore) {
                this.tree[index] = score;
                this.bestIndex[index] = candidateIndex;
            }

            index += index & -index;
        }
    }

    getPrevious(index: number): number {
        return this.previous[index] ?? -1;
    }

    setPrevious(index: number, previous: number): void {
        this.previous[index] = previous;
    }
}

function lowerBound(array: number[], value: number): number {
    let low = 0;
    let high = array.length;

    while (low < high) {
        const mid = (low + high) >>> 1;
        const midValue = array[mid];

        if (midValue !== undefined && midValue < value) {
            low = mid + 1;
        } else {
            high = mid;
        }
    }

    return low;
}

/**
 * Find the highest-scoring sequence of anchors where
 * BOTH source and target timestamps increase.
 *
 * This prevents impossible alignments such as:
 *
 * Source:  10s -> 20s -> 30s
 * Target:  50s -> 80s -> 40s
 *
 * The algorithm uses weighted LIS with a Fenwick tree.
 *
 * Complexity: O(C log C), where C is the candidate count.
 */
function selectMonotonicAnchors(candidates: Candidate[]): Anchor[] {
    if (candidates.length === 0) {
        return [];
    }

    const targetTimes = [...new Set(candidates.map((c) => c.targetTime))].sort(
        (a, b) => a - b,
    );

    const tree = new FenwickTree(targetTimes.length, candidates.length);

    const chainScores = Array(candidates.length).fill(0);

    let bestOverall = -1;
    let bestOverallScore = 0;

    let start = 0;

    while (start < candidates.length) {
        let end = start + 1;

        while (end < candidates.length) {
            const current = candidates[end];
            const first = candidates[start];
            if (!current || !first || current.sourceTime !== first.sourceTime) {
                break;
            }
            end++;
        }

        const pending: {
            index: number;
            score: number;
            targetIndex: number;
        }[] = [];

        for (let i = start; i < end; i++) {
            const candidate = candidates[i];
            if (!candidate) continue;

            const targetIndex = lowerBound(targetTimes, candidate.targetTime);

            const previousIndex = tree.query(targetIndex);

            const previousScore =
                previousIndex === -1 ? 0 : chainScores[previousIndex];

            const chainScore = previousScore + candidate.score;

            chainScores[i] = chainScore;

            tree.setPrevious(i, previousIndex);

            pending.push({
                index: i,
                score: chainScore,
                targetIndex: targetIndex + 1,
            });

            if (chainScore > bestOverallScore) {
                bestOverallScore = chainScore;
                bestOverall = i;
            }
        }

        for (const item of pending) {
            tree.update(item.targetIndex, item.score, item.index);
        }

        start = end;
    }

    const selected: Anchor[] = [];

    let current = bestOverall;

    while (current !== -1) {
        const anchor = candidates[current];
        if (!anchor) break;
        selected.push(anchor);
        current = tree.getPrevious(current);
    }

    selected.reverse();

    return selected;
}

/* =========================================================
   STAGE 6: PIECEWISE TIME MAPPING
   ========================================================= */

/**
 * Map a timestamp in the source POV to its corresponding
 * timestamp in the target POV.
 *
 * Uses linear interpolation between neighbouring anchors.
 *
 * Returns null outside the known alignment range.
 */
export function mapTime(sourceTime: number, anchors: Anchor[]): number | null {
    const first = anchors[0];
    const last = anchors[anchors.length - 1];
    if (!first || !last || anchors.length < 2) {
        return null;
    }

    // No extrapolation beyond known anchors.
    if (sourceTime < first.sourceTime || sourceTime > last.sourceTime) {
        return null;
    }

    let low = 0;
    let high = anchors.length - 1;

    while (low <= high) {
        const mid = (low + high) >>> 1;
        const anchor = anchors[mid];
        if (!anchor) break;

        if (anchor.sourceTime < sourceTime) {
            low = mid + 1;
        } else if (anchor.sourceTime > sourceTime) {
            high = mid - 1;
        } else {
            return anchor.targetTime;
        }
    }

    const left = anchors[high];
    const right = anchors[low];
    if (!left || !right) {
        return null;
    }

    const sourceRange = right.sourceTime - left.sourceTime;

    if (sourceRange <= 0) {
        return left.targetTime;
    }

    const progress = (sourceTime - left.sourceTime) / sourceRange;

    return left.targetTime + progress * (right.targetTime - left.targetTime);
}

/* =========================================================
   PUBLIC API
   ========================================================= */

/**
 * Align two POVs.
 *
 * sourceId = master POV
 * targetId = POV being aligned to master
 */
export function alignPair(
    sourceId: string,
    targetId: string,
    ngramIndex: Map<string, NgramEntry>,
    documentCount: number,
): AlignmentResult {
    const candidates = generateCandidates(
        sourceId,
        targetId,
        ngramIndex,
        documentCount,
    );

    const deduplicated = deduplicateCandidates(candidates);

    const anchors = selectMonotonicAnchors(deduplicated);

    return {
        sourceId,
        targetId,
        anchors,
    };
}

/**
 * Align all POVs against a single master POV.
 *
 * The IDF index is built across ALL transcripts,
 * not separately for each pair.
 */
export function alignAll(
    masterId: string,
    transcripts: Transcript[],
): Map<string, AlignmentResult> {
    if (!transcripts.some((t) => t.id === masterId)) {
        throw new Error(`Master POV "${masterId}" not found`);
    }

    const ids = new Set(transcripts.map((t) => t.id));

    if (ids.size !== transcripts.length) {
        throw new Error("Transcript IDs must be unique");
    }

    const ngramIndex = buildNgramIndex(transcripts);

    const results = new Map<string, AlignmentResult>();

    for (const transcript of transcripts) {
        if (transcript.id === masterId) {
            continue;
        }

        const result = alignPair(
            masterId,
            transcript.id,
            ngramIndex,
            transcripts.length,
        );

        results.set(transcript.id, result);
    }

    return results;
}
