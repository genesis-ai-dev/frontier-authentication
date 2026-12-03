import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";
import { compareBinaryVersions } from "./binaryVersion";

let notice: vscode.StatusBarItem | undefined;
let prompted: string | undefined;

function runningCodexVersion(): string | undefined {
    try {
        const product = JSON.parse(fs.readFileSync(path.join(vscode.env.appRoot, "product.json"), "utf8"));
        if (product.nameShort === "Codex" && typeof product.version === "string") { return product.version; }
    } catch { /* A host without Codex product metadata has no known binary version. */ }
    return undefined;
}

export async function remindAboutBinaryUpdate(context: vscode.ExtensionContext): Promise<void> {
    const baseline = "1.108.16453";
    const installed = runningCodexVersion();
    const comparison = compareBinaryVersions(installed, baseline);
    if (comparison === undefined || comparison > 0) { return; }
    const key = `frontier.binaryUpdateReminder.${baseline}`;
    if (context.globalState.get(key) === installed) { return; }
    await context.globalState.update(key, installed);
    const action = await vscode.window.showInformationMessage(
        `You’re running Codex ${installed}. Check for a newer version from the gear menu in the lower left under Check for Updates.`,
        "Check for Updates"
    );
    if (action) { await vscode.commands.executeCommand("update.checkForUpdate"); }
}

export function binaryAllowsSync(metadata: { meta?: { requiredBinary?: { codexBinary?: string } } }, manual: boolean): boolean {
    if (metadata.meta?.requiredBinary === undefined) { return true; }
    const required = metadata.meta.requiredBinary?.codexBinary;
    const installed = runningCodexVersion();
    if ((compareBinaryVersions(installed, required) ?? -1) >= 0) {
        return true;
    }
    const message = `Sync paused. This project requires Codex ${required}. Running version: ${installed ?? "unknown"}.`;
    notice ??= vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    notice.text = "$(cloud-download) Update Codex";
    notice.tooltip = message;
    notice.command = "update.checkForUpdate";
    notice.show();
    if (manual && prompted !== message) {
        prompted = message;
        void vscode.window.showWarningMessage(message, "Check for Updates").then(action => {
            if (action) { return vscode.commands.executeCommand("update.checkForUpdate"); }
        });
    }
    return false;
}

export function clearBinaryUpdateNotice(): void {
    notice?.dispose();
    notice = undefined;
    prompted = undefined;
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
