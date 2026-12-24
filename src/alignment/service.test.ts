import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Track, Tracks } from "../speed/tracks";
import type { AlignmentMessage, TimedText } from "../types";
import { type Anchor, alignAll, mapTime, type Token } from "./align";
import { flattenTimedText } from "./flatten";
import type { AlignmentSpeedTracks } from "./service";

const sentMessages: AlignmentMessage[] = [];

// config.ts links to chrome.storage on import, so provide a stub first.
(globalThis as unknown as { chrome: unknown }).chrome = {
    runtime: {
        sendMessage: (message: AlignmentMessage) => {
            sentMessages.push(message);
            return Promise.resolve();
        },
    },
    storage: {
        sync: {
            get: (_keys: string[], callback: (result: object) => void) =>
                callback({}),
            set: () => {},
        },
        onChanged: { addListener: () => {} },
    },
};

const { ALIGNMENT_MUTE_FOLLOWERS, ALIGNMENT_SEEK_THRESHOLD } = await import(
    "../config"
);
const {
    ALIGNMENT_TRACK_NAME,
    AlignmentService,
    MAX_SYNC_RATE,
    MIN_SYNC_RATE,
    SYNC_HORIZON_SECONDS,
} = await import("./service");

function expectedRate(errorSeconds: number) {
    const rate = Math.min(
        MAX_SYNC_RATE,
        Math.max(MIN_SYNC_RATE, 1 + errorSeconds / SYNC_HORIZON_SECONDS),
    );
    return Math.round(rate / 0.01) * 0.01;
}

function makeCaptions(offsetMs: number): TimedText {
    const words = [
        "we",
        "are",
        "going",
        "to",
        "look",
        "at",
        "the",
        "alignment",
        "of",
        "multiple",
        "captions",
        "today",
    ];

    return {
        events: [
            {
                tStartMs: offsetMs,
                dDurationMs: 12_000,
                segs: [{ utf8: words.join(" "), tOffsetMs: 0 }],
            },
            {
                tStartMs: offsetMs + 12_000,
                dDurationMs: 12_000,
                segs: [
                    { utf8: "this", tOffsetMs: 0 },
                    { utf8: "phrase", tOffsetMs: 1_000 },
                    { utf8: "continues", tOffsetMs: 2_000 },
                    { utf8: "for", tOffsetMs: 3_000 },
                    { utf8: "another", tOffsetMs: 4_000 },
                    { utf8: "twelve", tOffsetMs: 5_000 },
                    { utf8: "seconds", tOffsetMs: 6_000 },
                ],
            },
        ],
    };
}

function makeIdentityAnchors(): Anchor[] {
    return [
        {
            sourceTime: 0,
            targetTime: 0,
            confidence: 1,
            score: 1,
            phrase: "we are going to look",
            ngramSize: 4,
        },
        {
            sourceTime: 100_000,
            targetTime: 100_000,
            confidence: 1,
            score: 1,
            phrase: "for another twelve seconds",
            ngramSize: 4,
        },
    ];
}

function createHarness(playerId = "follower") {
    const playCalls: number[] = [];
    const pauseCalls: number[] = [];
    const seeks: number[] = [];
    const offsets: (number | null)[] = [];
    let currentTime = 10;
    const video = {
        get currentTime() {
            return currentTime;
        },
        set currentTime(value: number) {
            currentTime = value;
            seeks.push(value);
        },
        playbackRate: 1,
        paused: false,
        ended: false,
        muted: false,
        play: () => {
            video.paused = false;
            playCalls.push(video.currentTime);
            return Promise.resolve();
        },
        pause: () => {
            video.paused = true;
            pauseCalls.push(video.currentTime);
        },
    };

    const speedTracks: AlignmentSpeedTracks = new Tracks([
        {
            name: "normal",
            track: new Track("normal", [Track.infinite], {
                label: "Normal",
                value: 1,
            }),
        },
        {
            name: "boost",
            track: new Track(
                "boost",
                [Track.infinite],
                { label: "Boost", value: 2 },
                false,
            ),
        },
        {
            name: "silent",
            track: new Track("silent", [], { label: "Silent", value: 2 }),
        },
        {
            name: "smartSkip",
            track: new Track("smartSkip", [], {
                label: "Smart Skip",
                value: 3,
            }),
        },
        {
            name: "skipSegments",
            track: new Track("skipSegments", [], {
                label: "Skip Segments",
                value: 3,
            }),
        },
        {
            name: ALIGNMENT_TRACK_NAME,
            track: new Track(
                ALIGNMENT_TRACK_NAME,
                [Track.infinite],
                { label: "Alignment", value: 1 },
                false,
            ),
        },
    ]);

    const service = new AlignmentService({
        playerId,
        getVideo: () => video as unknown as HTMLVideoElement,
        speedTracks,
        onRoleChange: () => {},
        onOffsetChange: (offset) => offsets.push(offset),
        onTracksChanged: () => speedTracks.flatten(true),
        log: () => {},
    });

    return {
        video,
        speedTracks,
        service,
        playCalls,
        pauseCalls,
        seeks,
        offsets,
    };
}

