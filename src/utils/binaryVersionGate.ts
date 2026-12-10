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

function hasPins(metadata: Metadata): boolean {
    const pins = metadata.meta?.pinnedExtensions;
    return !!pins && typeof pins === "object" && Object.values(pins).some(pin =>
        typeof pin?.version === "string" && pin.version.trim() && typeof pin.url === "string" && pin.url.trim());
}

export function declaredBinaryProblem(metadata: Metadata, other: Metadata = {}): string | undefined {
    if (!hasPins(metadata) && !hasPins(other)) { return undefined; }
    const running = runningCodexVersion();
    for (const declared of [metadata.meta?.requiredBinary, other.meta?.requiredBinary]) {
        if (declared === undefined) { continue; }
        const required = declared?.codexBinary;
        const comparison = compareBinaryVersions(running, required);
        if (comparison === undefined) {
            if (compareBinaryVersions(running, running) !== undefined) { return unknownRequired; }
            return compareBinaryVersions(required, required) === undefined ? unknownBoth : unknownRunning;
        }
        if (comparison < 0) { return behind; }
    }
    const minimum = compareBinaryVersions(running, minimumPinnedBinary);
    return minimum === undefined ? unknownRunning : minimum < 0 ? behind : undefined;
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

export function binaryAllowsSync(metadata: Metadata, manual: boolean, other: Metadata = {}): boolean {
    const problem = declaredBinaryProblem(metadata, other);
    if (!problem) { clearBinaryUpdateNotice(); return true; }
    if (problem !== behind) {
        clearBinaryUpdateNotice();
        if (manual) { showBinaryNotice(problem, false); }
        return false;
    }
    const menu = "Manage menu (book with a pushpin in a pinned profile)";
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

export async function readLocalBinaryMetadata(dir: string): Promise<Metadata> {
    try {
        const text = await fs.promises.readFile(path.join(dir, "metadata.json"), "utf8");
        return JSON.parse(text.replace(/^\uFEFF/, ""));
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") { return {}; }
        throw error;
    }
}

export async function localBinaryAllowsSync(dir: string, manual: boolean): Promise<boolean> {
    return binaryAllowsSync(await readLocalBinaryMetadata(dir), manual);
}
