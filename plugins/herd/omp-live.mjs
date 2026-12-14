// This launcher runs in a Tern PTY on the same host as hc. The join URL never
// travels through the plugin mailbox, shell history, or a persisted Tern launch.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { publication, query } from "./collab-registry.mjs";

function commandJson(program, args) {
  const result = spawnSync(program, args, { encoding: "utf8", timeout: 10000, maxBuffer: 8 * 1024 * 1024 });
  if (result.error || result.status !== 0) {
    // stderr (particularly from link resolution) can contain a bearer URL.
    throw new Error(program === "omp" ? "OMP Collab is unavailable. Check omp collab list on this host."
      : "Could not read the selected hc terminal.");
  }
  try { return JSON.parse(result.stdout); }
  catch { throw new Error("The host CLI returned an invalid response."); }
}

export function matchHost(terminal, hosts, address, pid) {
  if (!/^t[0-9a-z]+$/i.test(address) || !Number.isSafeInteger(pid) || pid <= 0 ||
      terminal?.address !== address || terminal.state !== "live" || terminal.foreground?.pid !== pid) {
    throw new Error("The selected foreground process changed. Reopen Live OMP from Herd.");
  }
  const id = terminal.labels?.["agent.session"];
  const candidates = hosts.filter(host => host?.pid === pid && (!id || id === host.sessionId));
  if (!candidates.length) {
    throw new Error("No matching shared OMP session. In the original OMP terminal run /collab (interactive) or /collab view (read-only), then reopen Live OMP.");
  }
  const host = candidates[0];
  if (candidates.length !== 1 || typeof host.instanceId !== "string" || !/^[\w-]+$/.test(host.instanceId) ||
      !Number.isSafeInteger(host.generation) || !host.sessionId || !["view", "control"].includes(host.access)) {
    throw new Error("Cannot identify one published OMP room. Reopen Live OMP after the session settles.");
  }
  if (host.relayConnected === false) throw new Error("OMP's Collab relay is disconnected. Reconnect the host first.");
  return host;
}

// On Windows let OMP handle named pipes and ACLs; on POSIX use its private
// registry directly so discovery doesn't launch additional OMP processes.
async function roomSource(pid, omp, json, services) {
  if (process.platform === "win32" && !services.publication) {
    return {
      hosts: () => json(omp, ["collab", "list", "--json"]).hosts,
      link: host => {
        const flags = host.access === "view" ? ["--view"] : [];
        const link = json(omp, ["collab", "link", host.instanceId, "--json", ...flags]);
        if (link.instanceId !== host.instanceId || link.generation !== host.generation || link.access !== host.access) {
          throw new Error("The shared session changed. Reopen Live OMP.");
        }
        return link.url;
      },
    };
  }
  const meta = await (services.publication ?? publication)(pid);
  const request = services.query ?? query;
  return {
    hosts: async () => {
      if (!meta) return [];
      const { snapshot } = await request(meta, { op: "snapshot" });
      if (snapshot?.instanceId !== meta.instanceId) throw new Error("OMP publication identity changed.");
      return [snapshot];
    },
    link: async host => (await request(meta, { op: "link", generation: host.generation, access: host.access })).url,
  };
}

export async function resolveRoom(hc, address, pid, services = {}) {
  const json = services.json ?? commandJson;
  const source = await roomSource(pid, services.omp ?? "omp", json, services);
  const readHost = async () => matchHost(json(hc, ["get", address, "--json"]), await source.hosts(), address, pid);
  const host = await readHost();
  const url = await source.link(host);
  const current = await readHost();
  if (current.instanceId !== host.instanceId || current.generation !== host.generation ||
      current.sessionId !== host.sessionId || current.access !== host.access ||
      typeof url !== "string" || !/^https?:\/\//.test(url)) {
    throw new Error("The room changed while connecting. Reopen Live OMP.");
  }
  return url;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [hc, address, pid, omp = "omp"] = process.argv.slice(2);
    const url = await resolveRoom(hc, address, Number(pid), { omp });
    // The guest, not a second model runner, owns this terminal. All writing and
    // permission decisions are enforced by the actual host's Collab protocol.
    const guest = spawnSync(omp, ["join", url], {
      stdio: "inherit", env: { ...process.env, OMP_SKIP_SETUP: "1" },
    });
    process.exitCode = guest.status ?? 1;
    if (guest.error) console.error("Could not start the OMP guest.");
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
