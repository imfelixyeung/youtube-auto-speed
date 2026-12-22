import { alignAll, mapTime, type Token, type Transcript } from "./align";

// Supplied by flattenTimedText from each tab's timed-text captions.
declare const stream1Captions: Token[];
declare const stream2Captions: Token[];
declare const stream3Captions: Token[];

const transcripts: Transcript[] = [
    {
        id: "stream1",
        tokens: stream1Captions,
    },
    {
        id: "stream3",
        tokens: stream3Captions,
    },
    {
        id: "stream2",
        tokens: stream2Captions,
    },
];

// Use stream1 as the master timeline.
const results = alignAll("stream1", transcripts);

// Get stream3's alignment.
const stream3Alignment = results.get("stream3");

if (stream3Alignment) {
    console.log("stream3 anchors:", stream3Alignment.anchors);

    // Where should stream3 be when stream1 reaches 120 seconds?
    const stream3Time = mapTime(120_000, stream3Alignment.anchors);

    console.log("stream3 should be at:", stream3Time);
}
