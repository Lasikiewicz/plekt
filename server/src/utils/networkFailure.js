// Plain explanations for a request that never got an answer.
import fs from "node:fs";

const INVALID_ADDRESS_CODES = new Set(["OUTBOUND_INVALID_URL", "OUTBOUND_UNSUPPORTED_SCHEME", "OUTBOUND_CREDENTIALS", "OUTBOUND_METADATA"]);

let inContainer = null;
export function __setInContainerForTest(value) { inContainer = value; }
function runningInContainer() {
  if (inContainer === null) inContainer = fs.existsSync("/.dockerenv") || fs.existsSync("/run/.containerenv");
  return inContainer;
}

function isLoopback(baseUrl) {
  try {
    return /^(localhost|127(\.\d+){3}|\[::1\])$/i.test(new URL(baseUrl).hostname);
  } catch {
    return false;
  }
}

const localhostAdvice = (baseUrl) => isLoopback(baseUrl) && runningInContainer()
  ? " In Docker, localhost means the Plekt container itself. Use the server's network address or its container name instead."
  : "";

/** A network failure as { code, error }, or null when `error` is not one. */
export function describeNetworkFailure(error, name, baseUrl = "") {
  if (INVALID_ADDRESS_CODES.has(error?.code)) {
    return { code: "invalid_address", error: `That is not an address Plekt can use for ${name}. Enter it in full, such as http://192.168.1.10:8096, without a username or password in it.` };
  }
  if (error?.code === "UPSTREAM_TIMEOUT") {
    return { code: "timed_out", error: `${name} did not answer in time. Check the address, and that the server is running.${localhostAdvice(baseUrl)}` };
  }
  if (error?.code !== "UPSTREAM_REQUEST_FAILED") return null;
  // outbound.js writes this label from its own fixed list, so it is safe to show.
  const label = String(error.message || "").match(/\(([^()]+)\)$/)?.[1];
  return { code: "unreachable", error: `Plekt could not reach ${name} at that address${label ? ` (${label})` : ""}. Check the address, and that the server is running.${localhostAdvice(baseUrl)}` };
}
