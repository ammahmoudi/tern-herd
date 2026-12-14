import test from "node:test";
import assert from "node:assert/strict";
import { matchHost, resolveRoom } from "../plugins/herd/omp-live.mjs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { once } from "node:events";
import { publication } from "../plugins/herd/collab-registry.mjs";

const terminal = { address: "t91", state: "live", foreground: { pid: 123 }, labels: {} };
const host = { instanceId: "test-instance", pid: 123, generation: 1, sessionId: "test-session", access: "control", relayConnected: true };
const url = "http://localhost/#synthetic";
test("matches unlabeled agents by exact PID, not cwd or newest room", () => {
  assert.equal(matchHost(terminal, [{ ...host, pid: 456 }, host], "t91", 123), host);
  for (const hosts of [[], [host, host], [{ ...host, pid: 456 }]]) {
    assert.throws(() => matchHost(terminal, hosts, "t91", 123));
  }
  assert.throws(() => matchHost({ ...terminal, labels: { "agent.session": "other" } }, [host], "t91", 123));
  assert.throws(() => matchHost(terminal, [host], "t91", 456));
});

for (const access of ["control", "view"]) {
  test("opens only the published " + access + " capability", async () => {
    const query = (_, req) => {
      if (req.op === "snapshot") return { snapshot: { ...host, access } };
      assert.equal(req.access, access);
      assert.equal(req.generation, host.generation);
      return { url };
    };
    assert.equal(await resolveRoom("hc", "t91", 123, { json: () => terminal, publication: () => host, query }), url);
  });
}
test("rejects a rotated room instead of joining the replacement", async () => {
  let generation = 1;
  const query = (_, request) => {
    if (request.op === "snapshot") return { snapshot: { ...host, generation } };
    generation++;
    return { ...host, url };
  };
  await assert.rejects(resolveRoom("hc", "t91", 123, { json: () => terminal, publication: () => host, query }), /room changed/);
});

test("resolves fragmented replies over the owner-only registry socket", { skip: process.platform === "win32" }, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "herd-reg-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const endpoint = path.join(dir, "host.sock");
  const seen = [];
  const server = net.createServer(socket => {
    let data = "";
    socket.setEncoding("utf8").on("data", chunk => {
      data += chunk;
      if (!data.endsWith("\n")) return;
      const request = JSON.parse(data);
      assert.equal(request.token, "test-only");
      seen.push(request.op);
      socket.write('{"v":1,');
      setImmediate(() => socket.end(JSON.stringify(request.op === "link" ? { ok: true, url } : { ok: true, snapshot: host }).slice(1) + "\n"));
    });
  });
  server.listen(endpoint);
  await once(server, "listening");
  t.after(() => server.close());
  await fs.chmod(endpoint, 0o600);
  await fs.writeFile(path.join(dir, "host.json"), JSON.stringify({ ...host, endpoint, token: "test-only", version: 1 }), { mode: 0o600 });
  assert.equal(await resolveRoom("hc", "t91", 123, { json: () => terminal, publication: pid => publication(pid, dir) }), url);
  assert.deepEqual(seen, ["snapshot", "link", "snapshot"]);
  await fs.chmod(dir, 0o755);
  await assert.rejects(publication(123, dir), /private/);
});
