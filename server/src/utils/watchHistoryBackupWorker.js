// Worker thread for writing a watch-history backup; started by
// watchHistoryBackups.js. Like the restore worker it must not import db.js.
import { parentPort, workerData } from "node:worker_threads";
import { writeBackupFile } from "./watchHistoryBackupFile.js";

try {
  parentPort.postMessage({ value: writeBackupFile(workerData) });
} catch (error) {
  parentPort.postMessage({ error: { message: error?.message || String(error), code: error?.code } });
}
