import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";
import { compareBinaryVersions } from "./binaryVersion";

const minimum = "1.108.13184";
let notice: vscode.StatusBarItem | undefined;
let prompted: string | undefined;

export function binaryAllowsSync(metadata: { meta?: { requiredBinary?: { codexBinary?: string } } }, manual: boolean): boolean {
    const declared = metadata.meta?.requiredBinary?.codexBinary ?? minimum;
    const required = (compareBinaryVersions(declared, minimum) ?? 0) < 0 ? minimum : declared;
    let installed: string | undefined;
    try {
        const product = JSON.parse(fs.readFileSync(path.join(vscode.env.appRoot, "product.json"), "utf8"));
        if (product.nameShort === "Codex") { installed = product.version; }
    } catch { /* Unknown host builds cannot satisfy a binary requirement. */ }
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
