import { binaryAllowsSync, localBinaryAllowsSync } from "../utils/binaryVersionGate";
import { activePins } from "../utils/pinDecisions";
import { getPinPolicy, persistAcceptedPins, discoverRemotePins, type DiscoveryResult } from "../utils/pinPolicy";
import { EXTENSION_PIN_POLICY } from "../utils/extensionPinFeatureFlag";
import { clearCurrentProjectPins } from "../utils/extensionPins";
import * as vscode from "vscode";
import * as path from "path";
import * as fs from "fs";
import { ConflictedFile, GitService } from "../git/GitService";
import { GitLabService } from "../gitlab/GitLabService";
import * as dugiteGit from "../git/dugiteGit";
import { PublishWorkspaceOptions } from "../commands/scmCommands";
import { StateManager } from "../state";
import { ResolvedFile } from "../extension";
import { MediaFilesStrategy } from "../types/state";
import type { MergeSnapshot } from "../git/mergeSnapshot";
import { checkMetadataVersionsForSync } from "../utils/extensionVersionChecker";
import {
    checkRequiredVersion,
    getInstalledExtensionVersions,
    handleOutdatedExtensionsForSync,
    ExtensionVersionInfo,
    readLocalPinnedExtensions,
} from "../utils/extensionVersionChecker";

export class SCMManager {
    private scmProvider: vscode.SourceControl;
    private workingTree: vscode.SourceControlResourceGroup;
    private staging: vscode.SourceControlResourceGroup;
    private fileSystemWatcher: vscode.FileSystemWatcher | undefined;
    public gitService: GitService;
    private gitLabService: GitLabService;
    private autoSyncEnabled: boolean = false;
    private autoSyncInterval: NodeJS.Timeout | undefined;
    private gitIgnorePatterns: string[] = [];
    private readonly context: vscode.ExtensionContext;
    private stateManager: StateManager;
    private syncStatusBarItem: vscode.StatusBarItem | undefined;
    private syncEventEmitter: vscode.EventEmitter<{
        status: "started" | "completed" | "error" | "skipped" | "progress";
        message?: string;
        progress?: {
            phase: string;
            loaded?: number;
            total?: number;
            description?: string;
        };
    }> = new vscode.EventEmitter();
    public readonly onSyncStatusChange = this.syncEventEmitter.event;
    private isSyncInProgress = false;

    constructor(gitLabService: GitLabService, context: vscode.ExtensionContext) {
        this.context = context;
        this.stateManager = StateManager.getInstance();
        this.gitService = new GitService(this.stateManager);
        this.gitLabService = gitLabService;

        // We'll initialize the SCM provider when we have a workspace
        this.scmProvider = vscode.scm.createSourceControl("frontier", "Frontier SCM");

        // Initialize resource groups
        this.workingTree = this.scmProvider.createResourceGroup("working", "Working Tree");
        this.staging = this.scmProvider.createResourceGroup("staging", "Staged Changes");

        // Set up input box for commit messages
        this.scmProvider.inputBox.placeholder = "Enter commit message";

        // Register sync commands
        this.registerCommands();
    }

    private getWorkspacePath(): string {
        const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
        if (!workspaceFolder) {
            throw new Error("No workspace folder found");
        }
        const path = workspaceFolder.uri.fsPath;
        // console.log("Using workspace path:", path);
        return path;
    }

    private async readLocalMediaStrategy(workspacePath: string): Promise<MediaFilesStrategy | undefined> {
        try {
            const settingsPath = path.join(workspacePath, ".project", "localProjectSettings.json");
            const content = await fs.promises.readFile(settingsPath, "utf8");
            const settings = JSON.parse(content);
            return settings.currentMediaFilesStrategy ?? settings.mediaFilesStrategy;
        } catch {
            return undefined;
        }
    }

    private async readLocalLfsSourceUrl(workspacePath: string): Promise<string | undefined> {
        try {
            const settingsPath = path.join(workspacePath, ".project", "localProjectSettings.json");
            const content = await fs.promises.readFile(settingsPath, "utf8");
            const settings = JSON.parse(content);
            return settings.lfsSourceRemoteUrl;
        } catch {
            return undefined;
        }
    }

    private async clearLocalLfsSourceUrl(workspacePath: string): Promise<void> {
        try {
            const settingsPath = path.join(workspacePath, ".project", "localProjectSettings.json");
            const content = await fs.promises.readFile(settingsPath, "utf8");
            const settings = JSON.parse(content);
            if (!settings.lfsSourceRemoteUrl) return;
            delete settings.lfsSourceRemoteUrl;
            await fs.promises.writeFile(settingsPath, JSON.stringify(settings, null, 4));
        } catch {
            // ignore
        }
    }

