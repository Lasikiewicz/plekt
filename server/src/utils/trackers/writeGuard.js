// Loads the direction rule only for a stored connection, so the protocol clients stay usable without a database.
// Every application write uses the stored connection, which always has an id.
export async function guardStoredTrackerWrite(provider, connection, send) {
  if (!connection?.id) return send();
  const { guardTrackerWrite } = await import("./direction.js");
  return guardTrackerWrite(provider, connection, send);
}
