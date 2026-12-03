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

export function binaryAllowsSync(metadata: { meta?: { requiredBinary?: { codexBinary?: string }; pinnedExtensions?: unknown } }, manual: boolean, checkPins = true): boolean {
    const declared = metadata.meta?.requiredBinary;
    const pins = metadata.meta?.pinnedExtensions;
    const pinned = checkPins && pins && typeof pins === "object" && Object.values(pins).some(pin =>
        typeof pin?.version === "string" && pin.version.length > 0 && typeof pin.url === "string" && pin.url.length > 0);
    if (declared === undefined && !pinned) { return true; }
    const installed = runningCodexVersion();
    const belowPinnedMinimum = pinned && (compareBinaryVersions(installed, minimumPinnedBinary) ?? 0) < 0;
    const required = declared?.codexBinary;
    const belowDeclared = declared !== undefined && (compareBinaryVersions(installed, required) ?? -1) < 0;
    if (!belowDeclared && !belowPinnedMinimum) { return true; }
    const reason = belowDeclared ? `This project requires Codex ${required ?? "(unknown version)"}` :
        `This project has pinned extensions and needs Codex ${minimumPinnedBinary} or newer`;
    const updateMenu = pinned ? "the lower-left Manage menu (a book with a pushpin when the pinned profile is active)" : "the lower-left gear menu";
    const message = `Sync paused. ${reason}. Running version: ${installed ?? "unknown"}. Choose Check for Updates from ${updateMenu}.`;
    notice ??= vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    notice.text = "$(cloud-download) Update Codex";
    notice.tooltip = message;
    notice.command = "update.checkForUpdate";
    notice.show();
    if (manual) {
        void vscode.window.showWarningMessage(message, "Check for Updates").then(action => {
            if (action) { return vscode.commands.executeCommand("update.checkForUpdate"); }
        });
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
