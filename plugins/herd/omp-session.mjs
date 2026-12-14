// Read-only OMP transcript projection. Never starts an agent or writes its journal.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MAX_FILE_BYTES = 16 * 1024 * 1024;
const MAX_FILES = 4000;
const MAX_TEXT = 12000;
const MAX_MESSAGES = 80;
const MAX_DISPLAY_CHARS = 256 * 1024;

function clip(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? {});
  return text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) + "\n[Display truncated]" : text;
}

function contentParts(content) {
  if (typeof content === "string") return [{ kind: "text", text: clip(content) }];
  if (!Array.isArray(content)) return [];
  return content.flatMap(block => {
    if (!block || typeof block !== "object") return [];
    if (block.type === "text") return [{ kind: "text", text: clip(block.text ?? "") }];
    if (block.type === "thinking") return [{ kind: "thinking", text: clip(block.thinking ?? "") }];
    if (block.type === "redactedThinking") return [{ kind: "notice", text: "Redacted thinking" }];
    if (block.type === "image") return [{ kind: "notice", text: "Image attachment (open in the terminal)" }];
    if (block.type === "toolCall") return [{
      kind: "tool", name: String(block.name ?? "Tool"), callId: String(block.id ?? ""),
      text: clip(block.arguments),
    }];
    return [{ kind: "notice", text: "Unsupported content: " + String(block.type ?? "unknown") }];
  });
}

export function parseSession(text, expectedId) {
  const lines = text.split("\n");
  const records = [];
  let partial = false;
  for (let index = 0; index < lines.length; index++) {
    if (!lines[index].trim()) continue;
    try {
      const record = JSON.parse(lines[index]);
      if (!record || typeof record !== "object" || Array.isArray(record)) {
        throw new Error("Expected an object");
      }
      records.push(record);
    } catch {
      if (index === lines.length - 1 && !text.endsWith("\n")) {
        partial = true;
        break;
      }
      throw new Error("Invalid JSONL record on line " + (index + 1));
    }
  }
  const titleRecord = records[0]?.type === "title" ? records.shift() : undefined;
  if (titleRecord && titleRecord.v !== 1) throw new Error("Unsupported title record version");
  const header = records.shift();
  if (header?.type !== "session" || typeof header.id !== "string" || !header.id) {
    throw new Error("Not an OMP session file");
  }
  if (expectedId && header.id !== expectedId) throw new Error("Transcript does not match hc's OMP session ID");
  const version = header.version ?? 1;
  if (![1, 2, 3].includes(version)) throw new Error("Unsupported OMP session format: " + version);
  let branch = records;
  if (version >= 2 && records.length) {
    const entries = new Map();
    for (const entry of records) {
      if (typeof entry.id !== "string" || !entry.id || entries.has(entry.id)) {
        throw new Error("Missing or duplicate entry ID");
      }
      if (entry.parentId !== null && typeof entry.parentId !== "string") {
        throw new Error("Invalid entry parent");
      }
      entries.set(entry.id, entry);
    }
    // Validate the entire graph, not only the active branch.
    const checked = new Set();
    for (const entry of records) {
      const visiting = new Set();
      let cursor = entry;
      while (cursor && !checked.has(cursor.id)) {
        if (visiting.has(cursor.id)) throw new Error("Cycle in OMP session");
        visiting.add(cursor.id);
        if (cursor.parentId !== null && !entries.has(cursor.parentId)) {
          throw new Error("Missing parent in OMP session");
        }
        cursor = entries.get(cursor.parentId);
      }
      for (const id of visiting) checked.add(id);
    }
    const last = records.at(-1);
    let leaf = last;
    if (Object.hasOwn(last, "activeLeafId")) {
      leaf = last.activeLeafId === null ? undefined : entries.get(last.activeLeafId);
      if (last.activeLeafId !== null && !leaf) {
        leaf = records.findLast(entry => !Object.hasOwn(entry, "activeLeafId"));
      }
    }
    branch = [];
    for (let cursor = leaf; cursor; cursor = entries.get(cursor.parentId)) branch.push(cursor);
    branch.reverse();
  }
  const messages = [];
  for (const [index, entry] of branch.entries()) {
    if (entry.type === "reset_boundary") {
      messages.push({ id: entry.id ?? String(index), role: "notice", parts: [{ kind: "text", text: "Conversation cleared" }] });
      continue;
    }
    if (entry.type === "compaction" || entry.type === "branch_summary") {
      messages.push({ id: entry.id ?? String(index), role: "summary", parts: [{ kind: "text", text: clip(entry.summary ?? "") }] });
      continue;
    }
    if (entry.type !== "message") continue;
    const message = entry.message;
    if (!message || !["user", "assistant", "toolResult"].includes(message.role)) continue;
    messages.push({
      id: entry.id ?? String(index), role: message.role,
      model: typeof message.model === "string" ? message.model : undefined,
      toolName: typeof message.toolName === "string" ? message.toolName : undefined,
      callId: typeof message.toolCallId === "string" ? message.toolCallId : undefined,
      error: message.isError === true,
      parts: contentParts(message.content),
    });
  }
  const visible = messages.slice(-MAX_MESSAGES);
  let budget = MAX_DISPLAY_CHARS;
  for (const message of [...visible].reverse()) {
    message.parts = message.parts.slice(0, 24);
    for (const part of message.parts) {
      if (part.text.length > budget) part.text = part.text.slice(0, budget) + "\n[Display budget reached]";
      budget = Math.max(0, budget - part.text.length);
    }
  }
  const title = typeof titleRecord?.title === "string" ? titleRecord.title
    : typeof header.title === "string" ? header.title : "OMP conversation";
  return {
    sessionId: header.id, title: clip(title),
    messages: visible, hidden: Math.max(0, messages.length - MAX_MESSAGES), partial,
  };
}

