import { describe, expect, it } from "bun:test";
import type { AlignmentMessage, TimedText } from "./types";

type SentMessage = { tabId: number; message: AlignmentMessage };

const sent: SentMessage[] = [];
const messageListeners: ((
    message: AlignmentMessage,
    sender: { tab?: { id?: number } },
) => void)[] = [];
const removalListeners: ((tabId: number) => void)[] = [];

(globalThis as unknown as { chrome: unknown }).chrome = {
    runtime: {
        onMessage: {
            addListener: (
                listener: (
                    message: AlignmentMessage,
                    sender: { tab?: { id?: number } },
                ) => void,
            ) => messageListeners.push(listener),
        },
    },
    tabs: {
        sendMessage: (tabId: number, message: AlignmentMessage) => {
            sent.push({ tabId, message });
            return Promise.resolve();
        },
        onRemoved: {
            addListener: (listener: (tabId: number) => void) =>
                removalListeners.push(listener),
        },
    },
};

await import("./background");

function emit(message: AlignmentMessage, tabId: number) {
    for (const listener of messageListeners) {
        listener(message, { tab: { id: tabId } });
    }
}

function makeCaptions(offsetMs: number): TimedText {
    return {
        events: [
            {
                tStartMs: offsetMs,
                dDurationMs: 10_000,
                segs: [
                    {
                        utf8: "we are going to look at the alignment of multiple captions today",
                        tOffsetMs: 0,
                    },
                ],
            },
        ],
    };
}

const waitForAlignment = () =>
    new Promise((resolve) => setTimeout(resolve, 350));

describe("background alignment coordination", () => {
    it("sends each follower only its own anchors and never sends alignment to the master", async () => {
        sent.length = 0;
        emit({ type: "TIMED_TEXT", playerId: "p1", data: makeCaptions(0) }, 1);
        emit(
            { type: "TIMED_TEXT", playerId: "p2", data: makeCaptions(3_000) },
            2,
        );
        emit(
            { type: "TIMED_TEXT", playerId: "p3", data: makeCaptions(7_000) },
            3,
        );
        emit({ type: "ALIGNMENT_PROMOTE", playerId: "p1" }, 1);
        await waitForAlignment();

        const results = sent.filter(
            (item) => item.message.type === "ALIGNMENT_RESULT",
        );
        expect(results.map((item) => item.tabId).sort()).toEqual([2, 3]);
        for (const item of results) {
            if (item.message.type !== "ALIGNMENT_RESULT") continue;
            expect(item.message.masterPlayerId).toBe("p1");
            expect(item.message.playerId).toBe(item.tabId === 2 ? "p2" : "p3");
            expect(item.message.anchors.length).toBeGreaterThan(0);
        }
    });

    it("re-notifies the master when its tab reloads with a new playerId", async () => {
        await waitForAlignment();
        sent.length = 0;
        emit({ type: "TIMED_TEXT", playerId: "p1", data: makeCaptions(0) }, 1);
        emit({ type: "ALIGNMENT_PROMOTE", playerId: "p1" }, 1);
        sent.length = 0;

        emit(
            {
                type: "TIMED_TEXT",
                playerId: "p1-reloaded",
                data: makeCaptions(0),
            },
            1,
        );

        expect(sent).toContainEqual({
            tabId: 1,
            message: { type: "ALIGNMENT_PROMOTE", playerId: "p1-reloaded" },
        });
    });

    it("forwards master timing only to followers", async () => {
        await waitForAlignment();
        sent.length = 0;
        emit({ type: "TIMED_TEXT", playerId: "p1", data: makeCaptions(0) }, 1);
        emit(
            { type: "TIMED_TEXT", playerId: "p2", data: makeCaptions(3_000) },
            2,
        );
        emit(
            { type: "TIMED_TEXT", playerId: "p3", data: makeCaptions(7_000) },
            3,
        );
        emit({ type: "ALIGNMENT_PROMOTE", playerId: "p1" }, 1);
        sent.length = 0;

        const masterTime = {
            type: "ALIGNMENT_MASTER_TIME" as const,
            playerId: "p1",
            time: 20,
            rate: 1.5,
            paused: false,
            sentAt: 123,
        };

        emit(masterTime, 1);
        emit({ ...masterTime, playerId: "p2" }, 2);

        expect(sent).toEqual([
            { tabId: 2, message: masterTime },
            { tabId: 3, message: masterTime },
        ]);
    });

    it("broadcasts release from the master and stops forwarding master timing", async () => {
        await waitForAlignment();
        sent.length = 0;
        emit({ type: "TIMED_TEXT", playerId: "p1", data: makeCaptions(0) }, 1);
        emit(
            { type: "TIMED_TEXT", playerId: "p2", data: makeCaptions(3_000) },
            2,
        );
        emit({ type: "ALIGNMENT_PROMOTE", playerId: "p1" }, 1);
        sent.length = 0;

        // Only the master can release sync.
        emit({ type: "ALIGNMENT_RELEASE" }, 2);
        expect(sent).toEqual([]);

        emit({ type: "ALIGNMENT_RELEASE" }, 1);
        expect(
            sent.every((item) => item.message.type === "ALIGNMENT_RELEASE"),
        ).toBeTrue();
        expect(sent.map((item) => item.tabId).sort()).toEqual([1, 2, 3]);

        sent.length = 0;
        emit(
            {
                type: "ALIGNMENT_MASTER_TIME",
                playerId: "p1",
                time: 10,
                rate: 1,
                paused: false,
                sentAt: 123,
            },
            1,
        );
        expect(sent).toEqual([]);

        emit(
            { type: "TIMED_TEXT", playerId: "p2", data: makeCaptions(3_000) },
            2,
        );
        await waitForAlignment();
        expect(sent).toContainEqual({
            tabId: 2,
            message: {
                type: "ALIGNMENT_RESULT",
                playerId: "p2",
                masterPlayerId: null,
                anchors: [],
            },
        });
    });

    it("broadcasts promotion and clears alignment when the master tab closes", async () => {
        await waitForAlignment();
        sent.length = 0;
        emit({ type: "TIMED_TEXT", playerId: "p1", data: makeCaptions(0) }, 1);
        emit(
            { type: "TIMED_TEXT", playerId: "p2", data: makeCaptions(3_000) },
            2,
        );
        emit(
            { type: "TIMED_TEXT", playerId: "p3", data: makeCaptions(7_000) },
            3,
        );
        emit({ type: "ALIGNMENT_PROMOTE", playerId: "p2" }, 2);
        await waitForAlignment();

        const promoteBroadcast = sent.filter(
            (item) => item.message.type === "ALIGNMENT_PROMOTE",
        );
        expect(promoteBroadcast.map((item) => item.tabId).sort()).toEqual([
            1, 2, 3,
        ]);

        const results = sent.filter(
            (item) => item.message.type === "ALIGNMENT_RESULT",
        );
        expect(results.map((item) => item.tabId).sort()).toEqual([1, 3]);

        sent.length = 0;
        for (const listener of removalListeners) listener(2);
        await waitForAlignment();

        const cleared = sent.filter(
            (item) => item.message.type === "ALIGNMENT_RESULT",
        );
        expect(cleared).toEqual([
            {
                tabId: 1,
                message: {
                    type: "ALIGNMENT_RESULT",
                    playerId: "p1",
                    masterPlayerId: null,
                    anchors: [],
                },
            },
            {
                tabId: 3,
                message: {
                    type: "ALIGNMENT_RESULT",
                    playerId: "p3",
                    masterPlayerId: null,
                    anchors: [],
                },
            },
        ]);
    });
});