    private registerCommands(): void {
        // Manual sync command
        this.context.subscriptions.push(
            vscode.commands.registerCommand(
                "frontier.syncChanges",
                (options?: { commitMessage?: string }) => this.syncChanges(options, true)
            )
        );

        // Keep the existing binary command compatible; negotiated ignore mode removes pins.
        this.context.subscriptions.push(
            vscode.commands.registerCommand(
                "frontier.pushPinUpdate",
                (options?: { commitMessage?: string }) => this.syncChanges(options, true)
            )
        );

        // Toggle auto-sync command
        this.context.subscriptions.push(
            vscode.commands.registerCommand("frontier.toggleAutoSync", () => this.toggleAutoSync())
        );

        // Commit changes command (used by SCM input box)
        this.context.subscriptions.push(
            vscode.commands.registerCommand("frontier.commitChanges", () => this.commitChanges())
        );

        this.context.subscriptions.push(
            vscode.commands.registerCommand(
                "frontier.completeMerge",
                (
                    resolvedFiles: ResolvedFile[],
                    workspacePath: string | undefined,
                    snapshot?: MergeSnapshot
                ) => this.completeMerge(resolvedFiles, workspacePath, snapshot)
            )
        );
    }

    async createAndCloneProject(options: {
        name: string;
        description?: string;
        visibility?: "private" | "internal" | "public";
        groupId?: string;
        workspacePath?: string;
        path?: string;
        openWorkspace?: boolean;
    }): Promise<void> {
        try {
            // Initialize GitLab service and create project
            await this.gitLabService.initializeWithRetry();

            // Create the project
            const project = await this.gitLabService.createProject({
                name: options.name,
                description: options.description,
                visibility: options.visibility,
                groupId: options.groupId,
            });

            // Get workspace path
            let workspacePath = options.workspacePath;
            if (!workspacePath) {
                workspacePath = await this.promptForWorkspacePath(options.name);
            }
            if (!workspacePath) {
                throw new Error("No workspace path selected");
            }

            // Clone the repository using the token for authentication
            await this.cloneRepository(project.url, workspacePath);

            // Conditionally open the workspace (default to true for backward compatibility)
            const shouldOpenWorkspace = options.openWorkspace !== false;
            if (shouldOpenWorkspace) {
                // Open the workspace
                await this.openWorkspace(workspacePath);

                // Initialize SCM
                await this.initializeSCM(workspacePath);
            }

            vscode.window.showInformationMessage(`Project "${options.name}" is ready!`);
        } catch (error) {
            if (error instanceof Error) {
                vscode.window.showErrorMessage(
                    `Failed to set up project: ${error.message}`
                );
            }
            throw error;
        }
    }

    async cloneExistingRepository(
        repoUrl: string,
        cloneToPath?: string,
        openWorkspace: boolean = true,
        mediaStrategy?: "auto-download" | "stream-and-save" | "stream-only"
    ): Promise<void> {
        try {
            // Ensure GitLab service is initialized
            await this.gitLabService.initializeWithRetry();

            // Get GitLab credentials
            const gitlabToken = await this.gitLabService.getToken();
            if (!gitlabToken) {
                throw new Error("GitLab token not available");
            }

            // Extract project name from URL and construct authenticated URL
            const url = new URL(repoUrl);
            const projectName = url.pathname.split("/").pop()?.replace(".git", "") || "project";
            url.username = "oauth2";
            url.password = gitlabToken;

            // Get workspace path
            const workspacePath = cloneToPath || (await this.promptForWorkspacePath(projectName));
            if (!workspacePath) {
                throw new Error("No workspace path selected");
            }

            // Clone the repository with media strategy
            await this.cloneRepository(url.toString(), workspacePath, mediaStrategy);

            // Conditionally open the workspace
            if (openWorkspace) {
                await this.openWorkspace(workspacePath);

                // Initialize SCM only if workspace is opened
                await this.initializeSCM(workspacePath);
            }

            vscode.window.showInformationMessage("Project downloaded successfully!");
        } catch (error) {
            if (error instanceof Error) {
                vscode.window.showErrorMessage(`Failed to download project: ${error.message}`);
            }
            throw error;
        }
    }

    private async promptForWorkspacePath(defaultName: string): Promise<string | undefined> {
        vscode.window.showInformationMessage("Choose where to save the project");
        // Use the default downloads directory or home directory
        const homeDir = process.env.HOME || process.env.USERPROFILE;
        const defaultUri = vscode.Uri.file(path.join(homeDir || "", defaultName));

        const result = await vscode.window.showSaveDialog({
            defaultUri,
            title: "Select Workspace Location",
            filters: { "All Files": ["*"] },
        });

        if (result) {
            // Create the directory if it doesn't exist
            try {
                await vscode.workspace.fs.createDirectory(result);
                return result.fsPath;
            } catch (error) {
                vscode.window.showErrorMessage(
                    `Failed to create directory: ${
                        error instanceof Error ? error.message : "Unknown error"
                    }`
                );
                return undefined;
            }
        }
        return undefined;
    }

    private async cloneRepository(
        repoUrl: string,
        workspacePath: string, // this is the path to the local directory where the repository will be cloned
        mediaStrategy?: "auto-download" | "stream-and-save" | "stream-only"
    ): Promise<void> {
        try {
            const url = new URL(repoUrl);
            const gitlabToken = await this.gitLabService.getToken();
            if (!gitlabToken) {
                throw new Error("GitLab token not available");
            }

            // Set up authentication
            const auth = {
                username: "oauth2",
                password: gitlabToken,
            };

            // Persist repo strategy (defaults handled downstream)
            try {
                if (mediaStrategy) {
                    await this.stateManager.setRepoStrategy(workspacePath, mediaStrategy);
                }
            } catch {}

            // Clone the repository with media strategy
            await this.gitService.clone(repoUrl, workspacePath, auth, mediaStrategy);

            // Ensure remote is properly configured
            const remotes = await this.gitService.getRemotes(workspacePath);
            if (!remotes.some((r) => r.remote === "origin")) {
                await this.gitService.addRemote(workspacePath, "origin", repoUrl);
            }

            // console.log("Repository cloned successfully to:", workspacePath);
        } catch (error) {
            console.error("Clone error:", error);
            throw new Error(
                `Failed to download project: ${
                    error instanceof Error ? error.message : "Unknown error"
                }`
            );
        }
    }

