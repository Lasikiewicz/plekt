// Migration 68 helper: allow 'silo' in media_auth_devices and media_connections,
// add 'silo_api_key' auth_kind, and scope media_connections_one_enabled_server
// by (provider, server_id, remote_user_id) for Silo while preserving
// (provider, server_id) uniqueness for Plex, Emby, and Jellyfin.
//
// Caller (runSchemaMigrations with disableForeignKeys: true) disables
// PRAGMA foreign_keys before starting the transaction and runs
// PRAGMA foreign_key_check before committing.

function tableExists(database, table) {
  return Boolean(database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
}

function copyMatchingColumns(database, sourceTable, targetTable) {
  const sourceCols = new Set(database.pragma(`table_info(${sourceTable})`).map((col) => col.name));
  const targetCols = database.pragma(`table_info(${targetTable})`).map((col) => col.name);
  const shared = targetCols.filter((col) => sourceCols.has(col));
  if (!shared.length) return;
  const colList = shared.join(", ");
  database.exec(`INSERT INTO ${targetTable} (${colList}) SELECT ${colList} FROM ${sourceTable};`);
  const before = database.prepare(`SELECT COUNT(*) AS count FROM ${sourceTable}`).get().count;
  const after = database.prepare(`SELECT COUNT(*) AS count FROM ${targetTable}`).get().count;
  if (before !== after) {
    throw new Error(`${targetTable} rebuild copied ${after} of ${before} rows`);
  }
}

export function migrateMediaTablesForSilo(database) {
  if (tableExists(database, "media_auth_devices")) {
    const temp = "media_auth_devices__mig68_rebuild";
    database.exec(`
      DROP TABLE IF EXISTS ${temp};
      CREATE TABLE ${temp} (
        id TEXT PRIMARY KEY,
        provider TEXT NOT NULL CHECK (provider IN ('plex', 'emby', 'jellyfin', 'silo')),
        device_identifier TEXT NOT NULL,
        legacy_client_identifier TEXT,
        device_name TEXT NOT NULL,
        public_jwk TEXT,
        private_key_ciphertext TEXT,
        private_key_iv TEXT,
        private_key_tag TEXT,
        key_version INTEGER NOT NULL DEFAULT 1,
        retired_at INTEGER,
        replacement_device_id TEXT REFERENCES media_auth_devices(id),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        CHECK (
          provider = 'plex'
          OR (public_jwk IS NULL AND private_key_ciphertext IS NULL AND private_key_iv IS NULL AND private_key_tag IS NULL)
        )
      );
    `);
    copyMatchingColumns(database, "media_auth_devices", temp);
    database.exec(`
      DROP TABLE media_auth_devices;
      ALTER TABLE ${temp} RENAME TO media_auth_devices;
      CREATE UNIQUE INDEX IF NOT EXISTS media_auth_devices_one_active_provider
        ON media_auth_devices(provider) WHERE retired_at IS NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS media_auth_devices_identifier
        ON media_auth_devices(provider, device_identifier);
    `);
  }

  if (tableExists(database, "media_connections")) {
    const temp = "media_connections__mig68_rebuild";
    database.exec(`
      DROP TABLE IF EXISTS ${temp};
      CREATE TABLE ${temp} (
        id TEXT PRIMARY KEY,
        provider TEXT NOT NULL CHECK (provider IN ('plex', 'emby', 'jellyfin', 'silo')),
        base_url TEXT NOT NULL,
        server_id TEXT NOT NULL,
        server_name TEXT,
        auth_device_id TEXT NOT NULL REFERENCES media_auth_devices(id),
        remote_user_id TEXT NOT NULL,
        remote_username TEXT,
        auth_kind TEXT NOT NULL CHECK (auth_kind IN ('plex_jwt', 'plex_managed_jwt', 'plex_legacy', 'emby_user', 'jellyfin_quick_connect', 'jellyfin_user', 'silo_api_key', 'legacy')),
        credential_ciphertext TEXT NOT NULL,
        credential_iv TEXT NOT NULL,
        credential_tag TEXT NOT NULL,
        token_version INTEGER NOT NULL DEFAULT 1,
        server_credential_ciphertext TEXT,
        server_credential_iv TEXT,
        server_credential_tag TEXT,
        server_token_version INTEGER NOT NULL DEFAULT 1,
        access_token_expires_at INTEGER,
        last_refreshed_at INTEGER,
        refresh_failure_count INTEGER NOT NULL DEFAULT 0,
        refresh_lease_owner TEXT,
        refresh_lease_expires_at INTEGER,
        status TEXT NOT NULL CHECK (status IN ('connected', 'reauth_required', 'disabled', 'legacy')),
        last_validated_at INTEGER,
        server_owned INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    copyMatchingColumns(database, "media_connections", temp);
    database.exec(`
      DROP TABLE media_connections;
      ALTER TABLE ${temp} RENAME TO media_connections;
      CREATE UNIQUE INDEX IF NOT EXISTS media_connections_one_enabled_server
        ON media_connections(provider, server_id, CASE WHEN provider = 'silo' THEN remote_user_id ELSE '' END)
        WHERE status IN ('connected', 'reauth_required', 'legacy');
      CREATE INDEX IF NOT EXISTS media_connections_device
        ON media_connections(auth_device_id);
      CREATE INDEX IF NOT EXISTS media_connections_provider_status
        ON media_connections(provider, status, updated_at DESC);
    `);
  }
}
