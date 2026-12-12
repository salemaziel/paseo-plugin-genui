import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/** A kept card larger than this drops its patches; still larger, it is not kept. */
export const MAX_KEPT_BYTES = 1024 * 1024;

export type KeptKind = "changes" | "commits";

function hashed(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 40);
}

/** Outside /tmp so a kept card survives a restart. */
export function keptRoot(): string {
  const stateHome = process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state");
  return path.resolve(stateHome, "paseo-genui", "kept");
}

export function keptAgentDir(agentId: string): string {
  // Hashed, so no agent id can name another folder or share one with a different id.
  return path.join(keptRoot(), hashed(agentId));
}

/** One file per card and request, so two Changes cards in one block keep separately. */
export function keptPath(agentId: string, kind: KeptKind, blockKey: string, requestKey: string): string {
  return path.join(keptAgentDir(agentId), `${hashed(`${kind}\0${blockKey}\0${requestKey}`)}.json`);
}

export async function readKept<T extends { ok: true; stored: boolean }>(
  file: string,
  kind: KeptKind,
): Promise<T | null> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (typeof parsed !== "object" || parsed === null || parsed.ok !== true) return null;
    if (typeof parsed.takenAt !== "number" || !Number.isFinite(parsed.takenAt)) return null;
    // A file from another version, or edited by hand, is ignored rather than crashing the card.
    const valid =
      kind === "changes"
        ? Array.isArray(parsed.files) &&
          Array.isArray(parsed.patches) &&
          typeof parsed.scope === "object" &&
          parsed.scope !== null
        : Array.isArray(parsed.commits);
    if (!valid) return null;
    if (kind === "changes") {
      return { ...(parsed as unknown as T), stored: true, livePatches: false };
    }
    return { ...(parsed as unknown as T), stored: true };
  } catch {
    return null;
  }
}

/**
 * Writes the view as kept. A view with patches that is too large keeps its file list only.
 * Returns the view as kept, or null when even that is too large.
 */
export async function writeKept<T extends { ok: true; stored: boolean }>(file: string, view: T): Promise<T | null> {
  let kept: T =
    "livePatches" in view
      ? ({ ...view, stored: true, livePatches: false } as T)
      : { ...view, stored: true };
  let json = JSON.stringify(kept);
  if (Buffer.byteLength(json, "utf8") > MAX_KEPT_BYTES && "patches" in kept) {
    kept = { ...kept, patches: [], livePatches: false };
    json = JSON.stringify(kept);
  }
  if (Buffer.byteLength(json, "utf8") > MAX_KEPT_BYTES) return null;
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, json, "utf8");
    await rename(temp, file);
  } catch (cause) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw cause;
  }
  return kept;
}

export async function removeKept(file: string): Promise<void> {
  await rm(file, { force: true });
}

export async function removeKeptForAgent(agentId: string): Promise<void> {
  await rm(keptAgentDir(agentId), { recursive: true, force: true });
}
