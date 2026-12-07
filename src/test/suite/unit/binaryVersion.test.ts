import * as assert from "assert";
import { compareBinaryVersions } from "../../../utils/binaryVersion";

suite("Codex binary version floor", () => {
    test("compares the full product build numerically", () => {
        assert.strictEqual(compareBinaryVersions("1.108.9999", "1.108.13184"), -1);
        assert.strictEqual(compareBinaryVersions("1.108.13184", "1.108.13184"), 0);
        assert.strictEqual(compareBinaryVersions("1.108.16453", "1.108.13184"), 1);
        assert.strictEqual(compareBinaryVersions("1.109.1", "1.108.16453"), 1);
    });
    test("rejects incomplete or unknown versions", () => {
        assert.strictEqual(compareBinaryVersions(undefined, "1.108.13184"), undefined);
        assert.strictEqual(compareBinaryVersions("1.108.16453", "bad"), undefined);
    });
});
