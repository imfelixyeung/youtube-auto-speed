import { beforeAll, describe, expect, it, mock } from "bun:test";
import type { VideoData } from "./schemas/video-data";
import type { SkipSegment } from "./skip-segments/api";
import type { TimedText } from "./types";

const VIDEO_ID = "test-video";
const chartUpdates: number[][] = [];

mock.module("chart.js", () => ({
    CategoryScale: class {},
    Chart: class {
        static register() {}
        data = { labels: [], datasets: [{ data: [] as number[] }] };
        options = { scales: { y: {} } };
        ctx = { createLinearGradient: () => ({ addColorStop() {} }) };
        update() {
            const dataset = this.data.datasets[0];
            if (dataset) chartUpdates.push([...dataset.data]);
        }
        render() {}
    },
    Filler: class {},
    LinearScale: class {},
    LineController: class {},
    LineElement: class {},
    PointElement: class {},
}));

mock.module("./alignment/service", () => ({
    ALIGNMENT_TRACK_NAME: "alignment",
    AlignmentService: class {
        start() {}
        update() {}
        notifyPlaybackChange() {}
        updateMute() {}
        sendCaptions() {}
        handleMessage() {}
        toggle() {}
    },
}));

let skipSegments: SkipSegment[] = [];
mock.module("./skip-segments/api", () => ({
    getSkipSegments: () => Promise.resolve(skipSegments),
}));

type FakeElement = {
    style: Record<string, string>;
    dataset: Record<string, string>;
    classList: { toggle: () => void; contains: () => boolean };
    textContent: string;
    clientWidth: number;
    clientHeight: number;
    width: number;
    height: number;
    parentElement: FakeElement | null;
    className: string;
    setAttribute: () => void;
    appendChild: (child: FakeElement) => void;
    append: (...children: FakeElement[]) => void;
    remove: () => void;
    addEventListener: () => void;
    removeEventListener: () => void;
    closest: () => null;
    getContext: () => { setTransform: () => void };
};

function createFakeElement(): FakeElement {
    const element: FakeElement = {
        style: {},
        dataset: {},
        classList: {
            toggle() {},
            contains: () => false,
        },
        textContent: "",
        clientWidth: 100,
        clientHeight: 100,
        width: 0,
        height: 0,
        parentElement: null,
        className: "",
        setAttribute() {},
        appendChild(child) {
            child.parentElement = element;
        },
        append(...children) {
            for (const child of children) child.parentElement = element;
        },
        remove() {
            element.parentElement = null;
        },
        addEventListener() {},
        removeEventListener() {},
        closest: () => null,
        getContext: () => ({ setTransform() {} }),
    };
    return element;
}

const video = Object.assign(createFakeElement(), {
    duration: 600,
    currentTime: 0,
    paused: true,
    ended: false,
    preservesPitch: true,
    volume: 1,
    muted: false,
});
const player = createFakeElement();

const windowMock = Object.assign(new EventTarget(), {
    location: { href: `https://www.youtube.com/watch?v=${VIDEO_ID}` },
    devicePixelRatio: 1,
});

const documentMock = Object.assign(new EventTarget(), {
    body: createFakeElement(),
    querySelector(selector: string) {
        if (selector === "video.html5-main-video, video") return video;
        if (selector === "#movie_player") return player;
        return null;
    },
    createElement: createFakeElement,
});

beforeAll(async () => {
    Object.assign(globalThis, {
        window: windowMock,
        document: documentMock,
        HTMLElement: class {},
        MutationObserver: class {
            observe() {}
            disconnect() {}
        },
        ResizeObserver: class {
            observe() {}
            disconnect() {}
        },
        chrome: {
            storage: {
                sync: {
                    get: (
                        _keys: string[],
                        callback: (result: Record<string, unknown>) => void,
                    ) => callback({}),
                    set() {},
                },
                onChanged: { addListener() {} },
            },
            runtime: {
                onMessage: { addListener() {} },
                sendMessage: () => Promise.resolve(),
            },
        },
    });

    await import("./content");
});

function lastChartValues(): number[] {
    const values = chartUpdates.at(-1);
    if (!values) throw new Error("Chart was never updated");
    return values;
}

const captions = {
    events: [
        { tStartMs: 0, dDurationMs: 90_000, segs: [{ utf8: "hello world" }] },
    ],
} as unknown as TimedText;

const videoData = {
    playerOverlays: {
        playerOverlayRenderer: {
            timelyActionsOverlayViewModel: {
                timelyActionsOverlayViewModel: {
                    timelyActions: [
                        {
                            timelyActionViewModel: {
                                smartSkipMetadata: {
                                    loggingData: {
                                        startMilliseconds: 100_000,
                                        endMilliseconds: 130_000,
                                    },
                                },
                            },
                        },
                    ],
                },
            },
        },
    },
} as unknown as VideoData;

describe("chart overlay interval updates", () => {
    it("displays smart skips that load after captions", () => {
        windowMock.dispatchEvent(
            new CustomEvent("AUTO_SPEED_CAPTIONS", {
                detail: { videoId: VIDEO_ID, data: captions },
            }),
        );

        // Captions alone cap the curve at silent speed (2x).
        expect(Math.max(...lastChartValues())).toBeLessThanOrEqual(2);

        windowMock.dispatchEvent(
            new CustomEvent("AUTO_SPEED_GET_WATCH", {
                detail: { videoId: VIDEO_ID, data: videoData },
            }),
        );

        // Smart skip speed is 3x, so the resampled chart must now exceed 2x.
        expect(Math.max(...lastChartValues())).toBeGreaterThan(2);
    });

    it("displays skip segments that load after captions", async () => {
        skipSegments = [
            {
                category: "sponsor",
                actionType: "skip",
                segment: [200, 230],
            },
        ];
        windowMock.location.href = "https://www.youtube.com/watch?v=video-2";
        documentMock.dispatchEvent(new Event("yt-navigate-finish"));

        // Captions arrive before the skip-segments request resolves.
        windowMock.dispatchEvent(
            new CustomEvent("AUTO_SPEED_CAPTIONS", {
                detail: { videoId: "video-2", data: captions },
            }),
        );

        expect(Math.max(...lastChartValues())).toBeLessThanOrEqual(2);

        await Bun.sleep(0);

        // Skip segments speed is 3x, so the chart must resample again.
        expect(Math.max(...lastChartValues())).toBeGreaterThan(2);
    });
});
