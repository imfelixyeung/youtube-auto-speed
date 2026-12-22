import { alignAll, type Token, type Transcript } from "./alignment/align";
import { flattenTimedText } from "./alignment/flatten";
import type { AlignmentMessage, AlignmentResultPayload } from "./types";

type TabState = {
    playerId: string;
    tokens: Token[];
};

let masterTabId: number | null = null;
const tabs = new Map<number, TabState>();
let alignmentTimer: ReturnType<typeof setTimeout> | null = null;

function sendToTab(tabId: number, message: AlignmentMessage) {
    void chrome.tabs.sendMessage(tabId, message).catch(() => {});
}

/**
 * Recompute caption alignments against the master tab and send each follower
 * only its own anchors.
 */
function sendAlignmentResults() {
    const master = masterTabId === null ? null : tabs.get(masterTabId);

    if (!master) {
        for (const [tabId, state] of tabs) {
            sendToTab(tabId, {
                type: "ALIGNMENT_RESULT",
                playerId: state.playerId,
                masterPlayerId: null,
                anchors: [],
            } satisfies AlignmentResultPayload);
        }
        return;
    }

    const transcripts: Transcript[] = [...tabs.values()].map(
        ({ playerId, tokens }) => ({ id: playerId, tokens }),
    );
    const results = alignAll(master.playerId, transcripts);

    for (const [tabId, state] of tabs) {
        if (tabId === masterTabId) continue;

        sendToTab(tabId, {
            type: "ALIGNMENT_RESULT",
            playerId: state.playerId,
            masterPlayerId: master.playerId,
            anchors: results.get(state.playerId)?.anchors ?? [],
        } satisfies AlignmentResultPayload);
    }
}

/** Debounce alignment work: captions can arrive in quick bursts. */
function scheduleAlignmentResults() {
    if (alignmentTimer !== null) clearTimeout(alignmentTimer);
    alignmentTimer = setTimeout(() => {
        alignmentTimer = null;
        try {
            sendAlignmentResults();
        } catch (error) {
            console.error("[Auto Speed] Alignment failed", error);
        }
    }, 300);
}

chrome.runtime.onMessage.addListener((message: AlignmentMessage, sender) => {
    const tabId = sender.tab?.id;
    if (tabId === undefined) return;

    switch (message.type) {
        case "TIMED_TEXT": {
            const previous = tabs.get(tabId);
            tabs.set(tabId, {
                playerId: message.playerId,
                tokens: flattenTimedText(message.data),
            });
            // A full page reload gives the tab a new playerId; re-notify the
            // master so its fresh content script knows its role.
            if (
                tabId === masterTabId &&
                previous?.playerId !== message.playerId
            ) {
                sendToTab(tabId, {
                    type: "ALIGNMENT_PROMOTE",
                    playerId: message.playerId,
                });
            }
            scheduleAlignmentResults();
            break;
        }
        case "ALIGNMENT_PROMOTE": {
            masterTabId = tabId;
            const tabIds = new Set(tabs.keys());
            tabIds.add(tabId);
            for (const id of tabIds) {
                sendToTab(id, message);
            }
            scheduleAlignmentResults();
            break;
        }
        case "ALIGNMENT_RELEASE": {
            if (tabId !== masterTabId) return;
            masterTabId = null;
            if (alignmentTimer !== null) {
                clearTimeout(alignmentTimer);
                alignmentTimer = null;
            }
            const tabIds = new Set(tabs.keys());
            tabIds.add(tabId);
            for (const id of tabIds) {
                sendToTab(id, message);
            }
            break;
        }
        case "ALIGNMENT_MASTER_TIME": {
            if (tabId !== masterTabId) return;
            const master = tabs.get(masterTabId);
            if (!master || master.playerId !== message.playerId) return;
            for (const id of tabs.keys()) {
                if (id === masterTabId) continue;
                sendToTab(id, message);
            }
            break;
        }
        case "ALIGNMENT_RESULT":
            break;
    }
});

chrome.tabs.onRemoved.addListener((tabId) => {
    if (!tabs.delete(tabId)) return;
    if (masterTabId === tabId) masterTabId = null;
    scheduleAlignmentResults();
});