function readRegularFile(filename) {
  // Nonblocking open prevents FIFOs from hanging; reject symlinks before and on open.
  if (fs.lstatSync(filename).isSymbolicLink()) throw new Error("Transcript must not be a symlink");
  const descriptor = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile()) throw new Error("Transcript must be a regular file");
    if (stat.size > MAX_FILE_BYTES) throw new Error("Transcript exceeds the 16 MiB viewer limit");
    const bytes = Buffer.alloc(Math.min(stat.size + 1, MAX_FILE_BYTES + 1));
    let count = 0;
    while (count < bytes.length) {
      const amount = fs.readSync(descriptor, bytes, count, bytes.length - count, null);
      if (!amount) break;
      count += amount;
    }
    if (count > MAX_FILE_BYTES) throw new Error("Transcript exceeds the 16 MiB viewer limit");
    return bytes.subarray(0, count).toString("utf8");
  } finally {
    fs.closeSync(descriptor);
  }
}

export function sessionRoots(env = process.env, home = os.homedir()) {
  if (env.PI_CODING_AGENT_SESSION_DIR) return [env.PI_CODING_AGENT_SESSION_DIR];
  if (env.PI_CODING_AGENT_DIR) return [path.join(env.PI_CODING_AGENT_DIR, "sessions")];
  if (env.PI_CONFIG_DIR) return [path.join(home, env.PI_CONFIG_DIR, "agent", "sessions")];
  return [...new Set([
    path.join(home, ".omp", "agent", "sessions"),
    path.join(env.XDG_DATA_HOME || path.join(home, ".local", "share"), "omp", "sessions"),
  ])];
}

// Some hc releases identify OMP by foreground PID but do not publish a
// session label. Only follow a single journal actually open by that OMP.
function foregroundJournal(foreground, roots) {
  if (process.platform !== "linux" || foreground?.name !== "omp" ||
      !Number.isSafeInteger(foreground.pid) || foreground.pid <= 0) return undefined;
  const directory = `/proc/${foreground.pid}/fd`;
  let descriptors;
  try { descriptors = fs.readdirSync(directory); } catch { return undefined; }
  const matches = new Set();
  for (const fd of descriptors) {
    let filename;
    try { filename = fs.readlinkSync(path.join(directory, fd)); } catch { continue; }
    if (filename.endsWith(".jsonl") && roots.some(root => {
      const relative = path.relative(path.resolve(root), filename);
      return relative && !relative.startsWith("..") && !path.isAbsolute(relative);
    })) matches.add(filename);
  }
  return matches.size === 1 ? [...matches][0] : undefined;
}

export function readTranscript(options, env = process.env, roots = sessionRoots(env)) {
  const terminal = options.terminal;
  if (!terminal || typeof terminal !== "object") throw new Error("Missing hc terminal details");
  if (typeof terminal.address !== "string" || terminal.address.includes("/")) {
    throw new Error("Native transcripts require a local hc terminal on this Tern host");
  }
  const agent = terminal.labels?.["agent.app"] ?? terminal.status?.app ?? terminal.foreground?.name;
  if (agent !== "omp") throw new Error("The selected terminal is no longer an OMP agent");
  const sessionId = terminal.labels?.["agent.session"];
  const expectedId = typeof sessionId === "string" && sessionId ? sessionId : undefined;
  if (!expectedId) {
    const journal = foregroundJournal(terminal.foreground, roots);
    if (journal && (!options.file || options.file === journal)) {
      return { ...parseSession(readRegularFile(journal)), file: journal, verified: true };
    }
  }
  if (options.file) {
    if (typeof options.file !== "string" || !path.isAbsolute(options.file)) {
      throw new Error("Choose an absolute transcript path on this Tern host");
    }
    const result = parseSession(readRegularFile(options.file), expectedId);
    return { ...result, file: options.file, verified: !!expectedId };
  }
  if (!expectedId) throw new Error("hc has no OMP session ID. Choose the exact transcript file below.");
  if (expectedId.includes("/") || expectedId.includes("\\")) throw new Error("Invalid OMP session ID");
  const matches = [];
  let scanned = 0;
  const scan = (directory, depth) => {
    let entries;
    try { entries = fs.readdirSync(directory, { withFileTypes: true }); }
    catch (error) {
      if (error.code === "ENOENT") return;
      throw error;
    }
    for (const entry of entries) {
      if (++scanned > MAX_FILES) throw new Error("Session search limit reached. Choose the exact file below.");
      const filename = path.join(directory, entry.name);
      if (entry.isDirectory() && depth > 0) scan(filename, depth - 1);
      if (entry.isFile() && entry.name.endsWith("_" + expectedId + ".jsonl")) matches.push(filename);
    }
  };
  for (const root of roots) scan(root, 1);
  if (matches.length !== 1) {
    throw new Error(matches.length ? "Multiple transcripts match this session. Choose the exact file below."
      : "OMP transcript not found. For custom directories or profiles, choose the exact file below.");
  }
  return { ...parseSession(readRegularFile(matches[0]), expectedId), file: matches[0], verified: true };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const input = fs.readFileSync(0, "utf8");
    if (input.length > 1024 * 1024) throw new Error("hc details exceed the input limit");
    console.log(JSON.stringify(readTranscript(JSON.parse(input))));
  } catch (error) {
    console.log(JSON.stringify({ error: error.message }));
    process.exitCode = 1;
  }
}
