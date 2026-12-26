// Worker thread for a watch-history restore; started by watchHistoryRestore.js.
// It must not import db.js or anything that does: that would run the schema
// setup and start background timers a second time.
import { parentPort, workerData } from "node:worker_threads";
import { restoreBackupFile } from "./watchHistoryRestoreFile.js";

try {
  const result = await restoreBackupFile(workerData, {
    ready: () => new Promise((resolve) => {
      parentPort.once("message", resolve);
      parentPort.postMessage({ type: "ready" });
    }),
    committed: (value) => parentPort.postMessage({ type: "done", value }),
  });
  if (workerData.dryRun) parentPort.postMessage({ type: "done", value: result });
} catch (error) {
  parentPort.postMessage({ type: "error", message: error?.message || String(error), code: error?.code });
}
