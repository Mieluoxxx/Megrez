import { existsSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { resolveMegrezHome } from "../config.js";
import { atomicWriteUtf8 } from "../storage/atomic-text.js";

export function botDirectory(id: string): string {
  if (!id || id === "." || id === ".." || /[\\/]/.test(id)) throw new Error("Invalid bot id");
  return path.join(resolveMegrezHome(), "bots", id);
}

export function soulPath(id: string): string {
  return path.join(botDirectory(id), "SOUL.md");
}

export function readSoul(id: string): string | null {
  try {
    return readFileSync(soulPath(id), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export function writeSoul(id: string, content: string): void {
  atomicWriteUtf8(soulPath(id), content);
}

export function deleteSoul(id: string): boolean {
  let file: string;
  try {
    file = soulPath(id);
  } catch {
    return false;
  }
  if (!existsSync(file)) return false;
  rmSync(file, { force: true });
  return true;
}
