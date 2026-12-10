import { requireOptionalNativeModule, type NativeModule } from "expo";
import type { RecoverableDownloadPlan } from "./download-ledger";
export type TransferState = { state: "queued" | "preparing" | "running" | "done" | "paused" | "waiting" | "error"; progress: number; message: string; active: boolean; hasPlan: boolean; scheduled?: boolean; currentChapter?: string; chapterProgress?: number; completedChapters?: number; totalChapters?: number };
export type NativeChapter = { id: string; marker: string; files: {url: string; target: string; original: string; agent: string; referer: string; hash?: string}[]; text?: string; textTarget?: string };
declare class Transfers extends NativeModule {
  states(id: string | null): string;
  statesFor?: (ids: string) => string;
  recoverablePlans?: () => string;
  restoreScheduled?: (ids: string) => Promise<void>;
  validPanel?: (uri: string) => boolean;
  patchQueue?: (patch: string) => boolean;
  serviceRunning(): boolean;
  setNetworkPolicy(wifiOnly: boolean): void;
  syncQueue(jobs: string): void;
  queueSummary(): string;
  begin(id: string, title: string): Promise<void>;
  enqueue(plan: string): Promise<void>;
  resume(id: string): Promise<void>;
  pause(id: string): Promise<void>;
  endPreparation(id: string): Promise<void>;
  readerProgress?: (id: string, title: string, message: string, progress: number, finished: boolean) => Promise<void>;
  discard(id: string): Promise<void>;
}
export const backgroundTransfers = requireOptionalNativeModule<Transfers>("NightShelfBackgroundDownloads");
export function queueSummary(jobs: { progress: number; reader?: boolean }[]): { total: number; completed: number; progress: number } {
  try { const value = JSON.parse(!jobs.some(job => job.reader) ? backgroundTransfers?.queueSummary() || "{}" : "{}"); if (value.total > 0) return value; } catch {}
  return { total: jobs.length, completed: 0, progress: jobs.length ? jobs.reduce((sum, job) => sum + Math.max(0, Math.min(1, job.progress || 0)), 0) / jobs.length : 0 };
}
export function transferStates(id?: string): Record<string, TransferState> { try { return JSON.parse(backgroundTransfers?.states(id || null) || "{}"); } catch { return {}; } }
export function transferStatesFor(ids: string[]): Record<string, TransferState> {
  if (!ids.length) return {};
  try {
    if (backgroundTransfers?.statesFor) return JSON.parse(backgroundTransfers.statesFor(JSON.stringify(ids)));
    return Object.assign({}, ...ids.map(id => transferStates(id)));
  } catch { return {}; }
}
export function recoverableTransferPlans(): RecoverableDownloadPlan[] {
  try { return JSON.parse(backgroundTransfers?.recoverablePlans?.() || "[]"); } catch { return []; }
}
export class DownloadPaused extends Error { name = "DownloadPaused"; }
export async function stopTransfer(id: string, discard = false): Promise<void> {
  if (!backgroundTransfers) return;
  const value = transferStates(id)[id];
  if (value && (value.active || value.hasPlan || value.state === "queued")) {
    const deadline = Date.now() + 30_000;
    const failure = () => new Error("Android is still closing this download. Your files were kept. Try again shortly.");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([backgroundTransfers.pause(id), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(failure()), 30_000); })]);
      while (transferStates(id)[id]?.active) {
        if (Date.now() >= deadline) throw failure();
        await new Promise(resolve => setTimeout(resolve, 150));
      }
    } finally { clearTimeout(timer); }
  }
  if (discard) await backgroundTransfers.discard(id);
}