    async initializeSCM(workspacePath: string): Promise<void> {
        try {
            // Check if git is initialized
            const hasGit = await this.gitService.hasGitRepository(workspacePath);
            if (!hasGit) {
                await this.gitService.init(workspacePath);
            }

            // Get current user info and configure git
            const user = await this.gitLabService.getCurrentUser();
            const authorName = user.name || user.username;
            const authorEmail = user.email || `${user.username}@users.noreply.gitlab.com`;
            await this.gitService.configureAuthor(workspacePath, authorName, authorEmail);

            // Set up file watcher
            this.setupFileWatcher(workspacePath);

            // Load .gitignore patterns
            await this.loadGitIgnore(workspacePath);

            // Check remote configuration
            const remotes = await this.gitService.getRemotes(workspacePath);
            const remoteUrl = await this.gitService.getRemoteUrl(workspacePath);

            if (remoteUrl && !remotes.some((r) => r.remote === "origin")) {
                await this.gitService.addRemote(workspacePath, "origin", remoteUrl);
            }

            console.log("SCM initialized successfully");
        } catch (error) {
            console.error("SCM initialization error:", error);
            throw new Error(
                `Failed to initialize SCM: ${
                    error instanceof Error ? error.message : "Unknown error"
                }`
            );
        }
    }

    private async openWorkspace(workspacePath: string): Promise<void> {
        const uri = vscode.Uri.file(workspacePath);
        await getPinPolicy();
        if (EXTENSION_PIN_POLICY.ignoreProjectPins) {
            // Fail closed when an older editor cannot save pins before opening.
            const commands = await vscode.commands.getCommands(true);
            if (!commands.includes("codex.openProjectFolder")) {
                throw new Error("Update Codex Editor and reload before opening this project. The editor must clear pins and select Default first.");
            }
            await vscode.commands.executeCommand("codex.openProjectFolder", uri.toString());
            return;
        }
        await vscode.commands.executeCommand("vscode.openFolder", uri);
    }

    private async loadGitIgnore(workspacePath: string): Promise<void> {
        try {
            const gitIgnoreUri = vscode.Uri.file(path.join(workspacePath, ".gitignore"));
            try {
                const content = await vscode.workspace.fs.readFile(gitIgnoreUri);
                this.gitIgnorePatterns = Buffer.from(content)
                    .toString("utf8")
                    .split("\n")
                    .map((line) => line.trim())
                    .filter((line) => line && !line.startsWith("#"));
            } catch (error) {
                // It's okay if .gitignore doesn't exist
                this.gitIgnorePatterns = [];
            }
        } catch (error) {
            console.error("Error loading .gitignore:", error);
            this.gitIgnorePatterns = [];
        }
    }

    private shouldIgnoreFile(filePath: string): boolean {
        const relativePath = vscode.workspace.asRelativePath(filePath);
        return this.gitIgnorePatterns.some((pattern) => {
            if (pattern.endsWith("/")) {
                return relativePath.startsWith(pattern);
            }
            return new RegExp(`^${pattern.replace(/\*/g, ".*")}$`).test(relativePath);
        });
    }

    private setupFileWatcher(workspacePath: string): void {
        // Dispose existing watcher if any
        this.fileSystemWatcher?.dispose();

        // Create new watcher for all files in workspace
        this.fileSystemWatcher = vscode.workspace.createFileSystemWatcher(
            new vscode.RelativePattern(workspacePath, "**/*")
        );

        // Handle file changes
        this.fileSystemWatcher.onDidChange(async (uri) => {
            if (this.autoSyncEnabled && !this.shouldIgnoreFile(uri.fsPath)) {
                await this.syncChanges();
            }
        });

        this.fileSystemWatcher.onDidCreate(async (uri) => {
            if (this.autoSyncEnabled && !this.shouldIgnoreFile(uri.fsPath)) {
                await this.syncChanges();
            }
        });

        this.fileSystemWatcher.onDidDelete(async (uri) => {
            if (this.autoSyncEnabled && !this.shouldIgnoreFile(uri.fsPath)) {
                await this.syncChanges();
            }
        });
    }

    private pinDiscovery: Promise<DiscoveryResult> | undefined;
    async discoverProjectPins(): Promise<DiscoveryResult> {
        if (this.pinDiscovery) { return this.pinDiscovery; }
        this.pinDiscovery = (async () => discoverRemotePins(this.getWorkspacePath(), () => this.gitLabService.getToken()))();
        try { return await this.pinDiscovery; } finally { this.pinDiscovery = undefined; }
    }

