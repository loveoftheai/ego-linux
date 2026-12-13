import {
  spawn
} from "node:child_process";
import { win32 } from "node:path";
class ClipboardRestoreError extends Error {
  code = "EGO_CLIPBOARD_RESTORE_FAILED";
  pasteCompleted = true;
  constructor(cause) {
    super(
      "The paste completed, but ego-browser could not restore the clipboard. Do not retry the paste.",
      { cause }
    );
    this.name = "ClipboardRestoreError";
  }
}
let transactionQueue = Promise.resolve();
async function withTemporaryClipboardText(text, action, options = {}) {
  const content = validateClipboardInput(text);
  if (typeof action !== "function") {
    throw new TypeError("clipboard action must be a function");
  }
  let releaseQueue;
  const previous = transactionQueue;
  transactionQueue = new Promise((resolve) => {
    releaseQueue = resolve;
  });
  await previous;
  try {
    const beginTransaction = options.beginTransaction ?? beginNativeClipboardTransaction;
    const transaction = await beginTransaction(content);
    let value;
    let actionError;
    try {
      value = await action();
    } catch (error) {
      actionError = error;
    }
    let restoreError;
    try {
      await transaction.finish();
    } catch (error) {
      restoreError = error;
    }
    if (actionError !== void 0) {
      if (restoreError !== void 0) {
        throw new AggregateError(
          [actionError, restoreError],
          "The paste action failed and ego-browser could not restore the clipboard."
        );
      }
      throw actionError;
    }
    if (restoreError !== void 0) {
      throw new ClipboardRestoreError(restoreError);
    }
    return value;
  } finally {
    releaseQueue();
  }
}
async function withTemporaryClipboardContent(content, action, options = {}) {
  return withTemporaryClipboardText(content, action, options);
}
function beginNativeClipboardTransaction(input, platform = process.platform) {
  if (platform === "darwin") return beginDarwinClipboardTransaction(input);
  if (platform === "win32") return beginWin32ClipboardTransaction(input);
  return Promise.reject(
    new Error(
      "page.keyboard.paste requires macOS or Windows clipboard support; use page.keyboard.insertText() for plain text"
    )
  );
}
async function beginLinuxClipboardTransaction(input, cdp) {
  const content = typeof input === "string" ? { text: input } : input;
  const evaluate = async (expression) => {
    const response = await cdp("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true
    });
    if (response?.exceptionDetails) {
      throw new Error(
        `clipboard evaluation failed: ${response.exceptionDetails.text || "unknown error"}`
      );
    }
    return response?.result?.value;
  };
  const hasClipboard = await evaluate(
    `typeof navigator !== "undefined" && !!navigator.clipboard`
  );
  if (!hasClipboard) {
    throw new Error(
      "page.keyboard.paste requires clipboard support in this page; use page.keyboard.insertText() for plain text"
    );
  }
  let saved = null;
  try {
    const snapshot = await evaluate(`(() => {
      const toB64 = async (blob) => {
        const bytes = new Uint8Array(await blob.arrayBuffer());
        let s = "";
        for (let i = 0; i < bytes.length; i += 0x8000) {
          s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
        }
        return btoa(s);
      };
      return (async () => {
        const items = await navigator.clipboard.read();
        const out = [];
        for (const item of items) {
          const entry = { types: {} };
          for (const type of item.types) {
            try {
              entry.types[type] = await toB64(await item.getType(type));
            } catch {
              // One unreadable type must not block the snapshot.
            }
          }
          out.push(entry);
        }
        return out;
      })();
    })()`);
    if (Array.isArray(snapshot)) saved = snapshot;
  } catch {
    saved = null;
  }
  const writeItems = async (items) => {
    await evaluate(`((items) => {
      const fromB64 = (b64) => {
        const bin = atob(b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return bytes;
      };
      const built = items.map((entry) =>
        new ClipboardItem(
          Object.fromEntries(
            Object.entries(entry.types).map(([type, b64]) => [
              type,
              new Blob([fromB64(b64)], { type }),
            ]),
          ),
        ),
      );
      return navigator.clipboard.write(built);
    })(${JSON.stringify(items)})`);
  };
  await writeItems([
    {
      types: {
        "text/plain": Buffer.from(content.text, "utf8").toString("base64"),
        ...content.html === void 0 ? {} : {
          "text/html": Buffer.from(content.html, "utf8").toString(
            "base64"
          )
        }
      }
    }
  ]);
  let finished = false;
  return {
    async finish() {
      if (finished) throw new Error("clipboard transaction already finished");
      finished = true;
      if (!saved || saved.length === 0) return "changed";
      try {
        await writeItems(saved);
        return "restored";
      } catch {
        return "changed";
      }
    }
  };
}
function beginDarwinClipboardTransaction(input) {
  const child = spawn(
    "/usr/bin/osascript",
    ["-l", "JavaScript", "-e", DARWIN_CLIPBOARD_HOST],
    { stdio: ["pipe", "pipe", "pipe", "pipe"] }
  );
  return startClipboardHost(child, {
    platformName: "macOS",
    sendContent(stdin) {
      stdin.end(JSON.stringify(input), "utf8");
    },
    signalRestore() {
      const signalPipe = child.stdio[3];
      if (!signalPipe) {
        throw new Error("clipboard restore pipe is unavailable");
      }
      signalPipe.end("1");
    }
  });
}
function beginWin32ClipboardTransaction(input, spawnHost = spawn) {
  const content = typeof input === "string" ? { text: input } : input;
  const child = spawnHost(
    windowsPowerShellPath(),
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-Sta",
      // Without this, PowerShell drains stdin to EOF before running the
      // command, and stdin must stay open to carry the restore signal.
      "-InputFormat",
      "None",
      "-EncodedCommand",
      WIN32_CLIPBOARD_HOST_COMMAND
    ],
    { stdio: ["pipe", "pipe", "pipe"], windowsHide: true }
  );
  return startClipboardHost(child, {
    platformName: "Windows",
    sendContent(stdin) {
      const text = Buffer.from(content.text, "utf8").toString("base64");
      const html = content.html === void 0 ? "" : windowsHtmlClipboardFormat(content.html).toString("base64");
      stdin.write(`${text}
${html}
`);
    },
    signalRestore() {
      child.stdin?.end("restore\n");
    }
  });
}
function windowsPowerShellPath() {
  return win32.join(
    process.env.SystemRoot ?? "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe"
  );
}
function windowsHtmlClipboardFormat(html) {
  const prefix = "<html><body>\r\n<!--StartFragment-->";
  const suffix = "<!--EndFragment-->\r\n</body></html>";
  const header = (offsets) => {
    const [startHtml2, endHtml2, startFragment2, endFragment2] = offsets.map(
      (offset) => String(offset).padStart(10, "0")
    );
    return `Version:0.9\r
StartHTML:${startHtml2}\r
EndHTML:${endHtml2}\r
StartFragment:${startFragment2}\r
EndFragment:${endFragment2}\r
`;
  };
  const startHtml = Buffer.byteLength(header([0, 0, 0, 0]));
  const startFragment = startHtml + Buffer.byteLength(prefix);
  const endFragment = startFragment + Buffer.byteLength(html);
  const endHtml = endFragment + Buffer.byteLength(suffix);
  return Buffer.from(
    header([startHtml, endHtml, startFragment, endFragment]) + prefix + html + suffix,
    "utf8"
  );
}
async function startClipboardHost(child, host) {
  const { stdin, stdout, stderr: stderrStream } = child;
  if (!stdin || !stdout || !stderrStream) {
    throw new Error("clipboard host pipes are unavailable");
  }
  const messages = clipboardMessages(stdout);
  let stderr = "";
  stderrStream.setEncoding("utf8");
  stderrStream.on("data", (chunk) => {
    if (stderr.length < 16384) stderr += chunk;
  });
  const exit = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  stdin.on("error", () => {
  });
  host.sendContent(stdin);
  const first = await nextHostMessage(messages, exit, () => stderr);
  if (first.state !== "ready") {
    throw new Error(
      first.message || `could not prepare the ${host.platformName} clipboard`
    );
  }
  let finished = false;
  return {
    async finish() {
      if (finished) throw new Error("clipboard transaction already finished");
      finished = true;
      host.signalRestore();
      const result = await nextHostMessage(messages, exit, () => stderr);
      const completion = await exit;
      if (result.state === "error") {
        throw new Error(
          result.message || `could not restore the ${host.platformName} clipboard`
        );
      }
      if (completion.code !== 0) {
        throw clipboardHostExitError(completion, stderr);
      }
      if (result.state === "restored" || result.state === "changed") {
        return result.state;
      }
      throw new Error(`unexpected clipboard host response: ${result.state}`);
    }
  };
}
function describeClipboardArgument(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  return typeof value;
}
function validateClipboardInput(input) {
  if (typeof input === "string") return input;
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError(
      `page.keyboard.paste requires a string or { text, html? }, received ${describeClipboardArgument(input)}`
    );
  }
  const keys = Object.keys(input);
  const unknown = keys.find((key) => key !== "text" && key !== "html");
  if (unknown) {
    throw new TypeError(
      `page.keyboard.paste received unknown content field: ${unknown}`
    );
  }
  if (typeof input.text !== "string") {
    throw new TypeError("page.keyboard.paste content.text must be a string");
  }
  if (input.html !== void 0 && typeof input.html !== "string") {
    throw new TypeError("page.keyboard.paste content.html must be a string");
  }
  return input.html === void 0 ? { text: input.text } : { text: input.text, html: input.html };
}
function clipboardMessages(stream) {
  const queued = [];
  const waiters = [];
  let buffer = "";
  let ended = false;
  stream.setEncoding?.("utf8");
  stream.on("data", (chunk) => {
    buffer += String(chunk);
    while (true) {
      const newline = buffer.indexOf("\n");
      if (newline < 0) break;
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch (error) {
        rejectWaiter(new Error(`invalid clipboard host response: ${line}`));
        continue;
      }
      const waiter = waiters.shift();
      if (waiter) waiter.resolve(message);
      else queued.push(message);
    }
  });
  stream.on("error", rejectWaiter);
  for (const event of ["end", "close"]) {
    stream.on(event, () => {
      if (ended) return;
      ended = true;
      rejectWaiter(new Error("clipboard host closed without a response"));
    });
  }
  function rejectWaiter(error) {
    const waiter = waiters.shift();
    if (waiter) waiter.reject(error);
  }
  return {
    next() {
      const message = queued.shift();
      if (message) return Promise.resolve(message);
      if (ended) {
        return Promise.reject(
          new Error("clipboard host closed without a response")
        );
      }
      return new Promise((resolve, reject) => {
        waiters.push({ resolve, reject });
      });
    }
  };
}
async function nextHostMessage(messages, exit, stderr) {
  try {
    return await messages.next();
  } catch (error) {
    const completion = await exit;
    if (completion.code !== 0 || completion.signal) {
      throw clipboardHostExitError(completion, stderr());
    }
    throw error;
  }
}
function clipboardHostExitError(completion, stderr) {
  const detail = stderr.trim();
  return new Error(
    `clipboard host exited ${completion.signal ? `on ${completion.signal}` : `with code ${completion.code}`}${detail ? `: ${detail}` : ""}`
  );
}
const DARWIN_CLIPBOARD_HOST = String.raw`
ObjC.import("AppKit");
ObjC.import("Foundation");

const pasteboard = $.NSPasteboard.generalPasteboard;
const transactionLock = $.NSDistributedLock.alloc.initWithPath(
  $(ObjC.unwrap($.NSTemporaryDirectory()) + "ego-browser-clipboard.lock")
);

function acquireTransactionLock() {
  const deadline = Date.now() + 5000;
  while (!transactionLock.tryLock) {
    const lockDate = transactionLock.lockDate;
    const lockAge = lockDate
      ? Date.now() - Number(lockDate.timeIntervalSince1970) * 1000
      : 0;
    if (lockAge > 30000) {
      transactionLock.breakLock;
      continue;
    }
    if (Date.now() >= deadline) {
      throw new Error("another ego-browser process is using the clipboard");
    }
    $.NSThread.sleepForTimeInterval(0.02);
  }
}

function emit(message) {
  const line = $(JSON.stringify(message) + "\n").dataUsingEncoding($.NSUTF8StringEncoding);
  $.NSFileHandle.fileHandleWithStandardOutput.writeData(line);
}

function snapshotPasteboard() {
  const snapshot = [];
  const sourceItems = pasteboard.pasteboardItems;
  for (let itemIndex = 0; itemIndex < Number(sourceItems.count); itemIndex += 1) {
    const sourceItem = sourceItems.objectAtIndex(itemIndex);
    const values = [];
    const types = sourceItem.types;
    for (let typeIndex = 0; typeIndex < Number(types.count); typeIndex += 1) {
      const type = types.objectAtIndex(typeIndex);
      const data = sourceItem.dataForType(type);
      if (data) values.push({ type, data });
    }
    snapshot.push(values);
  }
  return snapshot;
}

function restorePasteboard(snapshot) {
  pasteboard.clearContents;
  if (snapshot.length === 0) return;
  const restoredItems = [];
  for (const values of snapshot) {
    const item = $.NSPasteboardItem.alloc.init;
    for (const value of values) item.setDataForType(value.data, value.type);
    restoredItems.push(item);
  }
  if (!pasteboard.writeObjects($(restoredItems))) {
    throw new Error("NSPasteboard rejected the saved clipboard items");
  }
}

const input = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
const serialized = ObjC.unwrap(
  $.NSString.alloc.initWithDataEncoding(input, $.NSUTF8StringEncoding)
);
const parsed = JSON.parse(serialized);
const content = typeof parsed === "string" ? { text: parsed } : parsed;
acquireTransactionLock();
const saved = snapshotPasteboard();

try {
  pasteboard.clearContents;
  if (!pasteboard.setStringForType($(content.text), $.NSPasteboardTypeString)) {
    throw new Error("NSPasteboard rejected the temporary text");
  }
  if (
    content.html !== undefined &&
    !pasteboard.setStringForType($(content.html), $.NSPasteboardTypeHTML)
  ) {
    throw new Error("NSPasteboard rejected the temporary HTML");
  }
} catch (error) {
  try { restorePasteboard(saved); } catch (_) {}
  emit({ state: "error", message: String(error.message || error) });
  transactionLock.unlock;
  throw error;
}

const temporaryChangeCount = Number(pasteboard.changeCount);
emit({ state: "ready" });

const restoreSignal = $.NSFileHandle.alloc.initWithFileDescriptorCloseOnDealloc(3, false);
restoreSignal.readDataOfLength(1);

try {
  try {
    if (Number(pasteboard.changeCount) !== temporaryChangeCount) {
      emit({ state: "changed" });
    } else {
      restorePasteboard(saved);
      emit({ state: "restored" });
    }
  } catch (error) {
    emit({ state: "error", message: String(error.message || error) });
    throw error;
  }
} finally {
  transactionLock.unlock;
}
`;
const WIN32_CLIPBOARD_HOST = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Windows.Forms

