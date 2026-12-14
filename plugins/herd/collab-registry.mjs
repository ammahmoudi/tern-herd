import fs from "node:fs/promises";
import { constants } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

// OMP Collab registry v1, documented in upstream docs/collab.md. Unlike
// invoking the full OMP CLI for each lookup, this only contacts the selected PID.
function owned(stat) {
  return stat.uid === process.getuid() && (stat.mode & 0o077) === 0;
}

async function registryDirectory(pid) {
  let home = os.homedir();
  let config = process.env.PI_CONFIG_DIR || ".omp";
  if (process.platform === "linux") {
    // Login shells can reset HOME. Resolve the host's config, not the guest's.
    // Retain only the two routing fields; never emit or persist its environment.
    try {
      const entries = (await fs.readFile(`/proc/${pid}/environ`, "utf8")).split("\0");
      const targetHome = entries.find(entry => entry.startsWith("HOME="))?.slice(5);
      if (targetHome && path.isAbsolute(targetHome)) {
        home = targetHome;
        config = entries.find(entry => entry.startsWith("PI_CONFIG_DIR="))?.slice(14) || ".omp";
      }
    } catch (error) {
      if (!["EACCES", "ENOENT", "EPERM"].includes(error.code)) throw error;
    }
  }
  return path.join(home, config, "run/collab-hosts");
}

export async function publication(pid, directory) {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("Missing OMP foreground PID.");
  directory ??= await registryDirectory(pid);
  let stat;
  try { stat = await fs.lstat(directory); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
  if (!stat.isDirectory() || !owned(stat)) throw new Error("OMP registry is not a private user directory.");
  const found = [];
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    let file;
    try {
      file = await fs.open(path.join(directory, entry.name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const metaStat = await file.stat();
      if (!metaStat.isFile() || !owned(metaStat) || metaStat.size > 8192) continue;
      const buffer = Buffer.alloc(8193);
      const { bytesRead } = await file.read(buffer);
      if (bytesRead > 8192) continue;
      const meta = JSON.parse(buffer.toString("utf8", 0, bytesRead));
      if (meta.pid !== pid || meta.version !== 1 || typeof meta.token !== "string" ||
          !meta.token || typeof meta.endpoint !== "string" || !path.isAbsolute(meta.endpoint)) continue;
      const socket = await fs.lstat(meta.endpoint);
      if (!socket.isSocket() || !owned(socket)) continue;
      found.push(meta);
    } catch (error) {
      if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
    } finally { await file?.close(); }
  }
  if (found.length > 1) throw new Error("Multiple OMP publications match; retry after the session settles.");
  return found[0];
}

export function query(meta, fields) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(meta.endpoint);
    const chunks = [];
    let length = 0;
    function fail() { socket.destroy(); reject(new Error("OMP's private Collab endpoint is unavailable or the room changed.")); }
    socket.setTimeout(10000, fail);
    socket.on("error", fail);
    socket.on("connect", () => socket.write(JSON.stringify({ v: 1, token: meta.token, ...fields }) + "\n"));
    socket.on("data", chunk => {
      length += chunk.length;
      if (length > 65536) return fail();
      chunks.push(chunk);
      if (!chunk.includes(10)) return;
      try {
        const reply = JSON.parse(Buffer.concat(chunks).toString("utf8").trim());
        if (reply.v !== 1 || !reply.ok) return fail();
        resolve(reply);
        socket.destroy();
      } catch { fail(); }
    });
    socket.on("end", fail);
  });
}
