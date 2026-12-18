import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Module, { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const { getVenvPythonPath } = require(path.join(rootDir, "dist", "env", "EnvironmentManager.js"));
const venvPython = getVenvPythonPath(path.join(rootDir, ".venv"));

process.on("uncaughtException", (e) => {
  console.error("UNCAUGHT EXCEPTION:", e);
  process.exit(1);
});
process.on("unhandledRejection", (e) => {
  console.error("UNHANDLED REJECTION:", e);
  process.exit(1);
});

async function waitFor(predicate, timeoutMs = 2000, intervalMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), "esp-user-flows-"));
fs.writeFileSync(path.join(tmpWs, "local_hello.py"), "print('LOCAL_OK')\n", "utf-8");

let treeViewOpts;
const commands = {};
const fsProviders = {};
const contexts = {};
let activeEditor = null;
let visibleEditors = [];
let nextInputBoxValue = null;
let nextWarningAnswer = "Delete";
let activeTerminalListeners = [];
let saveListeners = [];
let createdTerminals = [];
let outputLog = "";
let infoMessages = [];
const infoAnswerQueue = [];
let errorMessages = [];
let warningMessages = [];
let statusBarMessages = [];
let statusBarItem = { text: "", tooltip: "", command: "", show: () => {}, dispose: () => {} };
const configOverrides = { "mcp.port": 0 };
const quickPickQueue = [];
let mockWorkspaceFolders = [{ name: "TestRepo", uri: { fsPath: tmpWs } }];
let createdWebviews = [];
let nextSaveDialogUri = null;
let nextOpenDialogUris = undefined;
let clipboardText = "";
let registeredMcpProviders = {};
let mockExtensionInstalled = true;
let treeViewVisibilityListeners = [];

const mockVscode = {
  EventEmitter: class {
        constructor() {
          this._listeners = [];
          this.event = (fn) => {
            this._listeners.push(fn);
            return { dispose: () => {} };
          };
        }
        fire(v) {
          for (const fn of this._listeners) fn(v);
        }
        dispose() {
          this._listeners = [];
        }
      },
      TreeItem: class {
        constructor(label, collapsibleState) {
          this.label = label;
          this.collapsibleState = collapsibleState;
        }
      },
      TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
      FileType: { Unknown: 0, File: 1, Directory: 2 },
      FileChangeType: { Changed: 1, Created: 2, Deleted: 3 },
      FileSystemError: {
        FileNotFound: (u) => new Error("FileNotFound: " + u),
        Unavailable: (m) => new Error("Unavailable: " + m),
        NoPermissions: (m) => new Error("NoPermissions: " + m),
      },
      ThemeIcon: class {
        constructor(id, color) {
          this.id = id;
          this.color = color;
        }
      },
      ThemeColor: class {
        constructor(id) {
          this.id = id;
        }
      },
      DataTransferItem: class {
        constructor(v) {
          this.value = v;
        }
        async asString() {
          return String(this.value);
        }
      },
      StatusBarAlignment: { Left: 1 },
      ProgressLocation: { Notification: 15 },
      ConfigurationTarget: { Global: 1 },
      ViewColumn: { Beside: 2 },
      Disposable: class {
        constructor(fn) {
          this.dispose = fn;
        }
      },
      Uri: {
        from: (o) => o,
        file: (p) => ({ fsPath: p, path: p, scheme: "file" }),
        parse: (s) => ({ toString: () => s, scheme: "https", fsPath: "" }),
      },
      env: {
        openExternal: async () => true,
        clipboard: {
          writeText: async (text) => {
            clipboardText = String(text);
          },
        },
      },
      extensions: {
        getExtension: () => (mockExtensionInstalled ? { id: "ms-python.python" } : undefined),
      },
      workspace: {
        getConfiguration: () => ({
          get: (k, d) =>
            k in configOverrides
              ? configOverrides[k]
              : k === "autoSetupEnv"
                ? false
                : k === "enableMockDevice"
                  ? true
                  : k === "pythonPath"
                    ? venvPython
                    : d,
          update: async (k, v) => {
            configOverrides[k] = v;
          },
          inspect: () => undefined,
        }),
        registerFileSystemProvider: (scheme, provider) => {
          fsProviders[scheme] = provider;
          return { dispose: () => {} };
        },
        onDidSaveTextDocument: (fn) => {
          saveListeners.push(fn);
          return { dispose: () => {} };
        },
        onDidChangeConfiguration: () => ({ dispose: () => {} }),
        fs: {
          delete: async (uri) => {
            fs.rmSync(uri.fsPath, { recursive: true, force: true });
          },
          rename: async (oldUri, newUri) => {
            fs.renameSync(oldUri.fsPath, newUri.fsPath);
          },
        },
        get workspaceFolders() {
          return mockWorkspaceFolders;
        },
      },
      window: {
        get activeTextEditor() {
          return activeEditor;
        },
        get visibleTextEditors() {
          return visibleEditors;
        },
        createOutputChannel: () => ({
          appendLine: (s) => {
            outputLog += s + "\n";
          },
          append: (s) => {
            outputLog += s;
          },
          show: () => {},
          dispose: () => {},
        }),
        createTreeView: (_id, opts) => {
          treeViewOpts = opts;
          return {
            onDidChangeVisibility: (fn) => {
              treeViewVisibilityListeners.push(fn);
              return { dispose: () => {} };
            },
            dispose: () => {},
          };
        },
        createStatusBarItem: () => statusBarItem,
        setStatusBarMessage: (msg) => {
          statusBarMessages.push(msg);
          return { dispose: () => {} };
        },
        createWebviewPanel: (viewType, title) => {
          const postedMessages = [];
          const receiveListeners = [];
          const disposeListeners = [];
          let disposed = false;
          const panel = {
            viewType,
            title,
            postedMessages,
            webview: {
              html: "",
              postMessage: async (msg) => {
                postedMessages.push(msg);
                return true;
              },
              onDidReceiveMessage: (fn) => {
                receiveListeners.push(fn);
                return { dispose: () => {} };
              },
            },
            onDidDispose: (fn) => {
              disposeListeners.push(fn);
              return { dispose: () => {} };
            },
            reveal: () => {},
            dispose: () => {
              if (!disposed) {
                disposed = true;
                for (const fn of disposeListeners) fn();
              }
            },
            _receive: (msg) => {
              for (const fn of receiveListeners) fn(msg);
            },
          };
          createdWebviews.push(panel);
          return panel;
        },
        showSaveDialog: async () => nextSaveDialogUri,
        showOpenDialog: async () => nextOpenDialogUris,
        createTerminal: (opts) => {
          const writes = [];
          opts.pty.onDidWrite((chunk) => writes.push(chunk));
          const term = { name: opts.name, pty: opts.pty, writes, shown: 0, show() { this.shown++; } };
          opts.pty.open();
          createdTerminals.push(term);
          return term;
        },
        onDidCloseTerminal: () => ({ dispose: () => {} }),
        onDidChangeActiveTerminal: (fn) => {
          activeTerminalListeners.push(fn);
          return { dispose: () => {} };
        },
        showTextDocument: async (uri) => ({ uri }),
        showInputBox: async () => nextInputBoxValue,
        showQuickPick: async (items) => {
          const next = quickPickQueue.shift();
          if (typeof next === "function") {
            return next(items);
          }
          if (typeof next === "number") {
            return items[next];
          }
          return items[0];
        },
        withProgress: async (_opts, fn) => fn({ report: () => {} }),
        showInformationMessage: async (m, ...actions) => {
          infoMessages.push({ message: m, actions });
          if (infoAnswerQueue.length > 0) {
            return infoAnswerQueue.shift();
          }
          return undefined;
        },
        showWarningMessage: async (m) => {
          warningMessages.push(m);
          return nextWarningAnswer;
        },
        showErrorMessage: async (m) => {
          errorMessages.push(m);
          return undefined;
        },
      },
      commands: {
        executeCommand: async (id, ...args) => {
          if (id === "setContext") {
            contexts[args[0]] = args[1];
            return;
          }
          if (commands[id]) {
            return commands[id](...args);
          }
        },
        registerCommand: (id, fn) => {
          commands[id] = fn;
          return { dispose: () => {} };
        },
      },
      McpHttpServerDefinition: class {
        constructor(label, uri) {
          this.label = label;
          this.uri = uri;
        }
      },
      lm: {
        registerMcpServerDefinitionProvider: (id, provider) => {
          registeredMcpProviders[id] = provider;
          return { dispose: () => {} };
        },
      },
    };

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "vscode") {
    return mockVscode;
  }
  return origLoad.apply(this, arguments);
};

