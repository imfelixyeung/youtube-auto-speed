import {
    ALIGNMENT_MUTE_FOLLOWERS,
    ALIGNMENT_SEEK_THRESHOLD,
    SPEED_STEP,
} from "../config";
import type { NumberData } from "../curve";
import type { Tracks } from "../speed/tracks";
import type {
    AlignmentMasterTimeMessage,
    AlignmentMessage,
    AlignmentPromoteMessage,
    AlignmentReleaseMessage,
    AlignmentRole,
    TimedText,
    TimedTextMessagePayload,
} from "../types";
import { clamp } from "../utils/clamp";
import { type Anchor, mapTime } from "./align";

export const ALIGNMENT_TRACK_NAME = "alignment";

export type AlignmentSpeedTracks = Tracks<
    | "normal"
    | "boost"
    | "silent"
    | "smartSkip"
    | "skipSegments"
    | typeof ALIGNMENT_TRACK_NAME,
    NumberData
>;

const NON_ALIGNMENT_TRACKS = [
    "normal",
    "silent",
    "smartSkip",
    "skipSegments",
] as const;

/** Seconds the follower takes to close the gap to the master. */
export const SYNC_HORIZON_SECONDS = 1;
/** Ignore tiny errors to avoid jittering playbackRate around 1x. */
export const DEADBAND_SECONDS = 0.05;
export const MIN_SYNC_RATE = 1 / 8;
export const MAX_SYNC_RATE = 8;
const MASTER_HEARTBEAT_MS = 500;
/** Stop extrapolating master time if its updates go missing (e.g. throttled tab). */
const MASTER_STATE_TIMEOUT_MS = 2_000;
/** Fallback if a seek never settles (e.g. YouTube blocks the seek). */
const SEEK_SETTLE_TIMEOUT_MS = 2_000;

type MasterState = {
    time: number;
    rate: number;
    paused: boolean;
    sentAt: number;
};

function sendMessage(message: AlignmentMessage) {
    void chrome.runtime.sendMessage(message).catch(() => {});
}

/**
 * Owns the alignment role (standalone / master / follower) and caption-based
 * sync for one YouTube tab.
 *
 * Standalone and master tabs run all the normal auto-speed tracks untouched.
 * Followers disable those tracks and drive `speedTracks.get("alignment")` from
 * the anchors sent by the background script and the master's playhead updates.
 */
export class AlignmentService {
    private role: AlignmentRole | null = null;
    private anchors: Anchor[] = [];
    private masterState: MasterState | null = null;
    private currentRate = 1;
    private boostEnabledBeforeFollower = false;
    private pendingSeek: { targetSeconds: number; sentAt: number } | null =
        null;
    private lastReportedOffset: number | null = null;
    private previousMuted: boolean | null = null;
    private mutedByAlignment = false;

    constructor(
        private options: {
            playerId: string;
            getVideo: () => HTMLVideoElement | null;
            speedTracks: AlignmentSpeedTracks;
            onRoleChange: (role: AlignmentRole) => void;
            onOffsetChange: (offsetSeconds: number | null) => void;
            onTracksChanged: () => void;
            log: (...args: unknown[]) => void;
        },
    ) {
        // No master has been chosen yet: keep all normal auto-speed behavior.
        this.setRole("standalone");
    }

    public getRole(): AlignmentRole {
        return this.role ?? "standalone";
    }

    public getIsMaster() {
        return this.role === "master";
    }

    /** Start broadcasting this tab's playhead when it is the master. */
    public start() {
        setInterval(() => {
            this.updateMute();
            this.broadcastMasterTime();
        }, MASTER_HEARTBEAT_MS);
    }

    /** Send an immediate update when the master's video plays or pauses. */
    public notifyPlaybackChange() {
        if (this.role === "master") {
            this.broadcastMasterTime();
        }
    }

    private broadcastMasterTime() {
        if (this.role !== "master") return;

        const video = this.options.getVideo();
        if (!video) return;

        sendMessage({
            type: "ALIGNMENT_MASTER_TIME",
            playerId: this.options.playerId,
            time: video.currentTime,
            rate: video.playbackRate,
            paused: video.paused || video.ended,
            sentAt: Date.now(),
        } satisfies AlignmentMasterTimeMessage);
    }

