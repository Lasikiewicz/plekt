import test from "node:test";
import assert from "node:assert/strict";

import { WebSocket } from "undici";
import { createPlexNotificationListener, createPlexNotificationListenerPool } from "../server/src/utils/plexNotificationListener.js";
import { resetRepeatedLogsForTests, shouldLogRepeated } from "../server/src/utils/logVerbose.js";

test("repeated identical connection-error log lines are rate-limited", () => {
  resetRepeatedLogsForTests();
  assert.equal(shouldLogRepeated("plex-live-session-fetch|http://plex.test|/sessions|DNS lookup failed"), true);
  assert.equal(shouldLogRepeated("plex-live-session-fetch|http://plex.test|/sessions|DNS lookup failed"), false);
  assert.equal(shouldLogRepeated("plex-live-session-fetch|http://plex.test|/sessions|connection refused"), true);
});

test("the notification listener logs a repeated socket error only once in the window", async () => {
  resetRepeatedLogsForTests();
  const logs = [];
  let socket;
  const listener = createPlexNotificationListener({
    getPlexConfig: async () => ({ baseUrl: "http://127.0.0.1:32400", token: "t", serverName: "Home" }),
    onLibraryItemChange: async () => {},
    logger: (message) => logs.push(message),
    socketFactory: () => (socket = { close() {} }),
  });
  listener.start();
  await new Promise((resolve) => setTimeout(resolve, 20));
  socket.onerror?.({ message: "getaddrinfo EAI_AGAIN" });
  socket.onerror?.({ message: "getaddrinfo EAI_AGAIN" });
  listener.stop();
  assert.equal(logs.filter((line) => /socket error: getaddrinfo EAI_AGAIN/.test(line)).length, 1);
});

test("the notification pool keeps the socket when failover only rewrites URL metadata", async (t) => {
  let opens = 0;
  let activeConfigs = [{
    key: "admin:conn-plex-a",
    connectionId: "conn-plex-a",
    serverId: "srv-plex-a",
    baseUrl: "http://Plex.Example.Test:32400/",
    token: "tok-a",
  }];
  const sockets = [];
  const listenerPool = createPlexNotificationListenerPool({
    getPlexConfigs: async () => activeConfigs,
    onLibraryItemChange: async () => {},
    logger: () => {},
    socketFactory: (url) => {
      opens += 1;
      const fakeSocket = {
        url: String(url),
        readyState: WebSocket.CONNECTING,
        closed: false,
        close() { this.closed = true; this.readyState = WebSocket.CLOSED; this.onclose?.(); },
        open() { this.readyState = WebSocket.OPEN; this.onopen?.(); },
      };
      sockets.push(fakeSocket);
      queueMicrotask(() => fakeSocket.open());
      return fakeSocket;
    },
  });
  t.after(() => listenerPool.stop());

  listenerPool.start();
  await listenerPool.syncConnections();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(opens, 1);
  assert.equal(listenerPool.isConnected("conn-plex-a"), true);

  activeConfigs = [{
    ...activeConfigs[0],
    baseUrl: "http://plex.example.test:32400",
  }];
  await listenerPool.syncConnections();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(opens, 1, "an equivalent URL must not restart the notification socket");
  assert.equal(sockets[0].closed, false);
  assert.equal(listenerPool.isConnected("conn-plex-a"), true);

  activeConfigs = [{
    ...activeConfigs[0],
    baseUrl: "http://plex.example.test:32401",
  }];
  await listenerPool.syncConnections();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(opens, 2, "a real endpoint change must restart the notification socket");
});