async function run() {
  const ext = require(path.join(rootDir, "dist", "extension.js"));
  const ctx = {
    extensionPath: rootDir,
    globalStorageUri: { fsPath: path.join(tmpWs, ".storage") },
    globalState: { get: () => false, update: async () => {} },
    subscriptions: [],
  };

  try {
    ext.activate(ctx);
    await new Promise((r) => setTimeout(r, 700));

    const tree = treeViewOpts.treeDataProvider;
    const dnd = treeViewOpts.dragAndDropController;

    // Flow 1: Disconnected state & section order (Project first, Devices last)
    const root = await tree.getChildren();
    assert.deepEqual(root.map((x) => x.label), ["Project", "Devices"]);
    assert.equal(contexts["espMpremote.hasConnectedDevice"], false);
    assert.equal(contexts["espMpremote.isScriptRunning"], false);
    console.log("[Flow 1] Disconnected state & Project/Devices layout OK");

    // Flow 2: Connect to mock://esp32-mvp
    const devices = await tree.getChildren(root[1]);
    const mockDevice = devices.find((d) => d.label === "mock://esp32-mvp");
    assert.ok(mockDevice, "mock://esp32-mvp must be listed");
    await commands["espMpremote.connectDevice"](mockDevice);
    assert.equal(contexts["espMpremote.hasConnectedDevice"], true);
    console.log("[Flow 2] Connect to mock://esp32-mvp OK");

    // Flow 3: New file/folder, mpremote:/// write, rename, recursive folder delete, mip install
    const [boardSection, repoSection] = await tree.getChildren(root[0]);
    nextInputBoxValue = "created_on_board.py";
    await commands["espMpremote.newFile"](boardSection);
    await fsProviders["mpremote"].writeFile(
      { scheme: "mpremote", path: "/created_on_board.py" },
      new TextEncoder().encode("print('BOARD_FILE_OK')\n")
    );
    const boardFiles1 = await tree.getChildren(boardSection);
    const createdBoardItem = boardFiles1.find((f) => f.label === "created_on_board.py");
    assert.ok(createdBoardItem, "created_on_board.py should exist on board");

    // Rename on board
    nextInputBoxValue = "renamed_on_board.py";
    await commands["espMpremote.renameItem"](createdBoardItem);
    const boardFilesRenamed = await tree.getChildren(boardSection);
    const renamedBoardItem = boardFilesRenamed.find((f) => f.label === "renamed_on_board.py");
    assert.ok(renamedBoardItem, "renamed_on_board.py should exist after rename");

    // Recursive non-empty folder delete on board
    nextInputBoxValue = "nested_dir";
    await commands["espMpremote.newFolder"](boardSection);
    await fsProviders["mpremote"].writeFile(
      { scheme: "mpremote", path: "/nested_dir/inner.py" },
      new TextEncoder().encode("x = 1\n")
    );
    commands["espMpremote.refreshFiles"]();
    const boardWithDir = await tree.getChildren(boardSection);
    const nestedDirItem = boardWithDir.find((f) => f.label === "nested_dir");
    assert.ok(nestedDirItem, "nested_dir should exist on board");
    nextWarningAnswer = "Delete";
    await commands["espMpremote.deleteDeviceFile"](nestedDirItem);
    await commands["espMpremote.deleteDeviceFile"](renamedBoardItem);
    const boardFiles2 = await tree.getChildren(boardSection);
    assert.ok(!boardFiles2.some((f) => f.label === "nested_dir"), "Non-empty dir should be deleted recursively");
    assert.ok(!boardFiles2.some((f) => f.label === "renamed_on_board.py"), "Deleted file should be removed");

    // mip install into /lib
    nextInputBoxValue = "umqtt.simple";
    await commands["espMpremote.mipInstall"]();
    const libDirItem = (await tree.getChildren(boardSection)).find((f) => f.label === "lib");
    const libChildren = await tree.getChildren(libDirItem);
    assert.ok(
      libChildren.some((f) => f.label.includes("umqtt")),
      `Expected mip package in /lib, got: ${libChildren.map((f) => f.label)}`
    );

    nextInputBoxValue = "sub_local";
    await commands["espMpremote.newFolder"](repoSection);
    assert.ok(fs.existsSync(path.join(tmpWs, "sub_local")), "Local folder should be created");
    console.log("[Flow 3] New file/folder, rename, recursive board rm, mip install OK");

    // Flow 4: Bidirectional Drag & Drop (Repo -> Board, Board -> Repo)
    const repoItems = await tree.getChildren(repoSection);
    const localHello = repoItems.find((i) => i.label === "local_hello.py");
    const store1 = new Map();
    const dt1 = { set: (k, v) => store1.set(k, v), get: (k) => store1.get(k) };
    dnd.handleDrag([localHello], dt1);
    await dnd.handleDrop(boardSection, dt1);
    const boardFiles3 = await tree.getChildren(boardSection);
    assert.ok(boardFiles3.some((f) => f.label === "local_hello.py"), "Repo->Board DnD failed");

    const mainOnBoard = boardFiles3.find((f) => f.label === "main.py");
    const store2 = new Map();
    const dt2 = { set: (k, v) => store2.set(k, v), get: (k) => store2.get(k) };
    dnd.handleDrag([mainOnBoard], dt2);
    await dnd.handleDrop(repoSection, dt2);
    assert.ok(fs.existsSync(path.join(tmpWs, "main.py")), "Board->Repo DnD failed");
    console.log("[Flow 4] Bidirectional Drag & Drop OK");

    // Flow 5: Run infinite-loop script, verify highlight & isScriptRunning, then SWITCH to another script
    await fsProviders["mpremote"].writeFile(
      { scheme: "mpremote", path: "/loop_a.py" },
      new TextEncoder().encode("import time\nwhile True:\n    time.sleep(0.05)\n")
    );
    await fsProviders["mpremote"].writeFile(
      { scheme: "mpremote", path: "/quick_b.py" },
      new TextEncoder().encode("print('SWITCHED_TO_B')\n")
    );
    commands["espMpremote.refreshFiles"]();
    const boardFiles4 = await tree.getChildren(boardSection);
    const loopA = boardFiles4.find((f) => f.label === "loop_a.py");
    const quickB = boardFiles4.find((f) => f.label === "quick_b.py");

    const runLoopPromise = commands["espMpremote.runTreeFile"](loopA);
    await waitFor(() => contexts["espMpremote.isScriptRunning"] === true);
    assert.equal(contexts["espMpremote.isScriptRunning"], true, "Loop A should be running");
    const duringRun = await tree.getChildren(boardSection);
    const runningItem = duringRun.find((f) => f.label === "loop_a.py");
    assert.equal(runningItem.contextValue, "device-file-running-py", "Loop A should be highlighted as running");

    // Click amber skip-forward on quick_b.py while loop_a.py is still running!
    outputLog = "";
    await commands["espMpremote.switchTreeFile"](quickB);
    await runLoopPromise;
    assert.ok(
      outputLog.includes("SWITCHED_TO_B"),
      `Expected quick_b.py output after switching. Got outputLog=${JSON.stringify(outputLog)} errors=${JSON.stringify(errorMessages)}`
    );
    assert.equal(contexts["espMpremote.isScriptRunning"], false, "Running flag should clear after quick_b finishes");
    console.log("[Flow 5] Run infinite loop -> amber skip-forward switch to another file OK");

    // Flow 6: Interactive input() + output in terminal, Ctrl+C in terminal, and Open REPL stops loop
    await fsProviders["mpremote"].writeFile(
      { scheme: "mpremote", path: "/ask_name.py" },
      new TextEncoder().encode("name = input('Name: ')\nprint('GREETING:', name)\n")
    );
    commands["espMpremote.refreshFiles"]();
    const boardFiles5 = await tree.getChildren(boardSection);
    const askName = boardFiles5.find((f) => f.label === "ask_name.py");

    const runInputPromise = commands["espMpremote.runTreeFile"](askName);
    await waitFor(() => contexts["espMpremote.isScriptRunning"] === true && createdTerminals.length >= 1);
    assert.equal(contexts["espMpremote.isScriptRunning"], true);
    assert.ok(createdTerminals.length >= 1, "Terminal should open on script run");
    createdTerminals[0].pty.handleInput("ESP32S3\r");
    await runInputPromise;
    const termText = createdTerminals[0].writes.join("");
    assert.ok(
      termText.includes("GREETING: ESP32S3"),
      `Expected interactive input() greeting in terminal, got: ${JSON.stringify(termText)}`
    );

    // Open REPL button stops a running infinite loop
    const runLoop2 = commands["espMpremote.runTreeFile"](loopA);
    await waitFor(() => contexts["espMpremote.isScriptRunning"] === true);
    assert.equal(contexts["espMpremote.isScriptRunning"], true);
    await commands["espMpremote.openRepl"]();
    await runLoop2;
    assert.equal(contexts["espMpremote.isScriptRunning"], false, "openRepl should stop running script");

    // Ctrl+C typed directly into terminal stops a running infinite loop
    const runLoop3 = commands["espMpremote.runTreeFile"](loopA);
    await waitFor(() => contexts["espMpremote.isScriptRunning"] === true);
    assert.equal(contexts["espMpremote.isScriptRunning"], true);
    createdTerminals[0].pty.handleInput("\x03");
    await runLoop3;
    assert.equal(contexts["espMpremote.isScriptRunning"], false, "Ctrl+C in terminal should stop running script");
    console.log("[Flow 6] Terminal interactive input()/output, Open REPL & Ctrl+C stop OK");

    // Flow 7: Running-script dimming & confirmations (open, expand folder, newFolder, DnD, delete, softReset)
    await commands["espMpremote.refreshFiles"](); // clear boardDirCache so /lib is uncached
    await tree.getChildren(boardSection); // populate root listing only

    const runLoopOpen = commands["espMpremote.runTreeFile"](loopA);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(contexts["espMpremote.isScriptRunning"], true);

    // 7a. Uncached file & uncached folder are visually dimmed with "stops script" hint
    const duringLoopItems = await tree.getChildren(boardSection);
    const dimmedQuickB = duringLoopItems.find((f) => f.label === "quick_b.py");
    assert.equal(dimmedQuickB.iconPath?.color?.id, "disabledForeground", "Uncached file should be dimmed while script runs");
    assert.ok(String(dimmedQuickB.description).includes("stops script"), "Uncached file should hint it stops script");

    const dimmedLib = duringLoopItems.find((f) => f.label === "lib");
    assert.equal(dimmedLib.iconPath?.color?.id, "disabledForeground", "Uncached folder should be dimmed while script runs");
    assert.ok(String(dimmedLib.description).includes("stops script"), "Uncached folder should hint it stops script");

    // 7b. Expanding uncached folder -> Cancel keeps script running & returns hint
    nextWarningAnswer = undefined;
    const cancelledLibChildren = await tree.getChildren(dimmedLib);
    assert.equal(contexts["espMpremote.isScriptRunning"], true, "Cancelling folder expand must keep script running");
    assert.ok(
      String(cancelledLibChildren[0]?.label).includes("Script running"),
      "Cancelled folder expand should return script-running placeholder"
    );

    // 7c. Opening uncached file -> Cancel keeps script running, Confirm stops & opens
    nextWarningAnswer = undefined;
    await commands["espMpremote.openDeviceFile"](quickB);
    assert.equal(contexts["espMpremote.isScriptRunning"], true, "Cancelling Stop & Open must keep script running");

    nextWarningAnswer = "Stop & Open";
    const tOpen = performance.now();
    await commands["espMpremote.openDeviceFile"](quickB);
    await runLoopOpen;
    const openMs = performance.now() - tOpen;
    assert.ok(openMs < 3000, `openDeviceFile (cache miss) while running took too long: ${openMs}ms`);
    assert.equal(contexts["espMpremote.isScriptRunning"], false, "Confirming Stop & Open should stop running script");

    // 7d. Opening ALREADY-cached file -> NOT dimmed, opens without prompt & without stopping script
    const runLoopCached = commands["espMpremote.runTreeFile"](loopA);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(contexts["espMpremote.isScriptRunning"], true);
    const duringLoopItems2 = await tree.getChildren(boardSection);
    const cachedQuickB = duringLoopItems2.find((f) => f.label === "quick_b.py");
    assert.equal(cachedQuickB.iconPath?.color, undefined, "Cached file should NOT be dimmed while script runs");
    warningMessages.length = 0;
    await commands["espMpremote.openDeviceFile"](quickB);
    assert.equal(warningMessages.length, 0, "Cached open should not prompt a warning");
    assert.equal(contexts["espMpremote.isScriptRunning"], true, "Cached open must NOT stop running script");

    // 7e. Expanding uncached folder -> Confirm stops script & lists folder
    nextWarningAnswer = "Stop & Continue";
    const expandedLib = await tree.getChildren(dimmedLib);
    await runLoopCached;
    assert.equal(contexts["espMpremote.isScriptRunning"], false, "Confirming folder expand should stop running script");
    assert.ok(expandedLib.some((f) => f.label.includes("umqtt")), "Expanded /lib should list its files");

    // 7f. New folder on board while script runs -> Cancel keeps running, Confirm stops & creates
    const runLoopMkdir = commands["espMpremote.runTreeFile"](loopA);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(contexts["espMpremote.isScriptRunning"], true);
    nextInputBoxValue = "run_test_dir";
    nextWarningAnswer = undefined; // Cancel
    await commands["espMpremote.newFolder"](boardSection);
    assert.equal(contexts["espMpremote.isScriptRunning"], true, "Cancelling newFolder must keep script running");

    nextInputBoxValue = "run_test_dir";
    nextWarningAnswer = "Stop & Continue";
    await commands["espMpremote.newFolder"](boardSection);
    await runLoopMkdir;
    assert.equal(contexts["espMpremote.isScriptRunning"], false, "Confirming newFolder should stop script");
    const boardAfterMkdir = await tree.getChildren(boardSection);
    const runTestDirItem = boardAfterMkdir.find((f) => f.label === "run_test_dir");
    assert.ok(runTestDirItem, "run_test_dir should be created after confirming");

    // 7g. Drag & Drop (Repo -> Board) while script runs -> Cancel keeps running, Confirm stops & copies
    const runLoopDnd = commands["espMpremote.runTreeFile"](loopA);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(contexts["espMpremote.isScriptRunning"], true);
    const storeDnd = new Map();
    const dtDnd = { set: (k, v) => storeDnd.set(k, v), get: (k) => storeDnd.get(k) };
    dnd.handleDrag([localHello], dtDnd);
    nextWarningAnswer = undefined; // Cancel
    await dnd.handleDrop(runTestDirItem, dtDnd);
    assert.equal(contexts["espMpremote.isScriptRunning"], true, "Cancelling DnD must keep script running");

    nextWarningAnswer = "Stop & Continue";
    await dnd.handleDrop(runTestDirItem, dtDnd);
    await runLoopDnd;
    assert.equal(contexts["espMpremote.isScriptRunning"], false, "Confirming DnD should stop script");
    const copiedChildren = await tree.getChildren(runTestDirItem);
    assert.ok(copiedChildren.some((f) => f.label === "local_hello.py"), "DnD should have copied local_hello.py");

    // 7h. Delete on board while script runs -> single modal includes stop-script note, Confirm stops & deletes
    const runLoopDel = commands["espMpremote.runTreeFile"](loopA);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(contexts["espMpremote.isScriptRunning"], true);
    warningMessages.length = 0;
    nextWarningAnswer = "Delete";
    await commands["espMpremote.deleteDeviceFile"](runTestDirItem);
    await runLoopDel;
    assert.equal(warningMessages.length, 1, "Delete while running should show a single confirmation dialog");
    assert.ok(
      warningMessages[0].includes("stop the currently running script"),
      `Delete dialog should mention stopping script, got: ${warningMessages[0]}`
    );
    assert.equal(contexts["espMpremote.isScriptRunning"], false, "Confirming delete should stop script");
    const boardAfterDel = await tree.getChildren(boardSection);
    assert.ok(!boardAfterDel.some((f) => f.label === "run_test_dir"), "run_test_dir should be deleted");

    // 7i. Soft reset while script runs -> Cancel keeps running, Confirm stops & resets
    const runLoopReset = commands["espMpremote.runTreeFile"](loopA);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(contexts["espMpremote.isScriptRunning"], true);
    nextWarningAnswer = undefined; // Cancel
    await commands["espMpremote.softReset"]();
    assert.equal(contexts["espMpremote.isScriptRunning"], true, "Cancelling softReset must keep script running");

    nextWarningAnswer = "Stop & Reset";
    await commands["espMpremote.softReset"]();
    await runLoopReset;
    assert.equal(contexts["espMpremote.isScriptRunning"], false, "Confirming softReset should stop script");
    assert.equal(errorMessages.length, 0, `Unexpected errors in Flow 7: ${errorMessages.join("; ")}`);
    console.log("[Flow 7] Running-script dimming & confirmations (open, expand, mkdir, DnD, delete, reset) OK");

    // Flow 8: Disconnect WITHOUT stopping a running script first!
    const runLoop4 = commands["espMpremote.runTreeFile"](loopA);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(contexts["espMpremote.isScriptRunning"], true);
    const tDisc = performance.now();
    await commands["espMpremote.disconnectDevice"]();
    await runLoop4;
    const discMs = performance.now() - tDisc;
    assert.ok(discMs < 3000, `Disconnect while running took too long: ${discMs}ms`);
    assert.equal(contexts["espMpremote.hasConnectedDevice"], false);
    assert.equal(contexts["espMpremote.isScriptRunning"], false);
    console.log(`[Flow 8] Disconnect without stopping script first OK (${discMs.toFixed(0)} ms)`);

    // Flow 10: Variant 1 Background Jobs (BLE/Timer/IRQ live REPL output, Ctrl+C vs Soft Reset)
    await commands["espMpremote.connectDevice"](mockDevice);
    assert.equal(contexts["espMpremote.hasConnectedDevice"], true);

    await fsProviders["mpremote"].writeFile(
      { scheme: "mpremote", path: "/bg_job.py" },
      new TextEncoder().encode(
        "bg_val = 777\n" +
          "print('BG_STARTED')\n" +
          "_mock_bg_print(0.15, '[BG] tick 1\\r\\n')\n" +
          "_mock_bg_print(0.35, '[BG] tick 2\\r\\n')\n"
      )
    );
    commands["espMpremote.refreshFiles"]();
    const boardForBg = await tree.getChildren(boardSection);
    const bgJobItem = boardForBg.find((f) => f.label === "bg_job.py");
    assert.ok(bgJobItem, "bg_job.py should exist on board");

    const term = createdTerminals[0];
    term.writes.length = 0;
    await commands["espMpremote.runTreeFile"](bgJobItem);
    assert.equal(
      contexts["espMpremote.isScriptRunning"],
      false,
      "isScriptRunning must clear immediately after setup script finishes"
    );
    const postRunText = term.writes.join("");
    assert.ok(postRunText.includes("BG_STARTED"), `Missing BG_STARTED in terminal: ${postRunText}`);
    assert.ok(
      postRunText.includes("--- Done in") && postRunText.includes("REPL ready"),
      `Missing Done/REPL-ready footer: ${postRunText}`
    );
    assert.ok(postRunText.includes(">>> "), `Missing >>> prompt after Done: ${postRunText}`);

    // Wait while Idle for first async background print
    await waitFor(() => term.writes.join("").includes("[BG] tick 1"));
    assert.ok(
      term.writes.join("").includes("[BG] tick 1"),
      `Expected [BG] tick 1 while Idle in terminal, got: ${JSON.stringify(term.writes.join(""))}`
    );

    // Interactive REPL eval against live script globals while Idle
    const replStartIdx = term.writes.length;
    term.pty.handleInput("bg_val + 1\r");
    await waitFor(() => term.writes.slice(replStartIdx).join("").includes("778"));
    const replEvalText = term.writes.slice(replStartIdx).join("");
    assert.ok(
      replEvalText.includes("778"),
      `Expected live REPL eval 778 from bg_val, got: ${JSON.stringify(replEvalText)}`
    );

    // Ctrl+C interrupt does NOT kill background job
    await commands["espMpremote.interrupt"]();
    await waitFor(() => term.writes.join("").includes("[BG] tick 2"));
    assert.ok(
      term.writes.join("").includes("[BG] tick 2"),
      `Expected [BG] tick 2 to survive interrupt(), got: ${JSON.stringify(term.writes.join(""))}`
    );

    // Next Run (default softResetBeforeRun=true) clears globals and stops leftover background timers
    await fsProviders["mpremote"].writeFile(
      { scheme: "mpremote", path: "/bg_cancel.py" },
      new TextEncoder().encode(
        "print('BG_CANCEL_ARMED')\n_mock_bg_print(0.30, '[BG] should_be_cancelled\\r\\n')\n"
      )
    );
    commands["espMpremote.refreshFiles"]();
    const boardForCancel = await tree.getChildren(boardSection);
    const bgCancelItem = boardForCancel.find((f) => f.label === "bg_cancel.py");
    await commands["espMpremote.runTreeFile"](bgCancelItem);

    // Trigger next run via activeTextEditor (tests softResetBeforeRun in runCodeOnDevice)
    const checkLocalPath = path.join(tmpWs, "check_clean.py");
    fs.writeFileSync(checkLocalPath, "print('HAS_BG_VAL:', 'bg_val' in globals())\n", "utf-8");
    activeEditor = {
      document: {
        getText: () => fs.readFileSync(checkLocalPath, "utf-8"),
        uri: { scheme: "file", fsPath: checkLocalPath },
        fileName: checkLocalPath,
      },
    };
    term.writes.length = 0;
    await commands["espMpremote.runActiveFile"]();
    activeEditor = null;
    assert.ok(
      term.writes.join("").includes("HAS_BG_VAL: False"),
      `Expected softResetBeforeRun to clear bg_val, got: ${JSON.stringify(term.writes.join(""))}`
    );
    await new Promise((r) => setTimeout(r, 350));
    assert.ok(
      !term.writes.join("").includes("[BG] should_be_cancelled"),
      `Expected softResetBeforeRun to cancel leftover timer, got: ${JSON.stringify(term.writes.join(""))}`
    );

    // Explicit softReset stops scheduled background timer
    term.writes.length = 0;
    await commands["espMpremote.runTreeFile"](bgCancelItem);
    await commands["espMpremote.softReset"]();
    await new Promise((r) => setTimeout(r, 350));
    assert.ok(
      !term.writes.join("").includes("[BG] should_be_cancelled"),
      `Expected softReset() to stop background timer, got: ${JSON.stringify(term.writes.join(""))}`
    );
    await commands["espMpremote.disconnectDevice"]();
    console.log("[Flow 10] Background jobs, live REPL globals, interrupt vs softReset OK");

    // Flow 11: Keybindings manifest & Auto-upload on Ctrl+S
    const pkgJson = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf-8"));
    const keybindings = pkgJson.contributes?.keybindings ?? [];
    const kbRun = keybindings.find((k) => k.command === "espMpremote.runActiveFile");
    const kbStop = keybindings.find((k) => k.command === "espMpremote.interrupt");
    assert.equal(kbRun?.key, "f5");
    assert.ok(kbRun?.when?.includes("editorLangId == python"), "F5 keybinding must require Python editor");
    assert.ok(!kbRun?.when?.includes("editorTextFocus"), "F5 keybinding must work even when editor text is not focused");
    assert.ok(kbRun?.when?.includes("!inDebugMode"), "F5 keybinding must guard !inDebugMode");
    assert.equal(kbStop?.key, "shift+f5");
    assert.ok(kbStop?.when?.includes("!inDebugMode"), "Shift+F5 keybinding must guard !inDebugMode");

    await commands["espMpremote.connectDevice"](mockDevice);
    configOverrides.autoUploadOnSave = true;

    const autoDir = path.join(tmpWs, "lib_auto");
    fs.mkdirSync(autoDir, { recursive: true });
    const autoFilePath = path.join(autoDir, "sensor.py");
    fs.writeFileSync(autoFilePath, "VAL = 99\n", "utf-8");

    fs.mkdirSync(path.join(tmpWs, ".vscode"), { recursive: true });
    const vscodeCfgPath = path.join(tmpWs, ".vscode", "settings.json");
    fs.writeFileSync(vscodeCfgPath, "{}\n", "utf-8");

    for (const fn of saveListeners) {
      await fn({
        uri: { scheme: "file", fsPath: autoFilePath },
        getText: () => fs.readFileSync(autoFilePath, "utf-8"),
      });
      await fn({
        uri: { scheme: "file", fsPath: vscodeCfgPath },
        getText: () => fs.readFileSync(vscodeCfgPath, "utf-8"),
      });
    }

    fs.writeFileSync(path.join(tmpWs, ".mpyignore"), "*.ignored\n", "utf-8");
    const ignoredFilePath = path.join(tmpWs, "notes.ignored");
    fs.writeFileSync(ignoredFilePath, "skip me\n", "utf-8");
    for (const fn of saveListeners) {
      await fn({
        uri: { scheme: "file", fsPath: ignoredFilePath },
        getText: () => fs.readFileSync(ignoredFilePath, "utf-8"),
      });
    }
    fs.unlinkSync(path.join(tmpWs, ".mpyignore"));

    const uploadedBytes = await fsProviders["mpremote"].readFile({
      scheme: "mpremote",
      path: "/lib_auto/sensor.py",
    });
    assert.equal(Buffer.from(uploadedBytes).toString("utf-8"), "VAL = 99\n");

    let ignoredExists = true;
    try {
      await fsProviders["mpremote"].stat({ scheme: "mpremote", path: "/notes.ignored" });
    } catch {
      ignoredExists = false;
    }
    assert.equal(ignoredExists, false, ".mpyignore file must not be auto-uploaded");

    let vscodeCfgExists = true;
    try {
      await fsProviders["mpremote"].stat({ scheme: "mpremote", path: "/.vscode/settings.json" });
    } catch {
      vscodeCfgExists = false;
    }
    assert.equal(vscodeCfgExists, false, ".vscode/settings.json must not be auto-uploaded");

    // Board shadow-cache save must not double-upload via AutoUploadManager
    const mainBoardItem = (await tree.getChildren(boardSection)).find((f) => f.label === "main.py");
    assert.ok(mainBoardItem, "main.py must exist on mock board");
    await commands["espMpremote.openDeviceFile"](mainBoardItem);
    const cacheMainPath = path.join(tmpWs, ".storage", "board-cache", "mock___esp32-mvp", "main.py");
    assert.ok(fs.existsSync(cacheMainPath), "Board shadow cache file should exist");
    statusBarMessages.length = 0;
    for (const fn of saveListeners) {
      await fn({
        uri: { scheme: "file", fsPath: cacheMainPath },
        getText: () => "print('SHADOW_SAVE')\n",
      });
    }
    assert.equal(
      statusBarMessages.filter((m) => m.includes("Auto-uploaded")).length,
      0,
      "AutoUploadManager must ignore board shadow-cache files"
    );

    // Saving while script is running must NOT interrupt the script
    const slowAutoFile = path.join(tmpWs, "while_running.py");
    fs.writeFileSync(slowAutoFile, "print('SHOULD_NOT_STOP')\n", "utf-8");
    const runBusyPromise = commands["espMpremote.runTreeFile"](
      (await tree.getChildren(boardSection)).find((f) => f.label === "loop_test.py") ||
        (await (async () => {
          await fsProviders["mpremote"].writeFile(
            { scheme: "mpremote", path: "/loop_busy.py" },
            new TextEncoder().encode("import time\nwhile True:\n  time.sleep(0.1)\n")
          );
          commands["espMpremote.refreshFiles"]();
          return (await tree.getChildren(boardSection)).find((f) => f.label === "loop_busy.py");
        })())
    );
    await waitFor(() => contexts["espMpremote.isScriptRunning"] === true);
    assert.equal(contexts["espMpremote.isScriptRunning"], true);
    statusBarMessages.length = 0;
    for (const fn of saveListeners) {
      await fn({
        uri: { scheme: "file", fsPath: slowAutoFile },
        getText: () => fs.readFileSync(slowAutoFile, "utf-8"),
      });
    }
    assert.equal(contexts["espMpremote.isScriptRunning"], true, "Auto-upload must not stop running script");
    assert.ok(
      statusBarMessages.some((m) => m.includes("auto-upload skipped")),
      `Expected skip status bar message, got: ${JSON.stringify(statusBarMessages)}`
    );
    // Terminal Shift+F5 escape sequence must stop a running script cleanly
    const activeTerm = createdTerminals[0];
    activeTerm.pty.handleInput("\x1b[15;2~");
    await runBusyPromise;
    assert.equal(contexts["espMpremote.isScriptRunning"], false, "Terminal Shift+F5 must stop running script");

    // Terminal F5 escape sequence must run open visible Python editor even when activeEditor is null
    const f5File = path.join(tmpWs, "f5_visible.py");
    fs.writeFileSync(f5File, "print('TERMINAL_F5_RUN_OK')\n", "utf-8");
    activeEditor = null;
    visibleEditors = [
      {
        document: {
          languageId: "python",
          getText: () => fs.readFileSync(f5File, "utf-8"),
          uri: { scheme: "file", fsPath: f5File },
          fileName: f5File,
        },
      },
    ];
    activeTerm.writes.length = 0;
    activeTerm.pty.handleInput("\x1b[15~");
    await waitFor(() => activeTerm.writes.join("").includes("TERMINAL_F5_RUN_OK"));
    visibleEditors = [];
    assert.ok(
      activeTerm.writes.join("").includes("TERMINAL_F5_RUN_OK"),
      `Expected Terminal F5 to run visible Python editor, got: ${JSON.stringify(activeTerm.writes.join(""))}`
    );

    delete configOverrides.autoUploadOnSave;
    await commands["espMpremote.disconnectDevice"]();
    console.log("[Flow 11] Keybindings & auto-upload on Ctrl+S OK");

    // Flow 12: RAM / Flash telemetry in Status Bar & TreeView + manual refresh
    await commands["espMpremote.connectDevice"](mockDevice);
    assert.ok(
      statusBarItem.text.includes("RAM ") && statusBarItem.text.includes("Flash "),
      `Expected RAM & Flash in status bar after connect, got: ${statusBarItem.text}`
    );
    assert.ok(
      String(statusBarItem.tooltip).includes("CPU: 240 MHz"),
      `Expected CPU freq in status bar tooltip, got: ${statusBarItem.tooltip}`
    );
    const [boardSectionWithStats] = await tree.getChildren(root[0]);
    assert.ok(
      String(boardSectionWithStats.description).includes("RAM ") &&
        String(boardSectionWithStats.description).includes("Flash "),
      `Expected RAM & Flash in On Board description, got: ${boardSectionWithStats.description}`
    );

    statusBarMessages.length = 0;
    await commands["espMpremote.refreshDeviceStats"]();
    assert.ok(
      statusBarMessages.some((m) => m.includes("RAM free") && m.includes("Flash free")),
      `Expected refreshDeviceStats status message, got: ${JSON.stringify(statusBarMessages)}`
    );

    await commands["espMpremote.disconnectDevice"]();
    assert.ok(
      statusBarItem.text.includes("Disconnected"),
      `Expected Disconnected status bar after disconnect, got: ${statusBarItem.text}`
    );
    console.log("[Flow 12] RAM/Flash telemetry in Status Bar & On Board tree OK");

    // Flow 13: Init MicroPython Project & Snippets validation
    const manifest = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf-8"));
    assert.ok(
      (manifest.categories ?? []).includes("Snippets"),
      "package.json categories must include 'Snippets'"
    );
    const snippetContribs = manifest.contributes?.snippets ?? [];
    assert.ok(
      snippetContribs.some(
        (s) => s.language === "python" && s.path === "./snippets/micropython.json"
      ),
      "package.json must contribute ./snippets/micropython.json for python"
    );

    const snippetsJson = JSON.parse(
      fs.readFileSync(path.join(rootDir, "snippets", "micropython.json"), "utf-8")
    );
    const expectedPrefixes = [
      "mp-blink",
      "mp-pin-in",
      "mp-irq",
      "mp-timer",
      "mp-adc",
      "mp-pwm",
      "mp-i2c",
      "mp-spi",
      "mp-uart",
      "mp-wifi",
      "mp-ap",
      "mp-async",
      "mp-http",
      "mp-mqtt",
      "mp-mem",
    ];
    const snippetEntries = Object.values(snippetsJson);
    assert.equal(snippetEntries.length, expectedPrefixes.length, "Expected 15 MicroPython snippets");
    for (const prefix of expectedPrefixes) {
      const entry = snippetEntries.find((s) => s.prefix === prefix);
      assert.ok(entry, `Missing snippet prefix '${prefix}'`);
      assert.ok(Array.isArray(entry.body) && entry.body.length > 0, `Snippet '${prefix}' needs body`);
      assert.ok(typeof entry.description === "string" && entry.description.length > 0);
    }

    const emptyWs = fs.mkdtempSync(path.join(os.tmpdir(), "esp-init-proj-"));
    const prevFolders = mockWorkspaceFolders;
    try {
      mockWorkspaceFolders = [{ name: "EmptyBoardProj", uri: { fsPath: emptyWs } }];
      const [, emptyRepoSection] = await tree.getChildren(root[0]);
      const emptyRepoChildren = await tree.getChildren(emptyRepoSection);
      assert.equal(emptyRepoChildren.length, 1);
      assert.equal(emptyRepoChildren[0].label, "Initialize MicroPython Project...");
      assert.equal(emptyRepoChildren[0].command?.command, "espMpremote.initProject");

      // Scaffold 'blink' template
      quickPickQueue.push((items) => items.find((i) => i.templateId === "blink"));
      await commands["espMpremote.initProject"]();
      assert.ok(fs.existsSync(path.join(emptyWs, "boot.py")), "boot.py must be created");
      assert.ok(fs.existsSync(path.join(emptyWs, "main.py")), "main.py must be created");
      assert.ok(fs.existsSync(path.join(emptyWs, ".mpyignore")), ".mpyignore must be created");
      const blinkMain = fs.readFileSync(path.join(emptyWs, "main.py"), "utf-8");
      assert.ok(blinkMain.includes("Pin("), "Expected LED blink template in main.py");

      // Re-run with 'Keep Existing main.py' -> preserves custom main.py
      fs.writeFileSync(path.join(emptyWs, "main.py"), "print('CUSTOM_KEEP')\n", "utf-8");
      quickPickQueue.push(
        (items) => items.find((i) => i.templateId === "blank"),
        (items) => items.find((i) => i.overwrite === false)
      );
      await commands["espMpremote.initProject"]();
      assert.equal(
        fs.readFileSync(path.join(emptyWs, "main.py"), "utf-8"),
        "print('CUSTOM_KEEP')\n",
        "Keep Existing must preserve custom main.py"
      );

      // Re-run with 'Overwrite main.py' -> replaces main.py with 'blank' template
      quickPickQueue.push(
        (items) => items.find((i) => i.templateId === "blank"),
        (items) => items.find((i) => i.overwrite === true)
      );
      await commands["espMpremote.initProject"]();
      const blankMain = fs.readFileSync(path.join(emptyWs, "main.py"), "utf-8");
      assert.ok(blankMain.includes("MPyFlow ready on"), "Overwrite must write blank main.py");
    } finally {
      mockWorkspaceFolders = prevFolders;
      fs.rmSync(emptyWs, { recursive: true, force: true });
    }
    console.log("[Flow 13] Init MicroPython Project & 15 Snippets validation OK");

    // Flow 14: Live Serial Plotter (execOutput + replData, Pause, Export CSV, Clear, Dispose)
    createdWebviews.length = 0;
    await commands["espMpremote.openPlotter"]();
    assert.equal(createdWebviews.length, 1, "Expected Plotter WebviewPanel to be created");
    const plotterWebview = createdWebviews[0];
    assert.ok(plotterWebview.webview.html.includes("plotCanvas"), "Expected plotCanvas in webview HTML");
    plotterWebview._receive({ type: "ready" });
    await waitFor(() => plotterWebview.postedMessages.some((m) => m.type === "init"));
    assert.ok(
      plotterWebview.postedMessages.some((m) => m.type === "init"),
      "Expected init message on ready"
    );

    await commands["espMpremote.connectDevice"](mockDevice);
    await fsProviders["mpremote"].writeFile(
      { scheme: "mpremote", path: "/plotter_test.py" },
      new TextEncoder().encode(
        "print('sin: 0.5 cos: 0.866')\n" +
          "_mock_bg_print(0.06, 'bg: 42.5\\r\\n')\n"
      )
    );
    commands["espMpremote.refreshFiles"]();
    const plotBoardItem = (await tree.getChildren(boardSection)).find(
      (f) => f.label === "plotter_test.py"
    );
    assert.ok(plotBoardItem, "plotter_test.py should exist on mock board");
    await commands["espMpremote.runTreeFile"](plotBoardItem);
    await waitFor(() => {
      const samples = plotterWebview.postedMessages
        .filter((m) => m.type === "samples")
        .flatMap((m) => m.samples || []);
      return (
        samples.some((s) => s.values?.sin === 0.5 && s.values?.cos === 0.866) &&
        samples.some((s) => s.values?.bg === 42.5)
      );
    });

    const sampleMsgs = plotterWebview.postedMessages.filter((m) => m.type === "samples");
    const allSamples = sampleMsgs.flatMap((m) => m.samples || []);
    assert.ok(
      allSamples.some((s) => s.values?.sin === 0.5 && s.values?.cos === 0.866),
      `Expected sin/cos sample from execOutput, got: ${JSON.stringify(allSamples)}`
    );
    assert.ok(
      allSamples.some((s) => s.values?.bg === 42.5),
      `Expected bg sample from replData, got: ${JSON.stringify(allSamples)}`
    );

    // Pause stops incoming samples
    plotterWebview._receive({ type: "togglePause" });
    await waitFor(() => plotterWebview.postedMessages.some((m) => m.type === "pauseState" && m.paused === true));
    assert.ok(
      plotterWebview.postedMessages.some((m) => m.type === "pauseState" && m.paused === true),
      "Expected pauseState true"
    );

    // Copy demo script
    plotterWebview._receive({ type: "copyDemo" });
    await waitFor(() => clipboardText.includes("math.sin"));
    assert.ok(clipboardText.includes("math.sin"), "Expected demo script copied to clipboard");

    // Export CSV
    const csvOutPath = path.join(tmpWs, "plotter-export.csv");
    nextSaveDialogUri = { fsPath: csvOutPath, scheme: "file" };
    plotterWebview._receive({ type: "exportCsv" });
    await waitFor(() => fs.existsSync(csvOutPath));
    assert.ok(fs.existsSync(csvOutPath), "Expected CSV export file to be written");
    const csvBody = fs.readFileSync(csvOutPath, "utf-8");
    assert.ok(csvBody.includes("sin,cos,bg") && csvBody.includes("42.5"), `Unexpected CSV: ${csvBody}`);

    // Clear resets buffer
    plotterWebview._receive({ type: "clear" });
    await waitFor(() => plotterWebview.postedMessages.some((m) => m.type === "cleared"));
    assert.ok(
      plotterWebview.postedMessages.some((m) => m.type === "cleared"),
      "Expected cleared message"
    );

    plotterWebview.dispose();
    await commands["espMpremote.softReset"]();
    await commands["espMpremote.disconnectDevice"]();
    console.log("[Flow 14] Live Serial Plotter (execOutput + replData, Pause, CSV, Clear) OK");

    // Flow 15: Firmware Flasher command manifest & end-to-end UF2 drive flow
    const flashPkg = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf-8"));
    assert.ok(
      (flashPkg.contributes?.commands ?? []).some((c) => c.command === "espMpremote.flashFirmware"),
      "package.json must register espMpremote.flashFirmware"
    );
    assert.ok(
      (flashPkg.contributes?.menus?.["view/item/context"] ?? []).some(
        (m) => m.command === "espMpremote.flashFirmware" && m.when?.includes("section-devices")
      ),
      "Devices header must expose inline flashFirmware button"
    );

    const mockUf2Drive = fs.mkdtempSync(path.join(os.tmpdir(), "esp-flow15-uf2-"));
    const mockUf2SrcDir = fs.mkdtempSync(path.join(os.tmpdir(), "esp-flow15-src-"));
    try {
      fs.writeFileSync(
        path.join(mockUf2Drive, "INFO_UF2.TXT"),
        "UF2 Bootloader v3.0\nModel: Raspberry Pi Pico 2\nBoard-ID: RP2350\n",
        "utf-8"
      );
      const localUf2 = path.join(mockUf2SrcDir, "RPI_PICO2-test.uf2");
      fs.writeFileSync(localUf2, "MOCK_UF2_PAYLOAD", "utf-8");

      nextOpenDialogUris = [{ fsPath: localUf2, scheme: "file" }];
      nextWarningAnswer = "Flash UF2";
      quickPickQueue.push(
        (items) => items.find((i) => i.family === "rp2"),
        (items) => items.find((i) => i.board?.id === "RPI_PICO2"),
        (items) => items.find((i) => i.source === "local")
      );
      await commands["espMpremote.flashFirmware"]({ uf2Roots: [mockUf2Drive] });
      const flashedFile = path.join(mockUf2Drive, "RPI_PICO2-test.uf2");
      assert.ok(fs.existsSync(flashedFile), "UF2 firmware must be copied onto mock BOOTSEL drive");
      assert.equal(fs.readFileSync(flashedFile, "utf-8"), "MOCK_UF2_PAYLOAD");
    } finally {
      nextOpenDialogUris = undefined;
      nextWarningAnswer = "Delete";
      fs.rmSync(mockUf2Drive, { recursive: true, force: true });
      fs.rmSync(mockUf2SrcDir, { recursive: true, force: true });
    }
    console.log("[Flow 15] Firmware Flasher manifest & UF2 drive flow OK");

    // Flow 16: Embedded MCP server auto-registration, live HTTP execution & IDE config command
    const mcpPkg = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf-8"));
    assert.ok(
      (mcpPkg.contributes?.mcpServerDefinitionProviders ?? []).some(
        (p) => p.id === "mpyflow.mcpServer"
      ),
      "package.json must declare mpyflow.mcpServer definition provider"
    );
    assert.ok(
      (mcpPkg.contributes?.commands ?? []).some((c) => c.command === "espMpremote.configureMcp"),
      "package.json must declare espMpremote.configureMcp"
    );
    assert.ok(
      (mcpPkg.contributes?.commands ?? []).some((c) => c.command === "espMpremote.showMcpStatus"),
      "package.json must declare espMpremote.showMcpStatus"
    );

    const mcpProvider = registeredMcpProviders["mpyflow.mcpServer"];
    assert.ok(mcpProvider, "Extension must register mpyflow.mcpServer provider");
    const defs = await mcpProvider.provideMcpServerDefinitions();
    assert.equal(defs.length, 1, "Expected 1 live MCP server definition");
    const mcpEndpointUrl = defs[0].uri.toString();
    assert.match(mcpEndpointUrl, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);

    // Connect to mock device and execute code via the live MCP HTTP endpoint
    const root16 = await tree.getChildren();
    const devices16 = await tree.getChildren(root16[1]);
    const mockDevice16 = devices16.find((d) => d.label === "mock://esp32-mvp");
    await commands["espMpremote.connectDevice"](mockDevice16);

    const mcpRunResp = await fetch(mcpEndpointUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "mpy_run_code",
          arguments: { code: "print('MCP_FLOW16_OK')" },
        },
      }),
    });
    assert.equal(mcpRunResp.status, 200);
    const mcpRunJson = await mcpRunResp.json();
    const mcpToolPayload = JSON.parse(mcpRunJson.result.content[0].text);
    assert.equal(mcpToolPayload.ok, true);
    assert.ok(
      mcpToolPayload.stdout.includes("MCP_FLOW16_OK"),
      `Expected MCP_FLOW16_OK in MCP stdout, got: ${mcpToolPayload.stdout}`
    );
    const terminalWrites16 = createdTerminals.flatMap((t) => t.writes).join("");
    assert.ok(
      terminalWrites16.includes("MCP_FLOW16_OK"),
      "MCP execution output must be mirrored into MPyFlow REPL terminal"
    );

    // Verify QuickPick ordering (Claude Code, OpenAI Codex, Copilot, Antigravity ahead of Cursor/Windsurf)
    let capturedMcpItems = [];
    quickPickQueue.push((items) => {
      capturedMcpItems = items;
      return items.find((i) => i.actionKind === "copy-claude-cli");
    });
    await commands["espMpremote.configureMcp"]();
    assert.equal(capturedMcpItems[0]?.target, "claude-workspace");
    assert.equal(capturedMcpItems[1]?.target, "codex-global");
    assert.equal(capturedMcpItems[2]?.actionKind, "copy-claude-cli");
    assert.equal(capturedMcpItems[3]?.actionKind, "copy-codex-cli");
    const idxVscode = capturedMcpItems.findIndex((i) => i.target === "vscode-workspace");
    const idxAgy = capturedMcpItems.findIndex((i) => i.target === "antigravity-global");
    const idxCursorWs = capturedMcpItems.findIndex((i) => i.target === "cursor-workspace");
    const idxCursorGl = capturedMcpItems.findIndex((i) => i.target === "cursor-global");
    const idxWindsurf = capturedMcpItems.findIndex((i) => i.target === "windsurf-global");
    assert.ok(idxVscode > 3 && idxAgy > idxVscode);
    assert.ok(idxAgy < idxCursorWs && idxCursorWs < idxCursorGl && idxCursorGl < idxWindsurf);
    assert.equal(
      clipboardText,
      `claude mcp add --transport http mpyflow ${mcpEndpointUrl}`
    );

    quickPickQueue.push((items) => items.find((i) => i.actionKind === "copy-codex-cli"));
    await commands["espMpremote.configureMcp"]();
    assert.equal(
      clipboardText,
      `codex mcp add mpyflow --url ${mcpEndpointUrl}`
    );

    // Configure Claude Code workspace MCP config (.mcp.json) via command, then remove only 'mpyflow' entry
    quickPickQueue.push((items) => items.find((i) => i.target === "claude-workspace"));
    await commands["espMpremote.configureMcp"]();
    const claudeMcpFile = path.join(tmpWs, ".mcp.json");
    assert.ok(fs.existsSync(claudeMcpFile), ".mcp.json must be created by configureMcp");
    const claudeMcpCfg = JSON.parse(fs.readFileSync(claudeMcpFile, "utf-8"));
    assert.equal(claudeMcpCfg.mcpServers.mpyflow.type, "http");
    assert.equal(claudeMcpCfg.mcpServers.mpyflow.url, mcpEndpointUrl);

    quickPickQueue.push(
      (items) => items.find((i) => i.actionKind === "remove"),
      (items) => items.find((i) => i.target === "claude-workspace")
    );
    await commands["espMpremote.configureMcp"]();
    const claudeMcpAfterRm = JSON.parse(fs.readFileSync(claudeMcpFile, "utf-8"));
    assert.equal("mpyflow" in (claudeMcpAfterRm.mcpServers ?? {}), false);

    // Configure Cursor workspace MCP config via command, then remove only 'mpyflow' entry
    quickPickQueue.push((items) => items.find((i) => i.target === "cursor-workspace"));
    await commands["espMpremote.configureMcp"]();
    const cursorMcpFile = path.join(tmpWs, ".cursor", "mcp.json");
    assert.ok(fs.existsSync(cursorMcpFile), ".cursor/mcp.json must be created by configureMcp");
    const cursorMcpCfg = JSON.parse(fs.readFileSync(cursorMcpFile, "utf-8"));
    assert.equal(cursorMcpCfg.mcpServers.mpyflow.url, mcpEndpointUrl);

    quickPickQueue.push(
      (items) => items.find((i) => i.actionKind === "remove"),
      (items) => items.find((i) => i.target === "cursor-workspace")
    );
    await commands["espMpremote.configureMcp"]();
    const cursorMcpAfterRm = JSON.parse(fs.readFileSync(cursorMcpFile, "utf-8"));
    assert.equal("mpyflow" in (cursorMcpAfterRm.mcpServers ?? {}), false);

    // Verify UI disconnect cleanly stops a background MCP script (ExecutionController <-> McpController handoff)
    const mcpBgResp = await fetch(mcpEndpointUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "mpy_run_code",
          arguments: {
            code: "import time\ntime.sleep(3)",
            timeoutMs: 500,
            interruptOnTimeout: false,
          },
        },
      }),
    });
    assert.equal(mcpBgResp.status, 200);
    const mcpBgPayload = JSON.parse((await mcpBgResp.json()).result.content[0].text);
    assert.equal(mcpBgPayload.stillRunning, true);
    assert.equal(contexts["espMpremote.isScriptRunning"], true);

    await commands["espMpremote.disconnectDevice"]();
    assert.equal(contexts["espMpremote.isScriptRunning"], false);

    // Proposed-API getter guard regression test (VS Code / Cursor builds throwing on property read)
    const { McpController } = require(path.join(rootDir, "dist", "mcp", "McpController.js"));
    const origLmDesc = Object.getOwnPropertyDescriptor(mockVscode, "lm");
    const origCursorDesc = Object.getOwnPropertyDescriptor(mockVscode, "cursor");
    Object.defineProperty(mockVscode, "lm", {
      configurable: true,
      get() {
        throw new Error("Extension 'markpekar.mpyflow' CANNOT use API proposal: mcpServerProvider");
      },
    });
    Object.defineProperty(mockVscode, "cursor", {
      configurable: true,
      get() {
        throw new Error("Cursor proposed API unavailable");
      },
    });
    try {
      const guardedMcp = new McpController({
        context: ctx,
        bridge: { on: () => {}, off: () => {}, currentPort: null },
        logger: { log: () => {}, append: () => {} },
        execution: { isRunning: false, isLocalRunning: false },
        connection: {},
        explorerProvider: {},
        boardCache: {},
        envController: {},
        plotter: {},
      });
      await guardedMcp.startIfEnabled();
      assert.match(guardedMcp.getEndpointUrl() || "", /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
      guardedMcp.dispose();
    } finally {
      if (origLmDesc) Object.defineProperty(mockVscode, "lm", origLmDesc);
      if (origCursorDesc) {
        Object.defineProperty(mockVscode, "cursor", origCursorDesc);
      } else {
        delete mockVscode.cursor;
      }
    }
    console.log("[Flow 16] Embedded MCP server, live board run, UI/MCP handoff & proposed-API guard OK");

    // Flow 17: Mount Workspace Live (/remote) — smart hints, Always Auto-Mount & auto-upload skip
    await commands["espMpremote.connectDevice"](mockDevice);
    assert.equal(contexts["espMpremote.hasConnectedDevice"], true);
    assert.equal(contexts["espMpremote.isWorkspaceMounted"], false);

    const bleModPath = path.join(tmpWs, "ble_advertising.py");
    const bleAppPath = path.join(tmpWs, "ble_app.py");
    const cfgJsonPath = path.join(tmpWs, "config.json");
    const missingLibAppPath = path.join(tmpWs, "missing_lib_app.py");
    const cfgReaderAppPath = path.join(tmpWs, "cfg_reader.py");
    fs.writeFileSync(bleModPath, "NAME = 'FLOW17_V1'\n", "utf-8");
    fs.writeFileSync(bleAppPath, "import ble_advertising\nprint('MOUNT_FLOW17:', ble_advertising.NAME)\n", "utf-8");
    fs.writeFileSync(cfgJsonPath, '{"mode":"live"}\n', "utf-8");
    fs.writeFileSync(missingLibAppPath, "import nonexistent_umqtt\n", "utf-8");
    fs.writeFileSync(cfgReaderAppPath, "f = open('config.json')\nprint('CFG_LIVE:', f.read().strip())\nf.close()\n", "utf-8");

    // 17a. Missing external library must NOT trigger mount toast (zero false positives)
    infoMessages.length = 0;
    activeEditor = {
      document: {
        uri: mockVscode.Uri.file(missingLibAppPath),
        fileName: missingLibAppPath,
        languageId: "python",
        getText: () => fs.readFileSync(missingLibAppPath, "utf-8"),
      },
    };
    await commands["espMpremote.runActiveFile"]();
    assert.equal(
      infoMessages.some((x) => x.actions.includes("Mount Workspace & Re-run")),
      false,
      "Must NOT show mount toast for missing external module"
    );

    // 17b. Running ble_app.py unmounted triggers smart toast; choosing "Always Auto-Mount" mounts, enables settings & re-runs
    infoMessages.length = 0;
    infoAnswerQueue.push("Always Auto-Mount");
    activeEditor = {
      document: {
        uri: mockVscode.Uri.file(bleAppPath),
        fileName: bleAppPath,
        languageId: "python",
        getText: () => fs.readFileSync(bleAppPath, "utf-8"),
      },
    };
    const beforeHintLen = createdTerminals.flatMap((t) => t.writes).join("").length;
    await commands["espMpremote.runActiveFile"]();
    await waitFor(() =>
      createdTerminals.flatMap((t) => t.writes).join("").slice(beforeHintLen).includes("MOUNT_FLOW17: FLOW17_V1")
    );
    const hintToast = infoMessages.find((x) => x.actions.includes("Mount Workspace & Re-run"));
    assert.ok(hintToast, "Expected smart mount hint toast for local ble_advertising module");
    assert.ok(hintToast.actions.includes("Always Auto-Mount"), "Expected Always Auto-Mount action button");
    assert.equal(configOverrides["autoMountOnConnect"], true);
    assert.equal(configOverrides["autoMountOnRun"], true);
    assert.equal(contexts["espMpremote.isWorkspaceMounted"], true);
    assert.ok(
      statusBarItem.text.includes("/remote"),
      `Expected /remote in Status Bar while mounted, got: ${statusBarItem.text}`
    );
    const projectSectionsMounted = await tree.getChildren(root[0]);
    const repoSectionMounted = projectSectionsMounted.find((s) => s.sectionId === "repo");
    assert.ok(
      String(repoSectionMounted?.description || "").includes("mounted /remote"),
      `Expected 'mounted /remote' in Repository description, got: ${repoSectionMounted?.description}`
    );

    // 17c. Unmount, then test ENOENT hint when autoMountOnRun is temporarily false
    await commands["espMpremote.unmountWorkspace"]();
    assert.equal(contexts["espMpremote.isWorkspaceMounted"], false);
    configOverrides["autoMountOnRun"] = false;
    infoMessages.length = 0;
    activeEditor = {
      document: {
        uri: mockVscode.Uri.file(cfgReaderAppPath),
        fileName: cfgReaderAppPath,
        languageId: "python",
        getText: () => fs.readFileSync(cfgReaderAppPath, "utf-8"),
      },
    };
    await commands["espMpremote.runActiveFile"]();
    const enoentToast = infoMessages.find((x) => x.actions.includes("Mount Workspace & Re-run"));
    assert.ok(enoentToast && enoentToast.message.includes("config.json"), "Expected ENOENT mount hint for config.json");

    // 17d. Enable autoMountOnRun = true -> running cfg_reader.py auto-mounts before execution and succeeds on first try
    configOverrides["autoMountOnRun"] = true;
    const beforeAutoRunLen = createdTerminals.flatMap((t) => t.writes).join("").length;
    await commands["espMpremote.runActiveFile"]();
    const afterAutoRunOut = createdTerminals.flatMap((t) => t.writes).join("").slice(beforeAutoRunLen);
    assert.ok(
      afterAutoRunOut.includes('CFG_LIVE: {"mode":"live"}'),
      `Expected ENOENT script to succeed on first try with autoMountOnRun=true, got: ${afterAutoRunOut}`
    );
    assert.equal(contexts["espMpremote.isWorkspaceMounted"], true);
    configOverrides["autoMountOnRun"] = false;
    configOverrides["autoMountOnConnect"] = false;

    // Confirm autoUploadOnSave skips flash writes while workspace is live-mounted
    configOverrides["autoUploadOnSave"] = true;
    const savedDoc = {
      uri: mockVscode.Uri.file(bleModPath),
      fileName: bleModPath,
      getText: () => "NAME = 'FLOW17_V2'\n",
    };
    for (const listener of saveListeners) {
      await listener(savedDoc);
    }
    assert.ok(
      statusBarMessages.some((m) => m.includes("flash write skipped")),
      `Expected auto-upload skip notice while mounted, got: ${JSON.stringify(statusBarMessages)}`
    );
    configOverrides["autoUploadOnSave"] = false;

    await commands["espMpremote.unmountWorkspace"]();
    assert.equal(contexts["espMpremote.isWorkspaceMounted"], false);
    assert.ok(!statusBarItem.text.includes("/remote"));
    await commands["espMpremote.disconnectDevice"]();
    console.log("[Flow 17] Mount Workspace Live (/remote), smart ImportError/ENOENT hints, Always Auto-Mount & auto-upload skip OK");

    // Flow 18: Workspace guard (.vscode/settings.json & checkPythonExtension) + v0.4.1 manifest checks
    const v041Pkg = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf-8"));
    assert.ok(!v041Pkg.displayName.includes("AI-Ready"), "displayName must not contain AI-Ready");
    assert.ok(v041Pkg.keywords.length <= 30, `keywords must be <= 30, got ${v041Pkg.keywords.length}`);
    assert.ok(v041Pkg.description.length <= 200, `description must be <= 200 chars, got ${v041Pkg.description.length}`);
    const viewTitleMenus = v041Pkg.contributes?.menus?.["view/title"] ?? [];
    for (const cmdId of ["espMpremote.configureMcp", "espMpremote.showMcpStatus"]) {
      const entry = viewTitleMenus.find((m) => m.command === cmdId && m.when === "view == espMpremote.explorer");
      assert.ok(entry, `${cmdId} must be in view/title overflow menu for espMpremote.explorer`);
      assert.ok(!String(entry.group ?? "").startsWith("navigation"), `${cmdId} must not be in navigation toolbar group`);
    }

    const { EnvController } = require(path.join(rootDir, "dist", "env", "EnvController.js"));
    const guardTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "esp-flow18-"));
    const prevFolders18 = mockWorkspaceFolders;
    const prevExtInstalled = mockExtensionInstalled;
    const prevAutoIntelliSense = configOverrides.autoConfigureIntelliSense;
    try {
      const plainWs = path.join(guardTmpRoot, "django-app");
      const mpyWs = path.join(guardTmpRoot, "pico-proj");
      const storageDir = path.join(guardTmpRoot, "storage");
      const fakeVenvDir = path.join(storageDir, "venv");
      const fakeTypingsRoot = path.join(storageDir, "typings");
      const fakeStubsDir = path.join(fakeTypingsRoot, "micropython-stdlib-stubs");
      const fakePy = getVenvPythonPath(fakeVenvDir);
      fs.mkdirSync(plainWs, { recursive: true });
      fs.mkdirSync(mpyWs, { recursive: true });
      fs.mkdirSync(path.dirname(fakePy), { recursive: true });
      fs.mkdirSync(fakeStubsDir, { recursive: true });
      fs.writeFileSync(path.join(plainWs, "views.py"), "def index(): pass\n", "utf-8");
      fs.writeFileSync(path.join(mpyWs, "boot.py"), "# MicroPython boot\n", "utf-8");
      fs.writeFileSync(fakePy, "", "utf-8");
      fs.writeFileSync(
        path.join(fakeVenvDir, ".esp-mpremote-env.json"),
        JSON.stringify({ version: 2, createdAt: new Date().toISOString() }),
        "utf-8"
      );

      const wsStateMap = new Map();
      const globalStateMap = new Map();
      const guardCtx = {
        globalStorageUri: { fsPath: storageDir },
        globalState: {
          get: (k, d) => (globalStateMap.has(k) ? globalStateMap.get(k) : d),
          update: async (k, v) => {
            globalStateMap.set(k, v);
          },
        },
        workspaceState: {
          get: (k, d) => (wsStateMap.has(k) ? wsStateMap.get(k) : d),
          update: async (k, v) => {
            wsStateMap.set(k, v);
          },
        },
      };
      const fakeStatusUpdates = [];
      const fakeEnvCtrl = new EnvController(
        guardCtx,
        { restart: () => {}, currentPort: null, connectionState: "offline" },
        { log: () => {} },
        { writePyrightConfig: () => {} },
        { setInitializing: () => {}, refreshDevices: async () => {} },
        (text) => {
          if (text) fakeStatusUpdates.push(text);
        }
      );

      // 18a. Ordinary Python repo on startup: no settings.json created & no ms-python.python prompt
      mockWorkspaceFolders = [{ name: "django-app", uri: { fsPath: plainWs } }];
      mockExtensionInstalled = false;
      infoMessages.length = 0;
      await fakeEnvCtrl.startBridgeAndCheckDevices();
      await fakeEnvCtrl.checkPythonExtension();
      assert.equal(
        fs.existsSync(path.join(plainWs, ".vscode", "settings.json")),
        false,
        "Ordinary Python repo .vscode/settings.json must NOT be created on startup"
      );
      assert.equal(
        infoMessages.some((m) => m.message.includes("Install the Python extension")),
        false,
        "Must NOT prompt for ms-python.python in ordinary Python repo on startup"
      );
      assert.ok(
        fakeStatusUpdates.some((t) => t.includes("MPyFlow: Checking devices...")),
        `Expected MPyFlow status prefix, got: ${JSON.stringify(fakeStatusUpdates)}`
      );

      // 18b. Multi-root startup without workspace marker configures ONLY MicroPython folder
      mockWorkspaceFolders = [
        { name: "django-app", uri: { fsPath: plainWs } },
        { name: "pico-proj", uri: { fsPath: mpyWs } },
      ];
      await fakeEnvCtrl.startBridgeAndCheckDevices();
      assert.equal(
        fs.existsSync(path.join(plainWs, ".vscode", "settings.json")),
        false,
        "Plain folder in multi-root workspace must remain untouched on startup"
      );
      assert.equal(
        fs.existsSync(path.join(mpyWs, ".vscode", "settings.json")),
        true,
        "MicroPython folder (with boot.py) must be auto-configured on startup"
      );

      // 18c. Explicit connect (syncStubsForConnectedPlatform) respects autoConfigureIntelliSense=false while saving marker
      mockWorkspaceFolders = [{ name: "django-app", uri: { fsPath: plainWs } }];
      configOverrides.autoConfigureIntelliSense = false;
      await fakeEnvCtrl.syncStubsForConnectedPlatform("custom-mcu");
      assert.equal(
        wsStateMap.get(EnvController.WORKSPACE_MARKER_KEY),
        true,
        "Connecting a board must save workspaceState marker"
      );
      assert.equal(
        fs.existsSync(path.join(plainWs, ".vscode", "settings.json")),
        false,
        "Must respect autoConfigureIntelliSense=false on connect"
      );

      // 18d. Explicit connect with autoConfigureIntelliSense=true configures settings.json & prompts once for Python ext
      configOverrides.autoConfigureIntelliSense = true;
      infoMessages.length = 0;
      await fakeEnvCtrl.syncStubsForConnectedPlatform("custom-mcu");
      await waitFor(() =>
        infoMessages.some((m) => m.message.includes("Install the Python extension"))
      );
      assert.equal(
        fs.existsSync(path.join(plainWs, ".vscode", "settings.json")),
        true,
        "Connecting a board with autoConfigureIntelliSense=true must configure settings.json"
      );
      assert.equal(
        infoMessages.filter((m) => m.message.includes("Install the Python extension")).length,
        1,
        "Must prompt for ms-python.python once on connect"
      );
      await fakeEnvCtrl.checkPythonExtension(true);
      assert.equal(
        infoMessages.filter((m) => m.message.includes("Install the Python extension")).length,
        1,
        "Must NOT re-prompt for ms-python.python multiple times in the same session"
      );

      // 18e. Next startup with saved workspace marker auto-configures the workspace
      fs.rmSync(path.join(plainWs, ".vscode"), { recursive: true, force: true });
      await fakeEnvCtrl.startBridgeAndCheckDevices();
      assert.equal(
        fs.existsSync(path.join(plainWs, ".vscode", "settings.json")),
        true,
        "Workspace with saved marker must be configured automatically on next startup"
      );

      // 18f. Verify view visibility listener prompts once when MPyFlow sidebar opens
      const plainWs2 = path.join(guardTmpRoot, "flask-app");
      fs.mkdirSync(plainWs2, { recursive: true });
      mockWorkspaceFolders = [{ name: "flask-app", uri: { fsPath: plainWs2 } }];
      const prevExtState = mockExtensionInstalled;
      mockExtensionInstalled = false;
      infoMessages.length = 0;
      assert.ok(treeViewVisibilityListeners.length > 0, "Expected visibility listener on explorer tree view");
      for (const listener of treeViewVisibilityListeners) {
        listener({ visible: true });
      }
      await waitFor(() =>
        infoMessages.some((m) => m.message.includes("Install the Python extension"))
      );
      assert.ok(
        infoMessages.some((m) => m.message.includes("Install the Python extension")),
        "Opening MPyFlow sidebar must prompt once for ms-python.python when not installed"
      );
      mockExtensionInstalled = prevExtState;
    } finally {
      mockWorkspaceFolders = prevFolders18;
      mockExtensionInstalled = prevExtInstalled;
      if (prevAutoIntelliSense === undefined) {
        delete configOverrides.autoConfigureIntelliSense;
      } else {
        configOverrides.autoConfigureIntelliSense = prevAutoIntelliSense;
      }
      fs.rmSync(guardTmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
    console.log("[Flow 18] Workspace guard (.vscode/settings.json & Python ext prompt) + v0.4.1 manifest OK");

    // Flow 9: Graceful deactivate (no 'Channel has been closed' errors)
    for (const sub of ctx.subscriptions) {
      sub.dispose();
    }
    ext.deactivate();
    assert.equal(errorMessages.length, 0, `Unexpected error toasts: ${errorMessages.join("; ")}`);
    console.log("[Flow 9] Graceful deactivate with zero errors OK");

    console.log("\nALL 18 USER-FLOW TESTS PASSED.");
  } finally {
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
  process.exit(0);
}

run().catch((err) => {
  console.error("USER-FLOW TEST FAILED:", err);
  process.exit(1);
});