    /** Badge click: promote when not master, release all sync when master. */
    public toggle() {
        if (this.role === "master") {
            this.release();
        } else {
            this.promote();
        }
    }

    /** Promote this tab to master and tell the background to update all roles. */
    public promote() {
        if (this.role === "master") return;

        this.setRole("master");
        sendMessage({
            type: "ALIGNMENT_PROMOTE",
            playerId: this.options.playerId,
        } satisfies AlignmentPromoteMessage);
    }

    /** Release sync across all tabs, returning everyone to standalone. */
    public release() {
        if (this.role !== "master") return;

        this.setRole("standalone");
        sendMessage({
            type: "ALIGNMENT_RELEASE",
        } satisfies AlignmentReleaseMessage);
    }

    public sendCaptions(data: TimedText) {
        sendMessage({
            type: "TIMED_TEXT",
            playerId: this.options.playerId,
            data,
        } satisfies TimedTextMessagePayload);
    }

    public handleMessage(message: AlignmentMessage) {
        switch (message.type) {
            case "ALIGNMENT_PROMOTE": {
                this.setRole(
                    message.playerId === this.options.playerId
                        ? "master"
                        : "follower",
                );
                break;
            }
            case "ALIGNMENT_RESULT": {
                if (
                    this.role === "master" ||
                    message.playerId !== this.options.playerId
                ) {
                    return;
                }
                this.setRole(
                    message.masterPlayerId ? "follower" : "standalone",
                );
                this.anchors = message.masterPlayerId ? message.anchors : [];
                this.recomputeRate();
                this.reportOffset();
                break;
            }
            case "ALIGNMENT_MASTER_TIME": {
                if (
                    this.role === "master" ||
                    message.playerId === this.options.playerId
                ) {
                    return;
                }
                const wasPaused = this.masterState?.paused ?? null;
                this.setRole("follower");
                this.masterState = {
                    time: message.time,
                    rate: message.rate,
                    paused: message.paused,
                    sentAt: message.sentAt,
                };
                this.syncFollowerPlayback(message.paused, wasPaused);
                this.recomputeRate();
                this.reportOffset();
                break;
            }
            case "ALIGNMENT_RELEASE": {
                this.setRole("standalone");
                break;
            }
            case "TIMED_TEXT":
                break;
        }
    }

    /** Called each animation frame so the follower keeps tracking the master. */
    public update() {
        if (this.role === "follower") {
            this.recomputeRate();
            this.reportOffset();
        }
    }

    /**
     * Follower playhead minus the aligned master time, in seconds. Positive
     * means the follower is ahead; null when alignment is unknown.
     */
    public getFollowerOffsetSeconds(): number | null {
        const video = this.options.getVideo();
        const targetSeconds = this.getMappedTargetSeconds();
        if (!video || targetSeconds === null) return null;
        return video.currentTime - targetSeconds;
    }

    private setRole(role: AlignmentRole) {
        if (role === this.role) return;

        if (role === "follower") {
            this.options.log("Became alignment follower");
            this.boostEnabledBeforeFollower =
                this.options.speedTracks.get("boost").enabled;
        } else if (role === "master") {
            this.options.log("Became alignment master");
        }

        this.role = role;
        this.anchors = [];
        this.masterState = null;
        this.currentRate = 1;
        this.pendingSeek = null;

        const { speedTracks } = this.options;
        speedTracks.get(ALIGNMENT_TRACK_NAME).data.value = 1;
        speedTracks.get(ALIGNMENT_TRACK_NAME).enabled = role === "follower";

        const syncOnly = role === "follower";
        for (const name of NON_ALIGNMENT_TRACKS) {
            speedTracks.get(name).enabled = !syncOnly;
        }
        speedTracks.get("boost").enabled = syncOnly
            ? false
            : this.boostEnabledBeforeFollower;

        this.updateMute();
        this.options.onRoleChange(role);
        this.options.onTracksChanged();
        this.reportOffset();
    }

    /**
     * When enabled, only the master keeps audio: followers are muted and their
     * previous mute state is restored once alignment ends or they are promoted.
     */
    public updateMute() {
        const video = this.options.getVideo();
        if (!video) return;

        const shouldMute =
            this.role === "follower" && ALIGNMENT_MUTE_FOLLOWERS.value;

        if (shouldMute) {
            if (!this.mutedByAlignment) {
                this.previousMuted = video.muted;
            }
            video.muted = true;
            this.mutedByAlignment = true;
        } else if (this.mutedByAlignment) {
            video.muted = this.previousMuted ?? false;
            this.previousMuted = null;
            this.mutedByAlignment = false;
        }
    }

