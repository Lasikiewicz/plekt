// Runs a watch-history restore in a worker thread, so the app keeps answering
// while a large backup is read and written.
import { Worker } from "node:worker_threads";
import { expectOtherWriter, getActiveUserDb } from "../db.js";

const HEARTBEAT_MS = 30_000;
const replacements = new Set();

// Requests that change something wait here while history is being replaced: a
// watch marked meanwhile would be replaced too, and is applied to the restored
// history instead. Pages keep loading.
export async function waitForHistoryReplacement() {
  while (replacements.size) await Promise.all(replacements);
}

export async function whileReplacingHistory(work) {
  let finished;
  const replacement = new Promise((resolve) => { finished = resolve; });
  replacements.add(replacement);
  try {
    return await work();
  } finally {
    replacements.delete(replacement);
    finished();
  }
}

// `onHeartbeat` runs while the file loads, never while the worker holds the
// database, where its write would have to wait.
export function runRestoreWorker(job, { onHeartbeat = null } = {}) {
  // Taken now: the worker's messages arrive outside the user's request context.
  const database = getActiveUserDb();
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./watchHistoryRestoreWorker.js", import.meta.url), {
      workerData: { ...job, dbPath: database.name }, execArgv: [],
    });
    let outcome = null;
    let writerFinished = null;
    const heartbeat = onHeartbeat && setInterval(onHeartbeat, HEARTBEAT_MS);
    const settle = (next) => {
      outcome ||= next;
      clearInterval(heartbeat);
      writerFinished?.();
      writerFinished = null;
    };
    worker.on("message", (message) => {
      if (message.type === "ready") {
        clearInterval(heartbeat);
        writerFinished = expectOtherWriter(database);
        worker.postMessage("go");
      } else if (message.type === "done") {
        settle({ value: message.value });
      } else {
        settle({ error: Object.assign(new Error(message.message), message.code ? { code: message.code } : {}) });
      }
    });
    worker.on("error", (error) => settle({ error }));
    // Settled on exit, so the worker's connection is closed by then.
    worker.on("exit", (code) => {
      settle({ error: new Error(`The restore stopped unexpectedly (code ${code})`) });
      if (outcome.error) reject(outcome.error);
      else resolve(outcome.value);
    });
  });
}
