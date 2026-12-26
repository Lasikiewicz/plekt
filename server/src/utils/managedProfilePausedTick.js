// The scheduler tick for a user whose syncing is paused: backups and local upkeep only. Nothing here talks to a media
// server or tracker. Work that rewrites history identities also waits, because the import is reading those rows.
import { runScheduledPlektBackup } from "./plektBackups.js";
import { runScheduledRemoteWatchBackup, runScheduledWatchBackup } from "./watchHistoryBackups.js";

export async function runPausedMoveTick(runWithTimeBudget) {
  await runWithTimeBudget("Scheduled watch-history backup", () => runScheduledWatchBackup(), 30_000);
  await runWithTimeBudget("Scheduled remote watch-history backup", () => runScheduledRemoteWatchBackup(), 60_000);
  await runWithTimeBudget("Scheduled Plekt backup", () => runScheduledPlektBackup(), 30_000);
  return { skipped: true, reason: "managed-move-paused" };
}