    /**
     * Mirror the master's pause/unpause onto the follower. Only a master
     * transition (or first joining a playing master) resumes a paused follower,
     * so pausing a follower on its own never propagates back to the master.
     */
    private syncFollowerPlayback(paused: boolean, wasPaused: boolean | null) {
        const video = this.options.getVideo();
        if (!video) return;

        if (paused) {
            if (!video.paused) video.pause();
        } else if (wasPaused !== false && video.paused) {
            void Promise.resolve(video.play()).catch(() => {});
        }
    }

    private applyRate(rate: number) {
        const rounded = Math.round(rate / SPEED_STEP) * SPEED_STEP;
        if (rounded === this.currentRate) return;

        this.currentRate = rounded;
        this.options.speedTracks.get(ALIGNMENT_TRACK_NAME).data.value = rounded;
        this.options.onTracksChanged();
    }

    /** Mapped follower time for the master's playhead, or null if unknown. */
    private getMappedTargetSeconds(): number | null {
        if (
            this.role !== "follower" ||
            this.anchors.length < 2 ||
            !this.masterState
        ) {
            return null;
        }

        const elapsedMs = Date.now() - this.masterState.sentAt;
        if (
            elapsedMs > MASTER_STATE_TIMEOUT_MS ||
            elapsedMs < -MASTER_STATE_TIMEOUT_MS
        ) {
            return null;
        }

        // Extrapolate the master's playhead using its playback rate so slow
        // heartbeat intervals don't introduce a constant lag.
        const masterTimeSeconds =
            this.masterState.time +
            (this.masterState.paused
                ? 0
                : (elapsedMs / 1000) * Math.max(0, this.masterState.rate));

        const targetMs = mapTime(masterTimeSeconds * 1000, this.anchors);
        return targetMs === null ? null : targetMs / 1000;
    }

    /** Notify the overlay only when the whole-second offset changes. */
    private reportOffset() {
        const raw = this.getFollowerOffsetSeconds();
        const rounded = raw === null ? null : Math.round(raw);
        if (Object.is(rounded, this.lastReportedOffset)) return;

        this.lastReportedOffset = rounded;
        this.options.onOffsetChange(rounded);
    }

    private recomputeRate() {
        if (this.role !== "follower" || this.masterState?.paused) {
            this.applyRate(1);
            return;
        }

        const video = this.options.getVideo();
        if (!video || video.paused || video.ended) {
            this.applyRate(1);
            return;
        }

        const targetSeconds = this.getMappedTargetSeconds();
        if (targetSeconds === null) {
            this.applyRate(1);
            return;
        }

        // Avoid issuing repeated seeks while the browser is still processing
        // the jump; hold 1x until playback reaches the target.
        if (this.pendingSeek) {
            const settled =
                Math.abs(video.currentTime - this.pendingSeek.targetSeconds) <=
                    DEADBAND_SECONDS ||
                Date.now() - this.pendingSeek.sentAt >= SEEK_SETTLE_TIMEOUT_MS;
            if (settled) {
                this.pendingSeek = null;
            } else {
                this.applyRate(1);
                return;
            }
        }

        const errorSeconds = targetSeconds - video.currentTime;
        const seekThreshold = ALIGNMENT_SEEK_THRESHOLD.value;
        if (seekThreshold > 0 && Math.abs(errorSeconds) >= seekThreshold) {
            this.options.log(
                `Alignment jump: ${errorSeconds.toFixed(1)}s gap, seeking to ${targetSeconds.toFixed(1)}s`,
            );
            this.pendingSeek = { targetSeconds, sentAt: Date.now() };
            video.currentTime = targetSeconds;
            this.applyRate(1);
            return;
        }

        if (Math.abs(errorSeconds) <= DEADBAND_SECONDS) {
            this.applyRate(1);
            return;
        }

        // Behind -> speed up; ahead -> slow down.
        const rate = clamp(
            1 + errorSeconds / SYNC_HORIZON_SECONDS,
            MIN_SYNC_RATE,
            MAX_SYNC_RATE,
        );
        this.applyRate(rate);
    }
}
