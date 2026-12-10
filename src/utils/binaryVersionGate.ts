import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";
import { compareBinaryVersions } from "./binaryVersion";

let notice: vscode.StatusBarItem | undefined;
const minimumPinnedBinary = "1.108.13185";

function runningCodexVersion(): string | undefined {
    try {
        const product = JSON.parse(fs.readFileSync(path.join(vscode.env.appRoot, "product.json"), "utf8"));
        if (product.nameShort === "Codex" && typeof product.version === "string") { return product.version; }
    } catch { /* A host without Codex product metadata has no known binary version. */ }
    return undefined;
}

const behind = "A newer version of Codex is required.";
const unknownRunning = "Could not read the running Codex app version.";
const unknownRequired = "Could not read the required Codex version from project metadata.";
const unknownBoth = "Could not read the running Codex app version or the required version in project metadata.";

type Metadata = { meta?: { requiredBinary?: { codexBinary?: string }; pinnedExtensions?: unknown } };

export function declaredBinaryProblem(metadata: Metadata): string | undefined {
    const declared = metadata.meta?.requiredBinary;
    if (declared === undefined) { return undefined; }
    const running = runningCodexVersion();
    const required = declared?.codexBinary;
    const comparison = compareBinaryVersions(running, required);
    if (comparison !== undefined) { return comparison < 0 ? behind : undefined; }
    if (compareBinaryVersions(running, running) !== undefined) { return unknownRequired; }
    return compareBinaryVersions(required, required) === undefined ? unknownBoth : unknownRunning;
}

// The released binary carries discovery failures as text through the recovery status.
export function showBinaryRecoveryNotice(reason?: string): boolean {
    const message = reason?.replace(/^Discovery: (?:Error: )?/, "");
    if (!message || ![behind, unknownRunning, unknownRequired, unknownBoth].includes(message)) { return false; }
    showBinaryNotice(message, message === behind);
    return true;
}

function showBinaryNotice(message: string, offerUpdate: boolean): void {
    void vscode.window.showWarningMessage(message, ...(offerUpdate ? ["Check for Updates"] : [])).then(action => {
        if (action === "Check for Updates") { return vscode.commands.executeCommand("update.checkForUpdate"); }
    });
}

export function binaryAllowsSync(metadata: Metadata, manual: boolean, checkPins = true): boolean {
    const pins = metadata.meta?.pinnedExtensions;
    const pinned = checkPins && pins && typeof pins === "object" && Object.values(pins).some(pin =>
        typeof pin?.version === "string" && pin.version.length > 0 && typeof pin.url === "string" && pin.url.length > 0);
    const problem = declaredBinaryProblem(metadata) ??
        (pinned && (compareBinaryVersions(runningCodexVersion(), minimumPinnedBinary) ?? 0) < 0 ? behind : undefined);
    if (!problem) { return true; }
    if (problem !== behind) {
        clearBinaryUpdateNotice();
        if (manual) { showBinaryNotice(problem, false); }
        return false;
    }
    const menu = pinned ? "Manage menu (book with a pushpin in a pinned profile)" : "Manage menu (gear icon)";
    const message = `Sync paused. A newer version of Codex is required. Open the lower-left ${menu} and choose the update action shown.`;
    notice ??= vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    notice.text = "$(cloud-download) Update Codex";
    notice.tooltip = message;
    notice.command = "update.checkForUpdate";
    notice.show();
    if (manual) {
        showBinaryNotice(message, true);
    }
    return false;
}

export function clearBinaryUpdateNotice(): void {
    notice?.dispose();
    notice = undefined;
}

export async function localBinaryAllowsSync(dir: string, manual: boolean): Promise<boolean> {
    try {
        const text = await fs.promises.readFile(path.join(dir, "metadata.json"), "utf8");
        return binaryAllowsSync(JSON.parse(text.replace(/^\uFEFF/, "")), manual);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") { return true; }
        throw error;
    }
}