    private async handleRemotePinValidation(
        remotePins: Record<string, { version: string; url: string }> | undefined,
        isManualSync: boolean
    ): Promise<{ canSync: boolean; pinnedIds: Set<string> }> {
        const policy = await getPinPolicy();
        if (policy) {
            return { canSync: policy.phase === "ready", pinnedIds: new Set(Object.keys(activePins(policy.pins))) };
        }
        // Delegate to the Conductor (handles Admin Intent > Remote > Local priority).
        // setRemotePins fires before aborting so the Conductor can start downloading.
        try {
            await vscode.commands.executeCommand("codex.conductor.setRemotePins", remotePins);

            // Ask the Conductor for mismatches.
            const mismatches = await vscode.commands.executeCommand<{
                extensionId: string;
                pinnedVersion: string;
                runningVersion: string | null;
            }[]>("codex.conductor.getPinMismatches");

            if (mismatches && mismatches.length > 0) {
                // Return canSync: false to block the fetch loop.
                // checkMetadataVersionsForSync will handle showing the notification
                // on the next iteration (or if we're in the pre-sync check).
                return { canSync: false, pinnedIds: new Set() };
            }

            // Also get effective pinned IDs so we can bypass requiredExtensions checks
            const effectivePins = await vscode.commands.executeCommand<Record<string, any>>(
                "codex.conductor.getEffectivePinnedExtensions"
            );
            return { canSync: true, pinnedIds: new Set(Object.keys(effectivePins || {})) };
        } catch {
            return { canSync: true, pinnedIds: new Set() };
        }
    }

    async syncChanges(
        options?: { commitMessage?: string },
        isManualSync: boolean = false
    ): Promise<{
        hasConflicts: boolean;
        conflicts?: ConflictedFile[];
        /** True when sync was blocked by a pre-condition (e.g., outdated extensions). */
        blocked?: boolean;
        /**
         * Optional diagnostics to help clients validate remote changes vs merged conflicts.
         */
        allChangedFilePaths?: string[];
        remoteChangedFilePaths?: string[];
        /**
         * Commits the conflict list was computed from. Clients hand this back to
         * completeMerge so the merge is verified against exactly those commits.
         */
        mergeSnapshot?: MergeSnapshot;
        uploadedLfsFiles?: string[];
    }> {
        // In-memory guard: prevents a second call from slipping through
        // between the isSyncLocked() check and the actual filesystem lock acquisition
        if (this.isSyncInProgress) {
            this.syncEventEmitter.fire({ status: "skipped", message: "Sync already in progress" });
            return { hasConflicts: false };
        }
        this.isSyncInProgress = true;

        try {
            return await this._syncChangesInner(options, isManualSync);
        } finally {
            this.isSyncInProgress = false;
        }
    }