const originalLog = console.log;

describe("AlignmentService", () => {
    beforeEach(() => {
        sentMessages.length = 0;
        console.log = () => {};
        ALIGNMENT_SEEK_THRESHOLD.setWithoutSaving(
            ALIGNMENT_SEEK_THRESHOLD.defaultValue,
        );
        ALIGNMENT_MUTE_FOLLOWERS.setWithoutSaving(
            ALIGNMENT_MUTE_FOLLOWERS.defaultValue,
        );
        (globalThis as unknown as { chrome: unknown }).chrome = {
            runtime: {
                sendMessage: (message: AlignmentMessage) => {
                    sentMessages.push(message);
                    return Promise.resolve();
                },
            },
        };
    });

    afterEach(() => {
        console.log = originalLog;
        ALIGNMENT_SEEK_THRESHOLD.setWithoutSaving(
            ALIGNMENT_SEEK_THRESHOLD.defaultValue,
        );
        ALIGNMENT_MUTE_FOLLOWERS.setWithoutSaving(
            ALIGNMENT_MUTE_FOLLOWERS.defaultValue,
        );
    });

    it("starts standalone with normal auto-speed tracks enabled and alignment disabled", () => {
        const { speedTracks, service } = createHarness();

        expect(service.getRole()).toBe("standalone");
        expect(service.getIsMaster()).toBeFalse();
        expect(speedTracks.get("normal").enabled).toBeTrue();
        expect(speedTracks.get("silent").enabled).toBeTrue();
        expect(speedTracks.get("boost").enabled).toBeFalse();
        expect(speedTracks.get(ALIGNMENT_TRACK_NAME).enabled).toBeFalse();
        expect(speedTracks.flatten().intervals).toHaveLength(1);
        expect(speedTracks.flatten().intervals[0]?.data).toEqual({
            label: "Normal",
            value: 1,
        });
    });

    it("switches to follower-only sync when a master exists and restores normal tracks when the master goes away", () => {
        const { speedTracks, service } = createHarness();

        service.handleMessage({
            type: "ALIGNMENT_RESULT",
            playerId: "follower",
            masterPlayerId: "master",
            anchors: makeIdentityAnchors(),
        });

        expect(service.getRole()).toBe("follower");
        expect(speedTracks.get("normal").enabled).toBeFalse();
        expect(speedTracks.get("silent").enabled).toBeFalse();
        expect(speedTracks.get(ALIGNMENT_TRACK_NAME).enabled).toBeTrue();

        service.handleMessage({
            type: "ALIGNMENT_RESULT",
            playerId: "follower",
            masterPlayerId: null,
            anchors: [],
        });

        expect(service.getRole()).toBe("standalone");
        expect(speedTracks.get("normal").enabled).toBeTrue();
        expect(speedTracks.get("silent").enabled).toBeTrue();
        expect(speedTracks.get(ALIGNMENT_TRACK_NAME).enabled).toBeFalse();
        expect(speedTracks.get(ALIGNMENT_TRACK_NAME).data.value).toBe(1);
    });

    it("restores all normal auto-speed tracks when promoted to master and ignores alignment updates", () => {
        const { speedTracks, service } = createHarness("master");

        service.promote();

        expect(service.getIsMaster()).toBeTrue();
        expect(speedTracks.get("normal").enabled).toBeTrue();
        expect(speedTracks.get("silent").enabled).toBeTrue();
        expect(speedTracks.get("smartSkip").enabled).toBeTrue();
        expect(speedTracks.get("skipSegments").enabled).toBeTrue();
        expect(speedTracks.get("boost").enabled).toBeFalse();
        expect(speedTracks.get(ALIGNMENT_TRACK_NAME).enabled).toBeFalse();
        expect(sentMessages).toEqual([
            { type: "ALIGNMENT_PROMOTE", playerId: "master" },
        ]);

        const before = structuredClone(speedTracks.flatten().intervals);
        service.handleMessage({
            type: "ALIGNMENT_RESULT",
            playerId: "master",
            masterPlayerId: "other",
            anchors: makeIdentityAnchors(),
        });
        service.handleMessage({
            type: "ALIGNMENT_MASTER_TIME",
            playerId: "other",
            time: 10,
            rate: 2,
            paused: false,
            sentAt: Date.now(),
        });
        service.update();

        expect(speedTracks.flatten().intervals).toEqual(before);
        expect(speedTracks.get(ALIGNMENT_TRACK_NAME).data.value).toBe(1);
    });

    it("demotes a master when another tab is promoted", () => {
        const { speedTracks, service } = createHarness("master");
        service.promote();

        service.handleMessage({
            type: "ALIGNMENT_PROMOTE",
            playerId: "other",
        });

        expect(service.getIsMaster()).toBeFalse();
        expect(speedTracks.get("normal").enabled).toBeFalse();
        expect(speedTracks.get(ALIGNMENT_TRACK_NAME).enabled).toBeTrue();
    });

    it("releases all sync when MASTER is toggled off and on release messages", () => {
        const { speedTracks, service } = createHarness("master");

        service.toggle();
        expect(service.getRole()).toBe("master");
        expect(sentMessages).toEqual([
            { type: "ALIGNMENT_PROMOTE", playerId: "master" },
        ]);

        service.toggle();
        expect(service.getRole()).toBe("standalone");
        expect(speedTracks.get("normal").enabled).toBeTrue();
        expect(speedTracks.get(ALIGNMENT_TRACK_NAME).enabled).toBeFalse();
        expect(sentMessages).toEqual([
            { type: "ALIGNMENT_PROMOTE", playerId: "master" },
            { type: "ALIGNMENT_RELEASE" },
        ]);

        service.promote();
        service.handleMessage({ type: "ALIGNMENT_RELEASE" });
        expect(service.getRole()).toBe("standalone");
        expect(speedTracks.get("normal").enabled).toBeTrue();
    });

    it("promotes a follower when its badge is toggled", () => {
        const { service } = createHarness("follower");
        service.handleMessage({
            type: "ALIGNMENT_PROMOTE",
            playerId: "other",
        });
        sentMessages.length = 0;

        service.toggle();

        expect(service.getRole()).toBe("master");
        expect(sentMessages).toEqual([
            { type: "ALIGNMENT_PROMOTE", playerId: "follower" },
        ]);
    });

    it("speeds up a follower that is behind the master", () => {
        const { video, speedTracks, service } = createHarness();
        video.currentTime = 6;

        service.handleMessage({
            type: "ALIGNMENT_RESULT",
            playerId: "follower",
            masterPlayerId: "master",
            anchors: makeIdentityAnchors(),
        });
        service.handleMessage({
            type: "ALIGNMENT_MASTER_TIME",
            playerId: "master",
            time: 10,
            rate: 1,
            paused: false,
            sentAt: Date.now(),
        });
        service.update();

        expect(speedTracks.get(ALIGNMENT_TRACK_NAME).data.value).toBe(
            expectedRate(4),
        );
        expect(speedTracks.flatten().intervals[0]?.data.label).toBe(
            "Alignment",
        );
    });

    it("slows down a follower that is ahead of the master", () => {
        const { video, speedTracks, service } = createHarness();
        video.currentTime = 14;

        service.handleMessage({
            type: "ALIGNMENT_RESULT",
            playerId: "follower",
            masterPlayerId: "master",
            anchors: makeIdentityAnchors(),
        });
        service.handleMessage({
            type: "ALIGNMENT_MASTER_TIME",
            playerId: "master",
            time: 10,
            rate: 1,
            paused: false,
            sentAt: Date.now(),
        });
        service.update();

        expect(speedTracks.get(ALIGNMENT_TRACK_NAME).data.value).toBe(
            expectedRate(-4),
        );
    });

    it("holds 1x within the deadband or when master is paused/stale", () => {
        const { video, speedTracks, service } = createHarness();
        video.currentTime = 10.02;

        service.handleMessage({
            type: "ALIGNMENT_RESULT",
            playerId: "follower",
            masterPlayerId: "master",
            anchors: makeIdentityAnchors(),
        });
        service.handleMessage({
            type: "ALIGNMENT_MASTER_TIME",
            playerId: "master",
            time: 10,
            rate: 1,
            paused: false,
            sentAt: Date.now(),
        });
        service.update();
        expect(speedTracks.get(ALIGNMENT_TRACK_NAME).data.value).toBe(1);

        service.handleMessage({
            type: "ALIGNMENT_MASTER_TIME",
            playerId: "master",
            time: 10,
            rate: 1,
            paused: true,
            sentAt: Date.now(),
        });
        service.update();
        expect(speedTracks.get(ALIGNMENT_TRACK_NAME).data.value).toBe(1);

        service.handleMessage({
            type: "ALIGNMENT_MASTER_TIME",
            playerId: "master",
            time: 10,
            rate: 1,
            paused: false,
            sentAt: Date.now() - 10_000,
        });
        service.update();
        expect(speedTracks.get(ALIGNMENT_TRACK_NAME).data.value).toBe(1);
    });

    it("never seeks with the default threshold of 0, even for large gaps", () => {
        const { video, speedTracks, service, seeks } = createHarness();
        video.currentTime = 10;
        seeks.length = 0;

        service.handleMessage({
            type: "ALIGNMENT_RESULT",
            playerId: "follower",
            masterPlayerId: "master",
            anchors: makeIdentityAnchors(),
        });
        service.handleMessage({
            type: "ALIGNMENT_MASTER_TIME",
            playerId: "master",
            time: 100,
            rate: 1,
            paused: false,
            sentAt: Date.now(),
        });
        service.update();

        expect(seeks).toEqual([]);
        expect(speedTracks.get(ALIGNMENT_TRACK_NAME).data.value).toBe(
            expectedRate(90),
        );
    });

    it("jumps to the mapped master time when the configured seek threshold is reached", () => {
        ALIGNMENT_SEEK_THRESHOLD.setWithoutSaving(60);
        const { video, speedTracks, service, seeks } = createHarness();
        video.currentTime = 10;
        seeks.length = 0;

        service.handleMessage({
            type: "ALIGNMENT_RESULT",
            playerId: "follower",
            masterPlayerId: "master",
            anchors: makeIdentityAnchors(),
        });
        service.handleMessage({
            type: "ALIGNMENT_MASTER_TIME",
            playerId: "master",
            time: 100,
            rate: 1,
            paused: false,
            sentAt: Date.now(),
        });
        service.update();

        expect(seeks).toEqual([100]);
        expect(video.currentTime).toBe(100);
        expect(speedTracks.get(ALIGNMENT_TRACK_NAME).data.value).toBe(1);

        // Wait for the seek to settle without re-seeking or applying a rate.
        service.update();
        expect(seeks).toEqual([100]);
        expect(speedTracks.get(ALIGNMENT_TRACK_NAME).data.value).toBe(1);

        video.currentTime = 100;
        seeks.length = 0;
        service.update();
        expect(seeks).toEqual([]);
        expect(speedTracks.get(ALIGNMENT_TRACK_NAME).data.value).toBe(1);
    });

    it("seeks ahead as well as behind when the follower is past the threshold", () => {
        ALIGNMENT_SEEK_THRESHOLD.setWithoutSaving(60);
        const { video, speedTracks, service, seeks } = createHarness();
        video.currentTime = 70;
        seeks.length = 0;

        service.handleMessage({
            type: "ALIGNMENT_RESULT",
            playerId: "follower",
            masterPlayerId: "master",
            anchors: makeIdentityAnchors(),
        });
        service.handleMessage({
            type: "ALIGNMENT_MASTER_TIME",
            playerId: "master",
            time: 10,
            rate: 1,
            paused: false,
            sentAt: Date.now(),
        });
        service.update();

        expect(seeks).toEqual([10]);
        expect(video.currentTime).toBe(10);
        expect(speedTracks.get(ALIGNMENT_TRACK_NAME).data.value).toBe(1);
    });

    it("uses playback rate instead of seeking for gaps below the threshold", () => {
        ALIGNMENT_SEEK_THRESHOLD.setWithoutSaving(60);
        const { video, speedTracks, service, seeks } = createHarness();
        video.currentTime = 69;
        seeks.length = 0;

        service.handleMessage({
            type: "ALIGNMENT_RESULT",
            playerId: "follower",
            masterPlayerId: "master",
            anchors: makeIdentityAnchors(),
        });
        service.handleMessage({
            type: "ALIGNMENT_MASTER_TIME",
            playerId: "master",
            time: 10,
            rate: 1,
            paused: false,
            sentAt: Date.now(),
        });
        service.update();

        expect(seeks).toEqual([]);
        expect(speedTracks.get(ALIGNMENT_TRACK_NAME).data.value).toBe(
            expectedRate(-59),
        );
    });

    it("pauses followers when the master pauses and resumes them when the master unpauses", () => {
        const { video, speedTracks, service, playCalls, pauseCalls } =
            createHarness();
        video.currentTime = 6;

        service.handleMessage({
            type: "ALIGNMENT_RESULT",
            playerId: "follower",
            masterPlayerId: "master",
            anchors: makeIdentityAnchors(),
        });
        const playingMessage = {
            type: "ALIGNMENT_MASTER_TIME" as const,
            playerId: "master",
            time: 10,
            rate: 1,
            paused: false,
            sentAt: Date.now(),
        };
        service.handleMessage(playingMessage);
        service.update();
        expect(speedTracks.get(ALIGNMENT_TRACK_NAME).data.value).toBe(
            expectedRate(4),
        );

        service.handleMessage({ ...playingMessage, paused: true });
        expect(video.paused).toBeTrue();
        expect(pauseCalls).toEqual([6]);
        expect(speedTracks.get(ALIGNMENT_TRACK_NAME).data.value).toBe(1);

        // Repeated paused heartbeats should not call pause() again.
        service.handleMessage({ ...playingMessage, paused: true });
        expect(pauseCalls).toHaveLength(1);

        service.handleMessage({ ...playingMessage, sentAt: Date.now() });
        expect(video.paused).toBeFalse();
        expect(playCalls).toEqual([6]);
        service.update();
        expect(speedTracks.get(ALIGNMENT_TRACK_NAME).data.value).toBe(
            expectedRate(4),
        );
    });

    it("does not resume a follower that paused itself until the master pauses and unpauses", () => {
        const { video, service, playCalls, pauseCalls } = createHarness();
        const playingMessage = {
            type: "ALIGNMENT_MASTER_TIME" as const,
            playerId: "master",
            time: 10,
            rate: 1,
            paused: false,
            sentAt: Date.now(),
        };

        service.handleMessage({
            type: "ALIGNMENT_RESULT",
            playerId: "follower",
            masterPlayerId: "master",
            anchors: makeIdentityAnchors(),
        });
        service.handleMessage(playingMessage);

        // Independent follower pause (not triggered by the service).
        video.paused = true;
        service.handleMessage({ ...playingMessage, sentAt: Date.now() + 500 });
        expect(video.paused).toBeTrue();
        expect(playCalls).toEqual([]);
        expect(pauseCalls).toEqual([]);

        service.handleMessage({ ...playingMessage, paused: true });
        expect(pauseCalls).toEqual([]);
        service.handleMessage({
            ...playingMessage,
            sentAt: Date.now() + 1_000,
        });
        expect(video.paused).toBeFalse();
        expect(playCalls).toEqual([10]);
    });

    it("immediately broadcasts master playback changes but never follower ones", () => {
        const { video, service } = createHarness("master");
        service.promote();
        sentMessages.length = 0;

        video.paused = true;
        service.notifyPlaybackChange();
        expect(sentMessages).toEqual([
            {
                type: "ALIGNMENT_MASTER_TIME",
                playerId: "master",
                time: 10,
                rate: 1,
                paused: true,
                sentAt: expect.any(Number),
            },
        ]);

        sentMessages.length = 0;
        video.paused = false;
        service.notifyPlaybackChange();
        expect(sentMessages).toHaveLength(1);
        expect(sentMessages[0]).toMatchObject({ paused: false });

        service.handleMessage({ type: "ALIGNMENT_PROMOTE", playerId: "other" });
        sentMessages.length = 0;
        video.paused = true;
        service.notifyPlaybackChange();
        video.paused = false;
        service.notifyPlaybackChange();
        expect(sentMessages).toEqual([]);
    });

    it("reports the follower's whole-second offset relative to the master, or null when unknown", () => {
        const { video, service, offsets } = createHarness();
        offsets.length = 0;

        service.handleMessage({
            type: "ALIGNMENT_PROMOTE",
            playerId: "other",
        });
        expect(offsets).toEqual([]);

        const masterTime = {
            type: "ALIGNMENT_MASTER_TIME" as const,
            playerId: "master",
            time: 10,
            rate: 1,
            paused: false,
            sentAt: Date.now(),
        };
        service.handleMessage(masterTime);
        expect(offsets).toEqual([]); // no anchors yet

        service.handleMessage({
            type: "ALIGNMENT_RESULT",
            playerId: "follower",
            masterPlayerId: "master",
            anchors: makeIdentityAnchors(),
        });
        expect(offsets).toEqual([0]); // anchors + timing now known

        video.currentTime = 15;
        service.handleMessage({ ...masterTime, sentAt: Date.now() });
        expect(offsets).toEqual([0, 5]); // 5s ahead

        video.currentTime = 5;
        service.handleMessage({ ...masterTime, sentAt: Date.now() });
        expect(offsets).toEqual([0, 5, -5]); // 5s behind

        video.currentTime = 10;
        service.handleMessage({ ...masterTime, sentAt: Date.now() });
        expect(offsets).toEqual([0, 5, -5, 0]); // aligned

        // Stale master timing means alignment is unknown again.
        service.handleMessage({
            ...masterTime,
            sentAt: Date.now() - 10_000,
        });
        expect(offsets).toEqual([0, 5, -5, 0, null]);

        service.handleMessage({ ...masterTime, sentAt: Date.now() });
        expect(offsets).toEqual([0, 5, -5, 0, null, 0]);

        service.handleMessage({ type: "ALIGNMENT_RELEASE" });
        expect(offsets).toEqual([0, 5, -5, 0, null, 0, null]);
    });

    it("mutes followers and restores audio on release or promotion to master", () => {
        const { video, service } = createHarness("master");
        expect(video.muted).toBeFalse();

        service.promote();
        expect(video.muted).toBeFalse();

        service.handleMessage({ type: "ALIGNMENT_PROMOTE", playerId: "other" });
        expect(video.muted).toBeTrue();

        service.handleMessage({ type: "ALIGNMENT_RELEASE" });
        expect(video.muted).toBeFalse();

        service.handleMessage({ type: "ALIGNMENT_PROMOTE", playerId: "other" });
        expect(video.muted).toBeTrue();

        service.handleMessage({
            type: "ALIGNMENT_PROMOTE",
            playerId: "master",
        });
        expect(service.getIsMaster()).toBeTrue();
        expect(video.muted).toBeFalse();
    });

    it("follows the mute followers config toggle live", () => {
        ALIGNMENT_MUTE_FOLLOWERS.setWithoutSaving(false);
        const { video, service } = createHarness("follower");
        service.handleMessage({
            type: "ALIGNMENT_PROMOTE",
            playerId: "master",
        });
        expect(video.muted).toBeFalse();

        ALIGNMENT_MUTE_FOLLOWERS.setWithoutSaving(true);
        service.updateMute();
        expect(video.muted).toBeTrue();

        ALIGNMENT_MUTE_FOLLOWERS.setWithoutSaving(false);
        service.updateMute();
        expect(video.muted).toBeFalse();
    });

    it("restores a follower's original muted state when alignment ends", () => {
        const { video, service } = createHarness("follower");
        video.muted = true;
        service.handleMessage({
            type: "ALIGNMENT_PROMOTE",
            playerId: "master",
        });
        expect(video.muted).toBeTrue();

        service.handleMessage({ type: "ALIGNMENT_RELEASE" });
        expect(video.muted).toBeTrue();
    });

    it("sends raw captions to the background", () => {
        const { service } = createHarness();
        const data = makeCaptions(0);

        service.sendCaptions(data);

        expect(sentMessages).toEqual([
            { type: "TIMED_TEXT", playerId: "follower", data },
        ]);
    });
});

describe("caption-based alignment", () => {
    it("maps master time to a shifted follower timeline", () => {
        const masterTokens: Token[] = flattenTimedText(makeCaptions(0));
        const followerTokens: Token[] = flattenTimedText(makeCaptions(5_000));

        const results = alignAll("master", [
            { id: "master", tokens: masterTokens },
            { id: "follower", tokens: followerTokens },
        ]);
        const anchors = results.get("follower")?.anchors ?? [];

        expect(anchors.length).toBeGreaterThanOrEqual(2);
        expect(mapTime(10_000, anchors)).toBeCloseTo(15_000, -2);
    });
});