$utf8 = [System.Text.UTF8Encoding]::new($false)
$stdin = [System.IO.StreamReader]::new([Console]::OpenStandardInput(), $utf8)
$stdout = [System.IO.StreamWriter]::new([Console]::OpenStandardOutput(), $utf8)
$stdout.AutoFlush = $true

function Send-HostMessage($message) {
  $stdout.WriteLine((ConvertTo-Json -InputObject $message -Compress))
}

# GetClipboardSequenceNumber plays the role of NSPasteboard.changeCount.
# Reflection.Emit binds it without Add-Type, which would spawn the C# compiler.
$nativeAssembly = [AppDomain]::CurrentDomain.DefineDynamicAssembly(
  [System.Reflection.AssemblyName]::new('EgoBrowserClipboard'),
  [System.Reflection.Emit.AssemblyBuilderAccess]::Run)
$nativeBuilder = $nativeAssembly.DefineDynamicModule('EgoBrowserClipboard').DefineType(
  'EgoBrowserClipboardNative', 'Public, Class')
$sequenceMethod = $nativeBuilder.DefinePInvokeMethod(
  'GetClipboardSequenceNumber',
  'user32.dll',
  [System.Reflection.MethodAttributes]'Public, Static, PinvokeImpl',
  [System.Reflection.CallingConventions]::Standard,
  [UInt32],
  [Type[]]@(),
  [System.Runtime.InteropServices.CallingConvention]::Winapi,
  [System.Runtime.InteropServices.CharSet]::Auto)
