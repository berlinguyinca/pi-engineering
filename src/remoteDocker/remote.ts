/** ssh/scp transport to the cluster head node. */
import { spawn } from "node:child_process";

export interface SshResult {
  code: number | null;
  stdout: Buffer;
  stderr: string;
}

const SSH_OPTS = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=20", "-o", "ServerAliveInterval=15"];

function collect(cmd: string, args: string[], timeoutMs: number): Promise<SshResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    let err = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d: Buffer) => {
      err += d.toString();
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(out), stderr: err });
    });
  });
}

/** Run a shell command on the head node (the command string is interpreted by the remote shell). */
export function ssh(host: string, command: string, timeoutMs = 60_000): Promise<SshResult> {
  return collect("ssh", [...SSH_OPTS, host, command], timeoutMs);
}

export async function sshOk(host: string, command: string, timeoutMs = 60_000): Promise<string> {
  const r = await ssh(host, command, timeoutMs);
  if (r.code !== 0) {
    throw new Error(`ssh ${host} failed (exit ${r.code}): ${r.stderr.trim() || r.stdout.toString().trim()}`);
  }
  return r.stdout.toString();
}

export async function scpTo(host: string, files: string[], remoteDir: string, timeoutMs = 600_000): Promise<void> {
  const r = await collect("scp", ["-q", ...SSH_OPTS, ...files, `${host}:${remoteDir}/`], timeoutMs);
  if (r.code !== 0) throw new Error(`scp to ${host}:${remoteDir} failed (exit ${r.code}): ${r.stderr.trim()}`);
}

export interface RemoteIdentity {
  user: string;
  home: string;
}

/** Expand `{user}` and a leading `~/` against the remote account. */
export function expandRemotePath(path: string, who: RemoteIdentity): string {
  const p = path.replaceAll("{user}", who.user);
  return p.startsWith("~/") ? `${who.home}/${p.slice(2)}` : p;
}
