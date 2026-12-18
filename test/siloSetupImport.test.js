import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-silo-setup-import-");

const { getOnboardingState, saveOnboardingState } = await import("../server/src/utils/onboardingStore.js");
const { startSiloSetupImport, cancelSiloSetupImport, clearSiloSetupImportsForTest } = await import("../server/src/utils/siloSetupImport.js");

test("startSiloSetupImport requires a connection id", async () => {
  await assert.rejects(() => startSiloSetupImport(""), { code: "SILO_CONNECTION_REQUIRED" });
});

test("cancelSiloSetupImport clears preview_required barriers", () => {
  clearSiloSetupImportsForTest();
  saveOnboardingState({
    accountClaimed: true,
    runState: "in_progress",
    backgroundImports: {
      servers: {},
      trackers: {},
      oneTime: {
        a: {
          source: "silo",
          connectionId: "silo-1",
          enabled: true,
          status: "preview_required",
          reviewCount: 3,
          jobId: "gone",
        },
      },
    },
  });
  cancelSiloSetupImport("silo-1");
  const entry = Object.values(getOnboardingState().backgroundImports.oneTime)[0];
  assert.equal(entry.enabled, false);
  assert.equal(entry.status, "cancelled");
});