$sequenceMethod.SetImplementationFlags([System.Reflection.MethodImplAttributes]::PreserveSig)
$native = $nativeBuilder.CreateType()

# Returns $null for an empty clipboard. Formats that cannot be read are
# skipped, so the restore is best effort for exotic or delayed-render data.
function Save-Clipboard {
  $source = [System.Windows.Forms.Clipboard]::GetDataObject()
  if ($null -eq $source) { return $null }
  $saved = [System.Windows.Forms.DataObject]::new()
  $savedAny = $false
  foreach ($format in $source.GetFormats($false)) {
    try { $data = $source.GetData($format, $false) } catch { continue }
    if ($null -ne $data) {
      $saved.SetData($format, $false, $data)
      $savedAny = $true
    }
  }
  if ($savedAny) { return $saved }
  return $null
}

function Restore-Clipboard($saved) {
  if ($null -ne $saved) {
    [System.Windows.Forms.Clipboard]::SetDataObject($saved, $true, 10, 100)
    return
  }
  for ($attempt = 1; ; $attempt += 1) {
    try {
      [System.Windows.Forms.Clipboard]::Clear()
      return
    } catch {
      if ($attempt -ge 10) { throw }
      Start-Sleep -Milliseconds 100
    }
  }
}

$mutex = [System.Threading.Mutex]::new($false, 'Local\ego-browser-clipboard')
$locked = $false
$exitCode = 0
try {
  $text = $utf8.GetString([Convert]::FromBase64String($stdin.ReadLine()))
  $htmlLine = $stdin.ReadLine()

  try {
    $locked = $mutex.WaitOne(5000)
  } catch [System.Threading.AbandonedMutexException] {
    $locked = $true
  }
  if (-not $locked) { throw 'another ego-browser process is using the clipboard' }

  $saved = Save-Clipboard
  try {
    $temporary = [System.Windows.Forms.DataObject]::new()
    $temporary.SetData([System.Windows.Forms.DataFormats]::UnicodeText, $false, $text)
    if ($htmlLine) {
      $html = [System.IO.MemoryStream]::new([Convert]::FromBase64String($htmlLine))
      $temporary.SetData([System.Windows.Forms.DataFormats]::Html, $false, $html)
    }
    # copy=$true flushes every format now, so the paste never depends on this
    # process pumping delayed-render messages while it waits on stdin.
    [System.Windows.Forms.Clipboard]::SetDataObject($temporary, $true, 10, 100)
  } catch {
    try { Restore-Clipboard $saved } catch {}
    throw
  }

  $temporarySequence = $native::GetClipboardSequenceNumber()
  Send-HostMessage @{ state = 'ready' }
  [void]$stdin.ReadLine()

  if ($native::GetClipboardSequenceNumber() -ne $temporarySequence) {
    Send-HostMessage @{ state = 'changed' }
  } else {
    Restore-Clipboard $saved
    Send-HostMessage @{ state = 'restored' }
  }
} catch {
  Send-HostMessage @{ state = 'error'; message = [string]$_.Exception.Message }
  $exitCode = 1
} finally {
  if ($locked) { $mutex.ReleaseMutex() }
  $mutex.Dispose()
}
exit $exitCode
`;
const WIN32_CLIPBOARD_HOST_COMMAND = Buffer.from(
  WIN32_CLIPBOARD_HOST,
  "utf16le"
).toString("base64");
const __testing = {
  beginNativeClipboardTransaction,
  beginWin32ClipboardTransaction,
  windowsHtmlClipboardFormat,
  WIN32_CLIPBOARD_HOST
};
export {
  ClipboardRestoreError,
  __testing,
  beginLinuxClipboardTransaction,
  withTemporaryClipboardContent,
  withTemporaryClipboardText
};
