// A webhook address is built from the address this page was opened on. Opened as localhost, it points every media
// server at itself, so the setup guides say so next to the address.
export function isLoopbackAddress(url = "") {
  try {
    const host = new URL(url).hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return host === "localhost" || host === "::1" || /^127(\.\d{1,3}){3}$/.test(host);
  } catch {
    return false;
  }
}

export function loopbackWebhookWarning(...urls) {
  if (!urls.some(isLoopbackAddress)) return "";
  return `
    <div class="guide-callout warning-callout loopback-webhook-warning" role="alert">
      <b class="guide-callout-warning">This address only works on this computer</b>
      <p>A media server on another computer, or in a container, cannot reach Plekt at <code>localhost</code> or <code>127.0.0.1</code>. Open Plekt on its local network address, such as <code>http://192.168.1.50:5056</code>, and copy the webhook address again.</p>
    </div>`;
}
