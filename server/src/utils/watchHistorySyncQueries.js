// Shared by the migration and queries so SQLite can match the index predicates.
// Exclude only recognition-safe terminal telemetry. The existing parser still
// decides whether legacy, incomplete or unusual payloads are actionable.
const legacyText = `char(10) || lower(replace(coalesce(sync_dispatch_telemetry, '') || char(10), char(13) || char(10), char(10)))`;
const legacyTerminalLine = (status) => `char(10) || 'dispatch status: ${status}' || char(10)`;
const legacyTerminal = (status) => `(instr(${legacyText}, ${legacyTerminalLine(status)}) > 0
  AND instr(replace(${legacyText}, ${legacyTerminalLine(status)}, char(10)), 'dispatch status:') = 0)`;

export const OUTSTANDING_WATCH_PREDICATE = `CASE
  WHEN typeof(sync_dispatch_json) = 'text' AND json_valid(sync_dispatch_json) THEN
    CASE WHEN json_type(sync_dispatch_json, '$.v') IN ('integer', 'real') AND json_extract(sync_dispatch_json, '$.v') = 1
      THEN NOT (coalesce(lower(trim(json_extract(sync_dispatch_json, '$.status'))), '') = 'success'
        OR json_type(sync_dispatch_json, '$.settled') IS 'true'
        OR json_type(sync_dispatch_json, '$.forceSyncResolved') IS 'true')
      ELSE NOT (${legacyTerminal('success')} OR ${legacyTerminal('settled')}) END
  ELSE NOT (${legacyTerminal('success')} OR ${legacyTerminal('settled')}) END`;

// A legacy movie retry ignores punctuation anywhere in the title. Index the
// first possible ASCII match, then compare the exact normalized key in JS.
// Non-ASCII prefixes need the same JS comparison because SQLite lower() is ASCII-only.
const asciiIgnored = Array.from({ length: 127 }, (_, index) => index + 1)
  .filter((code) => !/[a-z0-9]/i.test(String.fromCharCode(code)));
export const MOVIE_RETRY_TITLE_INITIAL = `lower(substr(ltrim(title, char(${asciiIgnored.join(',')})), 1, 1))`;