    private async _syncChangesInner(
        options?: { commitMessage?: string },
        isManualSync: boolean = false
    ): Promise<{
        hasConflicts: boolean;
        conflicts?: ConflictedFile[];
        blocked?: boolean;
        allChangedFilePaths?: string[];
        remoteChangedFilePaths?: string[];
        mergeSnapshot?: MergeSnapshot;
        uploadedLfsFiles?: string[];
    }> {
        // Check extension version compatibility with project metadata before syncing
        const canSync = await checkMetadataVersionsForSync(this.context, isManualSync);
        if (!canSync) {
            return { hasConflicts: false, blocked: true };
        }

        // Check if another sync is already in progress before firing 'started' event
        if (this.gitService.isSyncLocked()) {
            this.syncEventEmitter.fire({ status: "skipped", message: "Sync already in progress" });
            vscode.window.showInformationMessage(
                "Sync already in progress. Please wait for it to finish."
            );
            return { hasConflicts: false };
        }

        // Fire sync started event (only if lock is free)
        this.syncEventEmitter.fire({ status: "started", message: "Synchronization started" });

        // Create or show the status bar item
        if (!this.syncStatusBarItem) {
            this.syncStatusBarItem = vscode.window.createStatusBarItem(
                vscode.StatusBarAlignment.Right,
                100
            );
        }

        // Start animation
        let animationFrame = 0;
        const animationFrames = ["$(cloud-upload)", "$(cloud)", "$(cloud-download)"];
        const animationInterval = setInterval(() => {
            if (this.syncStatusBarItem) {
                this.syncStatusBarItem.text = `${animationFrames[animationFrame]} Syncing...`;
                this.syncStatusBarItem.show();
                animationFrame = (animationFrame + 1) % animationFrames.length;
            }
        }, 500);

        let syncSucceeded = false;
        try {
            await clearCurrentProjectPins();
            const token = await this.gitLabService.getToken();
            if (!token) {
                throw new Error("Not logged in. Please sign in first.");
            }

            const auth = {
                username: "oauth2",
                password: token,
            };

            const workspacePath = this.getWorkspacePath();
            const user = await this.gitLabService.getCurrentUser();
            if (!user) {
                throw new Error("Could not get user information from GitLab");
            }

            const author = {
                name: user.name || user.username,
                email: user.email || `${user.username}@users.noreply.gitlab.com`,
            };

            // Fetch and check remote metadata.json requirements without merging
            try {
                // Ticket belongs to this fetch; slower earlier requests cannot overwrite it.
                const coordinated = await getPinPolicy();
                const pinBranch = await dugiteGit.currentBranch(workspacePath);
                const pinOrigin = (await dugiteGit.listRemotes(workspacePath)).find(remote => remote.remote === "origin")?.url;
                const pinTicket = coordinated && pinBranch && pinOrigin
                    ? await vscode.commands.executeCommand<{ session: string; request: number }>("codex.conductor.beginRemotePinCheck", { origin: pinOrigin, branch: pinBranch }) : undefined;
                await dugiteGit.fetchOrigin(workspacePath, auth);

                const currentBranch = await dugiteGit.currentBranch(workspacePath);
                if (currentBranch) {
                    const remoteRef = `refs/remotes/origin/${currentBranch}`;
                    let remoteHead: string | undefined;
                    try {
                        remoteHead = await dugiteGit.resolveRef(workspacePath, remoteRef);
                    } catch (e) {
                        // No remote branch yet; skip remote metadata check
                    }

                    if (remoteHead) {
                        try {
                            const blob = await dugiteGit.readBlobAtRef(
                                workspacePath,
                                remoteHead,
                                "metadata.json",
                            );
                            const text = new TextDecoder().decode(blob);
                            const remoteMetadata = JSON.parse(text) as {
                                meta?: {
                                    requiredBinary?: { codexBinary?: string };
                                    requiredExtensions?: {
                                        codexEditor?: string;
                                        frontierAuthentication?: string;
                                    };
                                    pinnedExtensions?: Record<string, { version: string; url: string }>;
                                };
                            };

                            if (!binaryAllowsSync(remoteMetadata, isManualSync)) { return { hasConflicts: false, blocked: true }; }
                            if (pinTicket) {
                                if (currentBranch !== pinBranch || (await dugiteGit.listRemotes(workspacePath)).find(remote => remote.remote === "origin")?.url !== pinOrigin) { return { hasConflicts: false, blocked: true }; }
                                if (!remoteMetadata || typeof remoteMetadata !== "object" || Array.isArray(remoteMetadata) || (remoteMetadata.meta !== undefined && (!remoteMetadata.meta || typeof remoteMetadata.meta !== "object" || Array.isArray(remoteMetadata.meta)))) { throw new Error("Invalid remote metadata"); }
                                const accepted = await vscode.commands.executeCommand<{ accepted: boolean; phase: string; generation: number; pendingIntent?: boolean }>("codex.conductor.acceptRemotePinSnapshot", {
                                    ...pinTicket, snapshot: { origin: pinOrigin, branch: currentBranch, commit: remoteHead, pins: (remoteMetadata.meta?.pinnedExtensions === undefined ? {} : remoteMetadata.meta.pinnedExtensions) }
                                });
                                if (!accepted?.accepted) { return { hasConflicts: false, blocked: true }; }
                                await persistAcceptedPins(workspacePath, accepted.generation);
                                const settled = await vscode.commands.executeCommand<{ phase: string }>("codex.conductor.reconcilePinPolicy");
                                if (settled?.phase !== "ready") { return { hasConflicts: false, blocked: true }; }
                            }
                            const { canSync: canSyncPins, pinnedIds } = EXTENSION_PIN_POLICY.ignoreProjectPins
                                ? { canSync: true, pinnedIds: new Set<string>() }
                                : await this.handleRemotePinValidation(remoteMetadata.meta?.pinnedExtensions, isManualSync);
                            if (!canSyncPins) { return { hasConflicts: false }; }
                            const required = remoteMetadata.meta?.requiredExtensions;
                            if (required) {
                                const { codexEditorVersion, frontierAuthVersion } =
                                    getInstalledExtensionVersions();
                                const outdated: ExtensionVersionInfo[] = [];

                                const isOutdatedOrUnknown = (check: ReturnType<typeof checkRequiredVersion>): boolean =>
                                    check.kind === "unknown_current" || (check.kind === "ok" && check.comparison < 0);

                                const codexCheck = checkRequiredVersion(codexEditorVersion, required.codexEditor ?? "", "Codex Editor");
                                const frontierCheck = checkRequiredVersion(frontierAuthVersion, required.frontierAuthentication ?? "", "Frontier Authentication");

                                if (required.codexEditor && !pinnedIds.has("project-accelerate.codex-editor-extension") && isOutdatedOrUnknown(codexCheck)) {
                                    outdated.push({
                                        extensionId: "project-accelerate.codex-editor-extension",
                                        currentVersion: codexEditorVersion ?? "unknown",
                                        latestVersion: required.codexEditor,
                                        isOutdated: true,
                                        downloadUrl: "",
                                        displayName: "Codex Editor",
                                    });
                                }

                                if (required.frontierAuthentication && !pinnedIds.has("frontier-rnd.frontier-authentication") && isOutdatedOrUnknown(frontierCheck)) {
                                    outdated.push({
                                        extensionId: "frontier-rnd.frontier-authentication",
                                        currentVersion: frontierAuthVersion ?? "unknown",
                                        latestVersion: required.frontierAuthentication,
                                        isOutdated: true,
                                        downloadUrl: "",
                                        displayName: "Frontier Authentication",
                                    });
                                }

                                if (outdated.length > 0) {
                                    const allow = await handleOutdatedExtensionsForSync(
                                        this.context,
                                        outdated,
                                        isManualSync
                                    );
                                    if (!allow) {
                                        return { hasConflicts: false, blocked: true };
                                    }
                                }
                            }
                        } catch (readErr) {
                            // Malformed/unreadable policy is not permission to merge an unverified state.
                            if (coordinated) { return { hasConflicts: false, blocked: true }; }
                            // Legacy host: preserve existing behavior.
                        }
                    }
                }
            } catch (remoteCheckErr) {
                // Remote fetch failed; continue to normal sync path
            }

            // Try to sync and get result with progress reporting
            const syncResult = await this.gitService.syncChanges(workspacePath, auth, author, {
                ...options,
                onProgress: (phase, loaded, total, description) => {
                    // Fire progress event to UI
                    this.syncEventEmitter.fire({
                        status: "progress",
                        message: description || `${phase}: ${loaded}/${total}`,
                        progress: {
                            phase,
                            loaded,
                            total,
                            description,
                        },
                    });
                },
            });

            // If sync was skipped due to a lock, inform the user and do not show "Synced"
            if (syncResult.skippedDueToLock) {
                clearInterval(animationInterval);
                if (this.syncStatusBarItem) {
                    this.syncStatusBarItem.text = `$(lock) Sync skipped (another sync in progress)`;
                    this.syncStatusBarItem.show();
                    setTimeout(() => {
                        this.syncStatusBarItem?.hide();
                    }, 4000);
                }
                vscode.window.showWarningMessage(
                    "Sync skipped: another sync is already in progress. If this keeps happening, try restarting the app."
                );
                // Fire sync skipped event
                this.syncEventEmitter.fire({
                    status: "skipped",
                    message: "Sync skipped: another sync in progress",
                });
                return { hasConflicts: false };
            }

            // If device was offline, report it instead of showing success
            if (syncResult.offline) {
                clearInterval(animationInterval);
                if (this.syncStatusBarItem) {
                    this.syncStatusBarItem.text = `$(cloud-offline) Sync skipped (offline)`;
                    this.syncStatusBarItem.show();
                    setTimeout(() => {
                        this.syncStatusBarItem?.hide();
                    }, 4000);
                }
                this.syncEventEmitter.fire({
                    status: "skipped",
                    message: "Sync skipped: device is offline",
                });
                return { hasConflicts: false };
            }

            // If we have conflicts, return them to client. The snapshot must
            // travel with the conflict list: completeMerge verifies the merge
            // against these exact commits, and without it the guard can only
            // fall back to whatever HEAD/origin point at when completeMerge starts.
            if (syncResult.hadConflicts && syncResult.conflicts) {
                return {
                    hasConflicts: true,
                    conflicts: syncResult.conflicts,
                    allChangedFilePaths: syncResult.allChangedFilePaths,
                    remoteChangedFilePaths: syncResult.remoteChangedFilePaths,
                    mergeSnapshot: syncResult.mergeSnapshot,
                    uploadedLfsFiles: syncResult.uploadedLfsFiles,
                };
            }

            // Everything synced successfully
            syncSucceeded = true;
            return { hasConflicts: false, uploadedLfsFiles: syncResult.uploadedLfsFiles };
        } catch (error) {
            console.error("Sync error:", error);
            // Fire sync error event
            this.syncEventEmitter.fire({
                status: "error",
                message: error instanceof Error ? error.message : "Sync error",
            });
            throw error;
        } finally {
            // Stop animation and update status
            clearInterval(animationInterval);
            if (this.syncStatusBarItem) {
                this.syncStatusBarItem.text = `$(cloud) Synced`;
                // Hide after a short delay
                setTimeout(() => {
                    if (this.syncStatusBarItem) {
                        this.syncStatusBarItem.hide();
                    }
                }, 3000);
            }
            // Fire sync completed event only if sync succeeded
            if (syncSucceeded) {
                await clearCurrentProjectPins();
                this.syncEventEmitter.fire({
                    status: "completed",
                    message: "Synchronization complete",
                });
                if (!EXTENSION_PIN_POLICY.ignoreProjectPins) {
                    // After a successful sync (fetch -> merge -> push), the local and remote
                    // states are converged. We refresh remotePinnedExtensions storage to match
                    // what we just pushed, ensuring the Conductor sees the latest pins on next reload.
                    try {
                        const convergedPins = await readLocalPinnedExtensions();
                        await vscode.commands.executeCommand("codex.conductor.setRemotePins", convergedPins);
                    } catch (e) {
                        console.error("[SCMManager] Failed to refresh remote pins after sync:", e);
                    }

                    // Clear the admin intent (override) since the change is now authoritative on the remote.
                    try {
                        if (await getPinPolicy()) {
                            // Only clear intent after observing the successful publication on the remote.
                            const confirmed = await this.discoverProjectPins();
                            if (confirmed.kind === "verified") { await vscode.commands.executeCommand("codex.conductor.clearAdminPinIntent"); }
                        } else { await vscode.commands.executeCommand("codex.conductor.clearAdminPinIntent"); }
                        await vscode.commands.executeCommand("codex.conductor.setSyncCompletedAt", Date.now());
                    } catch {}
                }
            }
        }
    }

