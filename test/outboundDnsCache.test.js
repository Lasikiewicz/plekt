import { describe, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import {
  __outboundTransportStatsForTest,
  __resetOutboundTransportForTest,
  __setOutboundDnsCacheTtlForTest,
  __setOutboundDnsLookupForTest,
  fetchWithTimeout,
} from "../server/src/utils/outbound.js";

function stubLookup(t, impl) {
  __setOutboundDnsLookupForTest(impl);
  t.after(() => {
    __setOutboundDnsLookupForTest(null);
    __resetOutboundTransportForTest();
  });
}

async function listen(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server.address().port;
}

// These cases share one process-wide DNS cache and pinned dispatcher pool.
describe("outbound DNS cache", { concurrency: 1 }, () => {
test("refreshing a host's address lets a request already waiting on it finish", async (t) => {
  let answer;
  const waiting = new Promise((resolve) => { answer = resolve; });
  const server = http.createServer(async (req, res) => {
    const longPoll = req.url === "/long-poll";
    if (longPoll) await waiting;
    res.end(longPoll ? "/long-poll" : "/other");
  });
  const port = await listen(server);
  t.after(() => __resetOutboundTransportForTest());
  t.after(() => new Promise((resolve) => server.close(resolve)));
  stubLookup(t, async () => [{ address: "127.0.0.1", family: 4 }]);
  __setOutboundDnsCacheTtlForTest(0);

  const base = `http://dns-refresh-waiting.test:${port}`;
  const arrived = new Promise((resolve) => server.once("request", resolve));
  const longPoll = fetchWithTimeout(`${base}/long-poll`).then((res) => res.text(), (error) => error.message);
  await arrived;
  assert.equal(await (await fetchWithTimeout(`${base}/other`)).text(), "/other");
  answer();
  assert.equal(await longPoll, "/long-poll");
});

test("repeated outbound requests reuse the cached DNS lookup and pinned dispatcher", async (t) => {
  let lookups = 0;
  let connections = 0;
  const server = http.createServer((_req, res) => res.end("ok"));
  server.on("connection", () => { connections += 1; });
  const port = await listen(server);
  t.after(() => __resetOutboundTransportForTest());
  t.after(() => new Promise((resolve) => server.close(resolve)));
  stubLookup(t, async () => {
    lookups += 1;
    return [{ address: "127.0.0.1", family: 4 }];
  });

  const url = `http://dns-cache-reuse.test:${port}/`;
  assert.equal(await (await fetchWithTimeout(url)).text(), "ok");
  // Let the pinned agent reclaim the first socket before the follow-up request.
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await (await fetchWithTimeout(url)).text(), "ok");
  assert.equal(lookups, 1, "the second request must reuse the cached DNS answer");
  assert.equal(connections, 1, "keep-alive must reuse the pinned TCP connection");
  assert.equal(__outboundTransportStatsForTest().dispatcherCreates, 1);
  assert.equal(__outboundTransportStatsForTest().dispatcherCount, 1);
});

test("cached DNS answers still block a hostname that resolved to a metadata address", async (t) => {
  let lookups = 0;
  stubLookup(t, async () => {
    lookups += 1;
    return [{ address: "169.254.169.254", family: 4 }];
  });

  await assert.rejects(fetchWithTimeout("https://metadata-cache-block.test/latest"), /metadata/i);
  await assert.rejects(fetchWithTimeout("https://metadata-cache-block.test/latest"), /metadata/i);
  assert.equal(lookups, 2, "a blocked resolution must not be cached as allowed");
  assert.equal(__outboundTransportStatsForTest().dnsCacheSize, 0);
});

test("the DNS cache re-validates after TTL and still blocks a later metadata rebind", async (t) => {
  let lookups = 0;
  let address = "127.0.0.1";
  const server = http.createServer((_req, res) => res.end("ok"));
  const port = await listen(server);
  t.after(() => __resetOutboundTransportForTest());
  t.after(() => new Promise((resolve) => server.close(resolve)));
  stubLookup(t, async () => {
    lookups += 1;
    return [{ address, family: 4 }];
  });
  __setOutboundDnsCacheTtlForTest(30);

  const url = `http://dns-cache-ttl.test:${port}/`;
  assert.equal(await (await fetchWithTimeout(url)).text(), "ok");
  assert.equal(lookups, 1);
  address = "169.254.169.254";
  await new Promise((resolve) => setTimeout(resolve, 50));
  await assert.rejects(fetchWithTimeout(url), /metadata/i);
  assert.equal(lookups, 2, "TTL expiry must refresh and re-validate the DNS answer");
});

test("a connection failure invalidates the cached DNS answer and pinned dispatcher", async (t) => {
  let lookups = 0;
  const server = http.createServer((_req, res) => res.end("ok"));
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  stubLookup(t, async () => {
    lookups += 1;
    return [{ address: "127.0.0.1", family: 4 }];
  });

  const url = `http://dns-cache-fail.test:${port}/`;
  await assert.rejects(fetchWithTimeout(url), /Upstream request failed/);
  assert.equal(lookups, 1);
  assert.equal(__outboundTransportStatsForTest().dnsCacheSize, 0);
  await assert.rejects(fetchWithTimeout(url), /Upstream request failed/);
  assert.equal(lookups, 2, "the next request after a connection failure must resolve DNS again");
});
});
