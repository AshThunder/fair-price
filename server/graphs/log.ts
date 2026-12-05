import { randomUUID } from "node:crypto";
import { getStore } from "../store.js";
import type { GraphRunLog } from "./types.js";

export async function persistRun(log: GraphRunLog): Promise<void> {
  try {
    const store = await getStore();
    await store.addGraphRun(log);
  } catch {
    // A check still returns if the log cannot be stored.
  }
}

export function newRunId(): string {
  return `run-${randomUUID()}`;
}
