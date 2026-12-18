import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-rewatch-labels-");
process.env.PLEKT_CREDENTIAL_KEY ||= "11".repeat(32);
const runner = await import("../server/src/utils/rewatchRunner.js");
const { serverLabel, serverLabels } = await import("../public/modules/rewatch-server-labels.js");

// Status and Start rows read these labels; Silo must carry a name like the others.
test("Silo falls back to its profile name when the connection has no server name", () => {
  const silo = { connectionId: "conn-silo", provider: "silo", serverName: "", profileName: "Lasikie" };
  assert.equal(serverLabel(silo, [silo]), "Silo · Lasikie");
});

test("a Silo connection whose server name is just 'Silo' uses its profile name", () => {
  const silo = { connectionId: "conn-silo", provider: "silo", serverName: "Silo", profileName: "Lasikie" };
  assert.equal(serverLabel(silo, [silo]), "Silo · Lasikie");
});

test("a Silo server name wins over the profile name", () => {
  const silo = { connectionId: "conn-silo", provider: "silo", serverName: "Household", profileName: "Lasikie" };
  assert.equal(serverLabel(silo, [silo]), "Silo · Household");
});

test("a name that only repeats the platform is not shown twice", () => {
  const plex = { connectionId: "conn-plex", provider: "plex", serverName: "Plex" };
  const emby = { connectionId: "conn-emby", provider: "emby", serverName: "EMBY", profileName: "" };
  assert.equal(serverLabel(plex, [plex]), "Plex");
  assert.equal(serverLabel(emby, [emby]), "Emby");
  assert.equal(serverLabel({ connectionId: "conn-jf", provider: "jellyfin" }, []), "Jellyfin");
});

test("every connection gets a name, and identical labels are disambiguated", () => {
  const connections = [
    { connectionId: "conn-plex", provider: "plex", serverName: "Test Home", accountId: "acc-1" },
    { connectionId: "conn-plex-2", provider: "plex", serverName: "Test Home", accountId: "acc-2" },
    { connectionId: "conn-silo", provider: "silo", serverName: "", profileName: "Lasikie" },
    { connectionId: "conn-emby", provider: "emby", serverName: "Test Emby" },
  ];
  const labels = serverLabels(connections);
  assert.equal(labels.get("conn-plex"), "Plex · Test Home (acc-1)");
  assert.equal(labels.get("conn-plex-2"), "Plex · Test Home (acc-2)");
  assert.equal(labels.get("conn-silo"), "Silo · Lasikie");
  assert.equal(labels.get("conn-emby"), "Emby · Test Emby");
  for (const label of labels.values()) assert.match(label, / · /, "every server shows its name after the platform");
});

test("the server choice passes the Silo profile name through, so the dialog can label it", () => {
  const config = {
    connections: {
      "conn-silo": { connectionId: "conn-silo", provider: "silo", baseUrl: "http://10.0.0.9:8080", apiKey: "k", serverId: "srv-silo", profileId: "prof-1", profileName: "Lasikie" },
    },
  };
  const [choice] = runner.rewatchConnectionChoices(config);
  assert.equal(choice.provider, "silo");
  assert.equal(choice.profileName, "Lasikie");
  assert.equal(serverLabel(choice, [choice]), "Silo · Lasikie");
});
