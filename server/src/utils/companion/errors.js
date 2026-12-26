export class CompanionError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export const invalid = (message) => new CompanionError(400, "VALIDATION_FAILED", message);

/** An outage, a refused key or a rate limit affects every title. Anything else is about one title. */
export function isProviderOutage(error) {
  const status = Number(error?.status);
  if (status) return status !== 404;
  return Boolean(error?.cause || error?.code) || ["AbortError", "TimeoutError"].includes(error?.name);
}
