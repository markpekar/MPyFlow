import * as path from "node:path";
import * as vscode from "vscode";
import {
  BridgeRpcError,
  MpremoteBridge,
  resolveMountedSubdirPath,
  UART_INTERFERENCE_RPC_CODE,
} from "../bridge/MpremoteBridge";
import { ReplTerminal } from "../terminal/ReplTerminal";
import { ExtensionLogger } from "../utils/ExtensionLogger";
import { detectLocalMountHint, findContainingWorkspaceRoot } from "./MountHintHelper";

export class UartRecoveryCancelledError extends Error {
  constructor(message = "Operation cancelled to keep background jobs running") {
    super(message);
    this.name = "UartRecoveryCancelledError";
  }
}

export function isUartInterferenceError(err: unknown): boolean {
  return err instanceof BridgeRpcError && err.code === UART_INTERFERENCE_RPC_CODE;
}

export function isSerialPortDisconnectError(msg: string): boolean {
  return (
    /ClearCommError|WriteFile failed|GetOverlappedResult failed|PermissionError\(13|Access is denied|Отказано в доступе|Device disconnected|Serial port .* is closed|The device does not recognize the command/i.test(
      msg
    )
  );
}

export interface ExecutionControllerDeps {
  onRunningFileChange: (fileKey: string | null) => void;
  onReconnected: () => void;
  onRunStarted?: () => void;
}

export interface ExternalExecutionHooks {
  isRunning: () => boolean;
  stop: () => Promise<void>;
}

/**
 * Coordinates script execution, REPL terminal lifecycle, stop confirmations,
 * and serial disconnect recovery UX.
 */
export class ExecutionController {
  private replTerminalInstance: vscode.Terminal | undefined;
  private replPty: ReplTerminal | undefined;
  private activeExecPromise: Promise<void> | null = null;
  private startingRun = false;
  private externalHooks?: ExternalExecutionHooks;

  constructor(
    private readonly bridge: MpremoteBridge,
    private readonly logger: ExtensionLogger,
    private readonly deps: ExecutionControllerDeps
  ) {}

  public setExternalExecutionHooks(hooks: ExternalExecutionHooks): void {
    this.externalHooks = hooks;
  }

  public get isLocalRunning(): boolean {
    return Boolean(this.activeExecPromise);
  }

  public get isRunning(): boolean {
    return Boolean(this.activeExecPromise) || Boolean(this.externalHooks?.isRunning());
  }

  public setScriptRunning(running: boolean, fileKey: string | null = null): void {
    void vscode.commands.executeCommand("setContext", "espMpremote.isScriptRunning", running);
    this.deps.onRunningFileChange(running ? fileKey : null);
  }

  public clearRunningState(): void {
    this.activeExecPromise = null;
    this.setScriptRunning(false);
  }

  public ensureReplTerminal(preserveFocus = false): ReplTerminal {
    if (!this.replTerminalInstance || !this.replPty) {
      this.replPty = new ReplTerminal(this.bridge);
      this.replTerminalInstance = vscode.window.createTerminal({
        name: `MPyFlow Terminal (${this.bridge.currentPort ?? "offline"})`,
        pty: this.replPty,
      });
    }
    this.replTerminalInstance.show(preserveFocus);
    return this.replPty;
  }

  public registerTerminalCloseListener(): vscode.Disposable {
    return vscode.window.onDidCloseTerminal((term) => {
      if (term === this.replTerminalInstance) {
        this.replTerminalInstance = undefined;
        this.replPty = undefined;
      }
    });
  }

  public async confirmStopRunningScript(
    actionDescription: string,
    confirmLabel = "Stop & Continue"
  ): Promise<boolean> {
    if (!this.isRunning) {
      return true;
    }
    const choice = await vscode.window.showWarningMessage(
      `${actionDescription} will stop the currently running script.`,
      { modal: true },
      confirmLabel
    );
    if (choice !== confirmLabel) {
      return false;
    }
    await this.stopRunningTaskIfAny();
    return true;
  }

  public async stopLocalRunningTaskIfAny(): Promise<void> {
    if (!this.bridge.currentPort) {
      return;
    }
    const prev = this.activeExecPromise;
    if (prev) {
      this.logger.log("[ext] Stopping currently running script before starting new task...");
      try {
        await this.bridge.interrupt();
      } catch {
        // ignore interrupt errors
      }
      await Promise.race([
        prev.catch(() => {}),
        new Promise<void>((resolve) => setTimeout(resolve, 2500)),
      ]);
      if (this.activeExecPromise === prev) {
        this.activeExecPromise = null;
        this.setScriptRunning(false);
      }
    }
  }

  public async stopRunningTaskIfAny(): Promise<void> {
    await this.stopLocalRunningTaskIfAny();
    if (this.bridge.currentPort && this.externalHooks?.isRunning()) {
      this.logger.log("[ext] Stopping active MCP script before starting new task...");
      await this.externalHooks.stop();
      this.setScriptRunning(false);
    }
  }

  public async runWithUartRecovery<T>(
    actionDescription: string,
    operation: () => PromiseLike<T>
  ): Promise<T> {
    try {
      return await operation();
    } catch (err) {
      if (!isUartInterferenceError(err) || !this.bridge.currentPort) {
        throw err;
      }
      const choice = await vscode.window.showWarningMessage(
        `${actionDescription} was interrupted by background serial output (e.g. Timer, BLE.irq, or Pin.irq printing to UART). Soft-reset the board to stop background jobs and retry?`,
        { modal: true },
        "Soft Reset & Retry"
      );
      if (choice !== "Soft Reset & Retry") {
        throw new UartRecoveryCancelledError();
      }
      await this.bridge.softReset(true);
      return await operation();
    }
  }

  public reportRunFailure(
    msgOrErr: unknown,
    port: string | null,
    term?: ReplTerminal,
    onSoftResetRetry?: () => Promise<void>
  ): void {
    const msg = msgOrErr instanceof Error ? msgOrErr.message : String(msgOrErr);
    if (isSerialPortDisconnectError(msg)) {
      const target = port ?? "device";
      const summary =
        `Connection to ${target} was lost while running the script. ` +
        `The board may have reset/browned out, been unplugged, or another app accessed the port.`;
      term?.writeError(`\n${summary}\n(${msg})\n`);
      this.logger.log(`[ext] Serial disconnect during run on ${target}: ${msg}`);
      void vscode.window
        .showErrorMessage(summary, "Reconnect", "Driver Help")
        .then(async (choice) => {
          if (choice === "Reconnect") {
            if (port && !this.bridge.currentPort) {
              const baudrate = vscode.workspace
                .getConfiguration("espMpremote")
                .get<number>("baudrate", 115200);
              try {
                await this.bridge.connect(port, baudrate);
                this.deps.onReconnected();
                vscode.window.setStatusBarMessage(`$(plug) Reconnected to ${port}`, 3000);
                return;
              } catch {
                // Fall back to device picker if direct reconnect fails
              }
            }
            await vscode.commands.executeCommand("espMpremote.connectDevice");
          } else if (choice === "Driver Help") {
            await vscode.commands.executeCommand("espMpremote.showDriverHelp");
          }
        });
      return;
    }
    if (isUartInterferenceError(msgOrErr)) {
      const target = port ?? "device";
      const summary =
        `Could not enter Raw REPL on ${target} because background serial output ` +
        `(e.g. Timer, BLE.irq, or Pin.irq) is flooding UART.`;
      term?.writeError(`\n${summary}\n(${msg})\n`);
      this.logger.log(`[ext] UART interference during run on ${target}: ${msg}`);
      if (onSoftResetRetry) {
        void vscode.window
          .showErrorMessage(summary, "Soft Reset & Run")
          .then(async (choice) => {
            if (choice === "Soft Reset & Run") {
              await onSoftResetRetry();
            }
          });
      } else {
        vscode.window.showErrorMessage(`${summary} Try Soft Reset (Ctrl+D) first.`);
      }
      return;
    }
    term?.writeError(`\nRun failed: ${msg}\n`);
    vscode.window.showErrorMessage(`Run failed: ${msg}`);
  }

  private async enableAlwaysAutoMount(): Promise<void> {
    const cfg = vscode.workspace.getConfiguration("espMpremote");
    const inspectedConnect =
      typeof cfg.inspect === "function" ? cfg.inspect<boolean>("autoMountOnConnect") : undefined;
    const inspectedRun =
      typeof cfg.inspect === "function" ? cfg.inspect<boolean>("autoMountOnRun") : undefined;
    const hasWorkspace =
      (inspectedConnect?.workspaceValue !== undefined ||
        inspectedRun?.workspaceValue !== undefined) &&
      vscode.ConfigurationTarget?.Workspace !== undefined;
    const target = hasWorkspace
      ? vscode.ConfigurationTarget.Workspace
      : vscode.ConfigurationTarget.Global;
    await cfg.update("autoMountOnConnect", true, target);
    await cfg.update("autoMountOnRun", true, target);
    this.logger.log("[mount] Enabled Always Auto-Mount (autoMountOnConnect + autoMountOnRun)");
  }

  public async runCodeOnDevice(
    label: string,
    code: string,
    fileKey: string | null = null,
    skipPreStop = false,
    softResetOverride?: boolean,
    sysPathPrepend?: string
  ): Promise<void> {
    if (!this.bridge.currentPort || this.startingRun) {
      return;
    }

    let runPromise: Promise<void> | undefined;
    this.startingRun = true;
    try {
      // Always cancel any currently running task before starting a new script
      if (!skipPreStop) {
        await this.stopRunningTaskIfAny();
      }
      if (!this.bridge.currentPort) {
        return;
      }

      const cfg = vscode.workspace.getConfiguration("espMpremote");
      let effectiveSysPathPrepend = sysPathPrepend;
      if (
        !this.bridge.mountState?.mounted &&
        fileKey?.startsWith("local:") &&
        cfg.get<boolean>("autoMountOnRun", false)
      ) {
        const localFile = fileKey.slice("local:".length);
        const wsRoots = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
        const mountDir = findContainingWorkspaceRoot(localFile, wsRoots) ?? path.dirname(localFile);
        try {
          await this.bridge.mountWorkspace(mountDir);
          effectiveSysPathPrepend =
            effectiveSysPathPrepend ??
            resolveMountedSubdirPath(localFile, mountDir, this.bridge.mountState.mountPoint);
          this.logger.log(`[mount] Auto-mounted '${mountDir}' before running ${label}`);
        } catch (mountErr) {
          const mountMsg = mountErr instanceof Error ? mountErr.message : String(mountErr);
          this.logger.log(`[mount] Auto-mount on run skipped: ${mountMsg}`);
        }
      }

      const softReset = softResetOverride ?? cfg.get<boolean>("softResetBeforeRun", true);

      const runPort = this.bridge.currentPort;
      const term = this.ensureReplTerminal(true);
      term.writeBanner(`--- Running ${label} on ${runPort} ---`);
      this.logger.log(`--- Running ${label} on ${runPort} ---`);
      this.setScriptRunning(true, fileKey);
      let streamedAny = false;
      const onExecOutput = (chunk: string) => {
        streamedAny = true;
        term.writeOutput(chunk);
        this.logger.append(chunk);
      };
      this.bridge.on("execOutput", onExecOutput);
      const start = Date.now();

      runPromise = (async () => {
        term.setExecRunning(true);
        this.deps.onRunStarted?.();
        try {
          const { stdout, stderr } = await this.bridge.execCode(
            code,
            0,
            softReset,
            effectiveSysPathPrepend
          );
          const elapsed = Date.now() - start;
          if (stdout && !streamedAny) {
            term.writeOutput(stdout);
            this.logger.append(stdout);
          }
          const isUserInterrupt = Boolean(
            stderr && /KeyboardInterrupt:?\s*$/.test(stderr.trim())
          );
          if (isUserInterrupt) {
            term.writeOutput(`\n\x1b[33m--- Stopped (${elapsed} ms) ---\x1b[0m\n`);
            this.logger.log(`--- Stopped (${elapsed} ms) ---`);
            if (this.bridge.currentPort) {
              term.writeOutput(">>> ");
            }
          } else {
            if (stderr) {
              term.writeError(stderr);
              this.logger.log(`[stderr]\n${stderr}`);
              const localFile = fileKey?.startsWith("local:")
                ? fileKey.slice("local:".length)
                : undefined;
              const wsRoots = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
              const mountHint = detectLocalMountHint({
                stderr,
                code,
                localFilePath: localFile,
                workspaceRoots: wsRoots,
                isMounted: Boolean(this.bridge.mountState?.mounted),
              });
              if (mountHint) {
                term.writeDim(mountHint.terminalTip);
                void vscode.window
                  .showInformationMessage(
                    mountHint.message,
                    "Mount Workspace & Re-run",
                    "Always Auto-Mount"
                  )
                  .then(async (choice) => {
                    if (
                      (choice !== "Mount Workspace & Re-run" && choice !== "Always Auto-Mount") ||
                      !this.bridge.currentPort
                    ) {
                      return;
                    }
                    try {
                      if (choice === "Always Auto-Mount") {
                        await this.enableAlwaysAutoMount();
                      }
                      await this.bridge.mountWorkspace(mountHint.targetDir);
                      const nextPrepend = localFile
                        ? resolveMountedSubdirPath(
                            localFile,
                            mountHint.targetDir,
                            this.bridge.mountState.mountPoint
                          )
                        : undefined;
                      await this.runCodeOnDevice(
                        label,
                        code,
                        fileKey,
                        false,
                        undefined,
                        nextPrepend
                      );
                    } catch (mountErr) {
                      const mountMsg =
                        mountErr instanceof Error ? mountErr.message : String(mountErr);
                      vscode.window.showErrorMessage(`Failed to mount workspace: ${mountMsg}`);
                    }
                  });
              } else {
                const missingMod = stderr.match(
                  /(?:ImportError|ModuleNotFoundError):\s+no module named ['"]([^'"]+)['"]/i
                );
                if (missingMod) {
                  const modName = missingMod[1];
                  if (this.bridge.mountState?.mounted) {
                    term.writeDim(
                      `Tip: Module '${modName}' was not found in /remote (${this.bridge.mountState.localPath}) or on the board. ` +
                        `Check the module filename/path or install it with 'MPyFlow: Install Package (mip)'.`
                    );
                  } else {
                    term.writeDim(
                      `Tip: Module '${modName}' was not found on the board. ` +
                        `Drag '${modName}.py' into On Board or install it with 'MPyFlow: Install Package (mip)'.`
                    );
                  }
                }
              }
            }
            term.writeDim(
              `--- Done in ${elapsed} ms (REPL ready • Soft Reset / Ctrl+D stops background jobs) ---`
            );
            this.logger.log(`--- Done in ${elapsed} ms ---`);
            if (this.bridge.currentPort) {
              term.writeOutput(">>> ");
            }
          }
        } catch (err) {
          this.reportRunFailure(
            err,
            runPort,
            term,
            isUartInterferenceError(err)
              ? () =>
                  this.runCodeOnDevice(
                    label,
                    code,
                    fileKey,
                    true,
                    true,
                    effectiveSysPathPrepend
                  )
              : undefined
          );
        } finally {
          this.bridge.off("execOutput", onExecOutput);
          if (this.activeExecPromise === runPromise) {
            this.activeExecPromise = null;
            this.setScriptRunning(false);
          }
          term.setExecRunning(false);
        }
      })();

      this.activeExecPromise = runPromise;
    } finally {
      this.startingRun = false;
    }

    if (runPromise) {
      await runPromise;
    }
  }
}
