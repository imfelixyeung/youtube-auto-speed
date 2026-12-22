import type { Anchor } from "./alignment/align";
import type { VideoData } from "./schemas/video-data";

export type EasingFunction = (v: number) => number;

export const autoSpeedConfigSpeedKeys = [
    "talkingSpeed",
    "boostSpeed",
    "silentSpeed",
    "smartSkipSpeed",
    "skipSegmentsSpeed",
] as const;
export type AutoSpeedConfigSpeedKey = (typeof autoSpeedConfigSpeedKeys)[number];

export type AutoSpeedConfig = {
    enabled: boolean;
    alwaysShowChart: boolean;
    rampDurationSeconds: number;
    boostAt: number;
    filterSquareBrackets: boolean;
    filterParentheses: boolean;
    easingFunction: { value: string; fn: EasingFunction };
    redact: {
        enabled: boolean;
        volume: number;
    };
    warpSpeedEnabled: boolean;
} & {
    [key in AutoSpeedConfigSpeedKey]: number;
};

export type AutoSpeedCaptionsEvent = CustomEvent<{
    videoId: string;
    url: string;
    data: TimedText;
}>;

export type AutoSpeedVideoDataEvent = CustomEvent<{
    videoId: string;
    data: VideoData;
}>;

export type AutoSpeedConfigChangedEvent = CustomEvent<{
    enabled: boolean;
}>;

export type TimedTextEventItem = {
    tStartMs: number;
    dDurationMs: number;
    segs?: { utf8: string; tOffsetMs?: number }[];
};
export type TimedText = {
    events: TimedTextEventItem[];
};

/** Content -> background: raw captions used to align tabs. */
export type TimedTextMessagePayload = {
    type: "TIMED_TEXT";
    playerId: string;
    data: TimedText;
};

export type AlignmentRole = "standalone" | "master" | "follower";

/** Content -> background -> tabs: promote a tab to alignment master. */
export type AlignmentPromoteMessage = {
    type: "ALIGNMENT_PROMOTE";
    playerId: string;
};

/** Master content -> background -> tabs: release all alignment sync. */
export type AlignmentReleaseMessage = {
    type: "ALIGNMENT_RELEASE";
};

/** Master content -> background -> followers: master playhead position. */
export type AlignmentMasterTimeMessage = {
    type: "ALIGNMENT_MASTER_TIME";
    playerId: string;
    time: number;
    rate: number;
    paused: boolean;
    sentAt: number;
};

/** Background -> follower: that follower's anchors against the master. */
export type AlignmentResultPayload = {
    type: "ALIGNMENT_RESULT";
    playerId: string;
    masterPlayerId: string | null;
    anchors: Anchor[];
};

export type AlignmentMessage =
    | TimedTextMessagePayload
    | AlignmentPromoteMessage
    | AlignmentReleaseMessage
    | AlignmentMasterTimeMessage
    | AlignmentResultPayload;