    enableAutoSync(workspacePath: string, intervalMinutes: number = 5): void {
        this.autoSyncEnabled = true;
        this.autoSyncInterval = setInterval(
            () => {
                this.syncChanges().catch((error) => {
                    console.error("Auto-sync error:", error);
                    vscode.window.showErrorMessage(
                        `Auto-sync failed: ${
                            error instanceof Error ? error.message : "Unknown error"
                        }`
                    );
                });
            },
            intervalMinutes * 60 * 1000
        );
    }

    disableAutoSync(): void {
        this.autoSyncEnabled = false;
        if (this.autoSyncInterval) {
            clearInterval(this.autoSyncInterval);
            this.autoSyncInterval = undefined;
        }
    }

    isAutoSyncEnabled(): boolean {
        return this.autoSyncEnabled;
    }

    private async commitChanges(): Promise<void> {
        try {
            const message = this.scmProvider.inputBox.value;
            if (!message) {
                throw new Error("Please enter a commit message");
            }

            const workspacePath = this.getWorkspacePath();

            if (!await localBinaryAllowsSync(workspacePath, true)) { return; }

            // Get current user info for commit author details
            const user = await this.gitLabService.getCurrentUser();

            // Clear pins before staging so the uploaded commit includes their removal.
            await clearCurrentProjectPins();
            await this.gitService.addAll(workspacePath);

            // Commit
            await this.gitService.commit(workspacePath, message, {
                name: user.name || user.username,
                email: user.email || `${user.username}@users.noreply.gitlab.com`,
            });

            // Clear the input box
            this.scmProvider.inputBox.value = "";

            // Push changes
            const token = await this.gitLabService.getToken();
            if (!token) {
                throw new Error("Not logged in. Please sign in first.");
            }

            const auth = {
                username: "oauth2",
                password: token,
            };

            await this.gitService.push(workspacePath, auth, {
                author: { name: user.name || user.username, email: user.email || `${user.username}@users.noreply.gitlab.com` },
            });

            vscode.window.showInformationMessage("Changes uploaded successfully");
        } catch (error) {
            if (error instanceof Error) {
                vscode.window.showErrorMessage(`Failed to upload changes: ${error.message}`);
            }
        }
    }

