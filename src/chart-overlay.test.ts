import { describe, expect, it } from "bun:test";
import { formatAlignmentRoleText } from "./chart-overlay";

describe("alignment badge text", () => {
    it("does not show an offset for sync or MASTER", () => {
        expect(formatAlignmentRoleText("standalone", 12)).toBe("sync");
        expect(formatAlignmentRoleText("master", 12)).toBe("MASTER");
        expect(formatAlignmentRoleText("master", null)).toBe("MASTER");
    });

    it("shows the follower offset with a sign, 0s when aligned, and plain follower when unknown", () => {
        expect(formatAlignmentRoleText("follower", null)).toBe("follower");
        expect(formatAlignmentRoleText("follower", 5)).toBe("follower +5s");
        expect(formatAlignmentRoleText("follower", -5.4)).toBe("follower -5s");
        expect(formatAlignmentRoleText("follower", 0.2)).toBe("follower 0s");
        expect(formatAlignmentRoleText("follower", 0)).toBe("follower 0s");
    });
});
