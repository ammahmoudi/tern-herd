import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseSession, readTranscript, sessionRoots } from "../plugins/herd/omp-session.mjs";

const header = { type: "session", version: 3, id: "fixture-session", cwd: "/home/alex/code/shop" };
const message = (id, parentId, text, role = "assistant") => ({
  type: "message", id, parentId, message: { role, content: [{ type: "text", text }] },
});
const journal = (...entries) => [header, ...entries].map(entry => JSON.stringify(entry)).join("\n") + "\n";

test("follows the active branch instead of mixing conversations", () => {
  const parsed = parseSession(journal(
    message("a", null, "Prompt", "user"), message("b", "a", "Old branch"),
    message("c", "a", "Current branch"),
    { type: "model_usage", id: "d", parentId: "b", activeLeafId: "c" },
  ));
  assert.deepEqual(parsed.messages.map(entry => entry.parts[0].text), ["Prompt", "Current branch"]);
});

test("handles cleared active leaves and missing-leaf fallback", () => {
  assert.equal(parseSession(journal(message("a", null, "A"),
    { type: "model_usage", id: "b", parentId: "a", activeLeafId: null })).messages.length, 0);
  assert.equal(parseSession(journal(message("a", null, "A"),
    { type: "model_usage", id: "b", parentId: "a", activeLeafId: "gone" })).messages.length, 1);
});

test("ignores an incomplete final append but rejects corrupt complete records", () => {
  const parsed = parseSession(journal(message("a", null, "Saved")) + '{"type":"message"');
  assert.equal(parsed.partial, true);
  assert.equal(parsed.messages.length, 1);
  assert.throws(() => parseSession(journal() + "{bad}\n"), /Invalid JSONL/);
});

test("supports padded title records and version-one linear journals", () => {
  const text = JSON.stringify({ type: "title", v: 1, title: "Native chat", pad: "   " }) + "\n"
    + journal(message("a", null, "Hello"));
  assert.equal(parseSession(text).title, "Native chat");
  assert.equal(parseSession(JSON.stringify({ type: "session", id: "old" }) + "\n"
    + JSON.stringify({ type: "message", message: { role: "user", content: "Legacy" } })).messages[0].parts[0].text, "Legacy");
});

test("rejects duplicate IDs, missing parents, cycles, and unsupported versions", () => {
  assert.throws(() => parseSession(journal(message("a", null, "A"), message("a", null, "B"))), /duplicate/);
  assert.throws(() => parseSession(journal(message("a", "missing", "A"))), /Missing parent/);
  assert.throws(() => parseSession(journal(message("a", "b", "A"), message("b", "a", "B"))), /Cycle/);
  assert.throws(() => parseSession(JSON.stringify({ ...header, version: 4 })), /Unsupported/);
});

test("projects tool calls, results and thinking without exposing image/signature payloads", () => {
  const parsed = parseSession(journal({
    type: "message", id: "a", parentId: null, message: { role: "assistant", content: [
      { type: "thinking", thinking: "Checking", thinkingSignature: "private-signature" },
      { type: "toolCall", id: "call", name: "read", arguments: { path: "src/cart.ts" } },
      { type: "image", data: "private-image" },
      { type: "redactedThinking", data: "encrypted-reasoning" },
    ] },
  }, { type: "message", id: "b", parentId: "a", message: {
    role: "toolResult", toolCallId: "call", toolName: "read", isError: false, content: "Saved result",
  } }));
  assert.equal(parsed.messages[0].parts[1].callId, "call");
  assert.equal(parsed.messages[1].callId, "call");
  assert.doesNotMatch(JSON.stringify(parsed), /private-signature|private-image|encrypted-reasoning/);
});

test("bounds visible message count", () => {
  const entries = Array.from({ length: 100 }, (_, index) => message(String(index), index ? String(index - 1) : null, "Message"));
  const result = parseSession(journal(...entries));
  assert.equal(result.messages.length, 80);
  assert.equal(result.hidden, 20);
});

test("discovers by exact identity, never by newest file or working directory", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "herd-omp-fixture-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, "shop");
  fs.mkdirSync(project);
  const filename = path.join(project, "fixture_fixture-session.jsonl");
  fs.writeFileSync(filename, journal(message("a", null, "Exact")));
  fs.writeFileSync(path.join(project, "newest_other-session.jsonl"), journal(message("a", null, "Wrong")));
  const terminal = { address: "t91", labels: { "agent.app": "omp", "agent.session": "fixture-session" } };
  const result = readTranscript({ terminal }, {}, [root]);
  assert.equal(result.file, filename);
  assert.equal(result.verified, true);
  assert.throws(() => readTranscript({ terminal: { ...terminal, address: "build-box/t91" } }, {}, [root]), /local/);
  assert.throws(() => readTranscript({ terminal: { address: "t91", labels: { "agent.app": "omp" } } }, {}, [root]), /no OMP session ID/);
  fs.mkdirSync(path.join(root, "copy"));
  fs.copyFileSync(filename, path.join(root, "copy", path.basename(filename)));
  assert.throws(() => readTranscript({ terminal }, {}, [root]), /Multiple/);
});

test("explicit paths still verify known IDs and reject symlinks/nonregular files", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "herd-omp-fixture-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const filename = path.join(root, "session.jsonl");
  fs.writeFileSync(filename, journal(message("a", null, "Read-only")));
  const before = fs.readFileSync(filename);
  const terminal = { address: "t91", labels: { "agent.app": "omp" } };
  assert.equal(readTranscript({ terminal, file: filename }).verified, false);
  assert.deepEqual(fs.readFileSync(filename), before);
  assert.throws(() => readTranscript({ terminal: { ...terminal, labels: { ...terminal.labels, "agent.session": "another" } }, file: filename }), /does not match/);
  assert.throws(() => readTranscript({ terminal, file: root }), /regular file|EISDIR/);
  if (process.platform !== "win32") {
    const link = path.join(root, "link.jsonl");
    fs.symlinkSync(filename, link);
    assert.throws(() => readTranscript({ terminal, file: link }), /symlink/);
  }
});

test("honors configured session roots", () => {
  assert.deepEqual(sessionRoots({ PI_CODING_AGENT_SESSION_DIR: "/custom" }, "/home/alex"), ["/custom"]);
  assert.deepEqual(sessionRoots({ PI_CODING_AGENT_DIR: "/profile" }, "/home/alex"), [path.join("/profile", "sessions")]);
});

test("discovers an unlabeled foreground process's open Linux journal without guessing", { skip: process.platform !== "linux" }, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "herd-pid-journal-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "active.jsonl");
  fs.writeFileSync(file, journal(message("a", null, "Running")));
  const fd = fs.openSync(file, "r");
  t.after(() => fs.closeSync(fd));
  const terminal = { address: "t91", foreground: { name: "omp", pid: process.pid } };
  const result = readTranscript({ terminal }, {}, [root]);
  assert.equal(result.file, file);
  assert.equal(result.verified, true);
  const second = path.join(root, "other.jsonl");
  fs.copyFileSync(file, second);
  const other = fs.openSync(second, "r");
  t.after(() => fs.closeSync(other));
  assert.throws(() => readTranscript({ terminal }, {}, [root]), /no OMP session ID/);
});