    private async toggleAutoSync(): Promise<void> {
        this.autoSyncEnabled = !this.autoSyncEnabled;
        vscode.window.showInformationMessage(
            `Auto-sync is now ${this.autoSyncEnabled ? "enabled" : "disabled"}`
        );
    }

    async publishWorkspace(options: {
        name: string;
        description?: string;
        visibility?: "private" | "internal" | "public";
        groupId?: string;
    }): Promise<void> {
        // Guard against concurrent sync operations for the entire publish flow.
        // publishWorkspace calls gitService.syncChanges() directly (bypassing
        // SCMManager.syncChanges()), so without this guard a scheduled auto-sync
        // can slip through _syncChangesInner, pass the early lock check, start a
        // slow fetchOrigin, and then collide with publish's lock acquisition —
        // producing a spurious "Sync skipped" warning to the user.
        this.isSyncInProgress = true;
        this.syncEventEmitter.fire({ status: "started", message: "Publishing workspace..." });

        try {
            console.log("Starting workspace publish with options:", options);

            // Block publish if installed extensions are older than what metadata.json requires
            const canPublish = await checkMetadataVersionsForSync(this.context, true);
            if (!canPublish) {
                throw new Error(
                    "Cannot publish: one or more extensions need updating. Please update your extensions and try again."
                );
            }

            // Initialize GitLab service
            await this.gitLabService.initializeWithRetry();

            // Get workspace path
            const workspacePath = this.getWorkspacePath();
            console.log("Using workspace path:", workspacePath);

            // Create the project
            console.log("Creating GitLab project...");
            const project = await this.gitLabService.createProject({
                name: options.name,
                description: options.description,
                visibility: options.visibility,
                groupId: options.groupId,
            });
            console.log("Project created successfully:", project);

            // Initialize git repository if not already initialized
            const isGitRepo = await this.gitService.hasGitRepository(workspacePath);
            if (!isGitRepo) {
                console.log("Initializing git repository...");
                await this.gitService.init(workspacePath);
            }

            // Add remote if not already added
            const currentRemoteUrl = await this.gitService.getRemoteUrl(workspacePath);
            if (!currentRemoteUrl) {
                console.log("Adding git remote...");
                await this.gitService.addRemote(workspacePath, "origin", project.url);
            }

            // Acquire GitLab token before staging so LFS uploads can authenticate
            const gitlabToken = await this.gitLabService.getToken();
            if (!gitlabToken) {
                throw new Error("GitLab token not available");
            }

            // Sync media strategy from local project settings (if present)
            const localStrategy = await this.readLocalMediaStrategy(workspacePath);
            if (localStrategy) {
                await this.stateManager.setRepoStrategy(workspacePath, localStrategy);
            }

            // If stream-only/stream-and-save, temporarily download LFS bytes before publishing
            let restoreStrategy: MediaFilesStrategy | undefined;
            try {
                restoreStrategy = await this.gitService.prepareLfsBytesForPublish(workspacePath, {
                    username: "oauth2",
                    password: gitlabToken,
                });
            } catch (e) {
                throw new Error(
                    "Cannot publish in stream-only mode: LFS objects are missing. Switch to auto-download and retry."
                );
            }

            // If we have a source LFS remote URL, attempt to hydrate bytes before staging
            const sourceLfsUrl = await this.readLocalLfsSourceUrl(workspacePath);
            if (sourceLfsUrl) {
                const lfsBaseUrl = sourceLfsUrl.endsWith(".git") ? sourceLfsUrl : `${sourceLfsUrl}.git`;
                await this.gitService.downloadLfsObjectsForPublish(workspacePath, {
                    username: "oauth2",
                    password: gitlabToken,
                }, lfsBaseUrl);
            }

            // Add all files (LFS-aware)
            console.log("Adding files to git (LFS-aware)...");
            await this.gitService.addAllWithLFS(workspacePath, {
                username: "oauth2",
                password: gitlabToken,
            });

            // Restore original media strategy after staging
            if (restoreStrategy) {
                await this.gitService.restoreMediaStrategyAfterPublish(workspacePath, restoreStrategy);
            }

            // Create initial commit
            console.log("Creating initial commit...");
            const user = await this.gitLabService.getCurrentUser();
            await this.gitService.commit(workspacePath, "Initial commit", {
                name: user.name || user.username,
                email: user.email || `${user.username}@users.noreply.gitlab.com`,
            });

            // After creating the initial commit, run a full sync so publish behaves
            // exactly like our normal sync flow (fetch, fast-forward, merge, push).
            const auth = {
                username: "oauth2",
                password: gitlabToken,
            };
            const author = {
                name: user.name || user.username,
                email: user.email || `${user.username}@users.noreply.gitlab.com`,
            };

            console.log("Running full sync as part of publish...");
            this.syncEventEmitter.fire({ status: "progress", message: "Publishing: syncing changes" });

            const syncResult = await this.gitService.syncChanges(workspacePath, auth, author, {
                commitMessage: "Initial commit",
                onProgress: (phase, loaded, total, description) => {
                    this.syncEventEmitter.fire({
                        status: "progress",
                        message: description || `${phase}: ${loaded}/${total}`,
                        progress: { phase, loaded, total, description },
                    });
                },
            });

            if (syncResult.skippedDueToLock) {
                this.syncEventEmitter.fire({ status: "error", message: "Publish failed: sync lock was held by another operation" });
                throw new Error(
                    "Publish failed: another sync operation was in progress. Please try again."
                );
            }

            if (syncResult.offline) {
                this.syncEventEmitter.fire({ status: "error", message: "Publish failed: device is offline" });
                throw new Error(
                    "Publish failed: you appear to be offline. Please check your internet connection and try again."
                );
            }

            if (syncResult.hadConflicts) {
                this.syncEventEmitter.fire({ status: "error", message: "Publish encountered merge conflicts" });
                throw new Error(
                    "Publish encountered merge conflicts with remote. Please resolve conflicts via sync before publishing."
                );
            }

            // Verify the push actually reached the remote by checking the remote tracking ref
            try {
                const currentBranch = await dugiteGit.currentBranch(workspacePath);
                if (currentBranch) {
                    const localHead = await dugiteGit.resolveRef(workspacePath, "HEAD");
                    await dugiteGit.fetchOrigin(workspacePath, auth);
                    const remoteRef = `refs/remotes/origin/${currentBranch}`;
                    const remoteHead = await dugiteGit.resolveRef(workspacePath, remoteRef);
                    if (localHead !== remoteHead) {
                        console.error("[PublishWorkspace] Post-push verification failed: local HEAD", localHead, "!= remote HEAD", remoteHead);
                        throw new Error("Publish failed: files were not pushed to the remote. Please try again.");
                    }
                    console.log("[PublishWorkspace] Post-push verification passed: remote HEAD matches local HEAD");
                }
            } catch (verifyError) {
                if (verifyError instanceof Error && verifyError.message.includes("Publish failed")) {
                    throw verifyError;
                }
                console.warn("[PublishWorkspace] Could not verify push (non-fatal):", verifyError);
            }

            // Initialize SCM
            console.log("Initializing SCM...");
            await this.initializeSCM(workspacePath);

            // Clear LFS source URL after successful publish
            await this.clearLocalLfsSourceUrl(workspacePath);

            this.syncEventEmitter.fire({ status: "completed", message: "Publish sync complete" });

            vscode.window.showInformationMessage(
                `Project published successfully!`
            );
        } catch (error) {
            console.error("Error in publishWorkspace:", error);
            this.syncEventEmitter.fire({
                status: "error",
                message: error instanceof Error ? error.message : "Publish error",
            });
            if (error instanceof Error) {
                const errorMessage = error.message;
                vscode.window.showErrorMessage(`Failed to publish project: ${errorMessage}`);
                throw new Error(`Failed to publish workspace: ${errorMessage}`); // Keep technical for error propagation
            }
            throw error;
        } finally {
            this.isSyncInProgress = false;
        }
    }

    // Add new method to complete merge
    async completeMerge(
        resolvedFiles: ResolvedFile[],
        workspacePath: string | undefined,
        snapshot?: MergeSnapshot
    ): Promise<void> {
        const token = await this.gitLabService.getToken();
        if (!token) {
            throw new Error("GitLab token not found");
        }

        const auth = {
            username: "oauth2",
            password: token,
        };

        const user = await this.gitLabService.getCurrentUser();
        if (!user) {
            throw new Error("Could not get user information");
        }

        const author = {
            name: user.name || user.username,
            email: user.email || `${user.username}@users.noreply.gitlab.com`,
        };

        if (!workspacePath) {
            workspacePath = this.getWorkspacePath();
        }
        await this.gitService.completeMerge(workspacePath, auth, author, resolvedFiles, snapshot);
        await clearCurrentProjectPins();
    }
}
