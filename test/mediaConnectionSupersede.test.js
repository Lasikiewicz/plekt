import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

test("a superseded media connection is disabled with its credentials wiped and never read", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "plekt-media-supersede-"));
  const script = `
    const repo = await import('./server/src/utils/mediaConnectionRepo.js');
    const { db } = await import('./server/src/db.js');
    const device = repo.getOrCreateAuthDevice('jellyfin', { deviceName: 'Plekt test' });
    const base = { provider: 'jellyfin', baseUrl: 'http://192.168.1.20:8096', serverId: 'server-1', serverName: 'Test', authDeviceId: device.id, authKind: 'jellyfin_user' };
    repo.saveMediaConnection({ ...base, remoteUserId: 'user-1', remoteUsername: 'Old', credential: 'old-secret', serverCredential: 'old-server-secret' });
    repo.saveMediaConnection({ ...base, remoteUserId: 'user-2', remoteUsername: 'New', credential: 'new-secret' });
    const old = db.prepare("SELECT * FROM media_connections WHERE remote_user_id='user-1'").get();
    if (old.status !== 'disabled') throw new Error('old connection not disabled');
    if (old.credential_ciphertext !== '' || old.credential_iv !== '' || old.credential_tag !== '') throw new Error('superseded credential not wiped');
    if (old.server_credential_ciphertext !== null || old.server_credential_iv !== null || old.server_credential_tag !== null) throw new Error('superseded server credential not wiped');
    const active = repo.getMediaConnection('jellyfin', { includeCredential: true });
    if (active.remoteUsername !== 'New' || active.credential !== 'new-secret') throw new Error('new connection not active');
    repo.disableMediaConnection('jellyfin');
    if (repo.getMediaConnection('jellyfin') !== null) throw new Error('disabled connection was still returned');
    db.close();
  `;
  try {
    await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["-e", script], {
        cwd: path.resolve(import.meta.dirname, ".."),
        env: { ...process.env, DATA_DIR: dataDir, PLEKT_CREDENTIAL_KEY: "11".repeat(32) },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let output = "";
      child.stdout.on("data", (chunk) => { output += chunk; });
      child.stderr.on("data", (chunk) => { output += chunk; });
      child.on("exit", (code) => code === 0 ? resolve() : reject(new Error(output || `child exited ${code}`)));
    });
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
  assert.ok(true);
});
