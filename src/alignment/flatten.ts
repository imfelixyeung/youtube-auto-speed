import type { TimedText } from "../types";
import type { Token } from "./align";

/**
 * Flatten YouTube's timed-text events into individual words with timestamps
 * (milliseconds), ready for `alignAll`.
 */
export const flattenTimedText = (timedText: TimedText): Token[] => {
    const flat: Token[] = [];

    for (const event of timedText.events) {
        const { tStartMs, dDurationMs, segs } = event;
        if (!segs) continue;

        for (const seg of segs) {
            const { utf8, tOffsetMs } = seg;
            const start = tStartMs + (tOffsetMs ?? 0);
            const words = utf8
                .toLowerCase()
                .normalize("NFKC")
                .replace(/[^\p{L}\p{N}' ]/gu, " ")
                .split(" ")
                .map((w) => w.trim())
                .filter(Boolean);

            const duration = Math.max(0, dDurationMs - (tOffsetMs ?? 0));
            const step = words.length > 0 ? duration / words.length : 0;

            for (let i = 0; i < words.length; i++) {
                flat.push({ word: words[i] ?? "", time: start + i * step });
            }
        }
    }

    return flat;
};
