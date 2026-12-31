#!/usr/bin/env node
// Read-only workflow gates. No fetch, push, lock acquisition or working-tree writes.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { lockDecision } from './release-lock.js';
import { blockingBugBacklogItems } from './bug-backlog.js';

export { blockingBugBacklogItems };

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export function assertCleanup(runs) {
  if (!Array.isArray(runs)) throw Error('Cannot establish GHCR Cleanup status.');
  if (runs.some(r => r.status !== 'completed')) throw Error('GHCR Cleanup is queued/running. Wait; do not publish concurrently.');
}
export function assertScope(baseline, pending) {
  if (!baseline || !Array.isArray(baseline.pending)) throw Error('Narrow push needs a recorded baseline with pending commit hashes.');
  if (baseline.pending.length) throw Error('Baseline contains older unpushed commits. Ask for all-scope or a narrower scope; do not consolidate.');
  if (!pending.includes(baseline.head) && pending.length) throw Error('Current history no longer contains the chat baseline. Reconcile scope before committing.');
}
export function bugBacklogOverrideApplies(override, head) {
  return /^[a-f0-9]{40}$/.test(override || '') && override === head;
}
export function assertBugBacklogClear(repoRoot = root) {
  const file = path.join(repoRoot, 'plan/bugs.md');
  if (!fs.existsSync(file)) throw Error('Cannot verify plan/bugs.md; refusing remote push.');
  const content = fs.readFileSync(file, 'utf8');
  if (blockingBugBacklogItems(content).length) {
    if (bugBacklogOverrideApplies(process.env.PLEKT_BUG_BACKLOG_OVERRIDE, git('rev-parse', 'HEAD'))) {
      console.log('User-authorized bug backlog exception for this exact HEAD; open reports remain unresolved.');
      return;
    }
    throw Error('plan/bugs.md contains blocking unfinished work. Resolve it or document an outstanding live/user test using the push-awaiting-test marker; deferral alone does not clear the blocker.');
  }
}
export function assertSafePaths(paths) {
  for (const p of paths) if (/^(data|backups|node_modules)(\/|$)|(^|\/)\.env($|\.(local|production|development|test)(\.local)?$)|(^|\/)(id_rsa|id_ed25519|private\.key)$/i.test(p)) {
    throw Error(`Forbidden staged path: ${p}. Unstage it; never force-add local data or credentials.`);
  }
}
const KNOWN_SECURITY_ALERTS = {
  ...Object.fromEntries([
    [70, 'js/incomplete-url-substring-sanitization', 'test/sharedAssets.test.js', ['new URL(urlStr).hostname === "www.omdbapi.com"']],
    [69, 'js/incomplete-sanitization', 'scripts/generate-code-index.js', ['value.split("|").join("\\\\|")']],
    [68, 'js/incomplete-multi-character-sanitization', 'server/src/utils/anidbProtocol.js', ['.replace(/[<>]/g, "")']],
    [67, 'js/bad-tag-filter', 'test/onboardingTrackersUi.test.js', ['assert.doesNotMatch(html, /Simkl|<script>|bad<\\/script>/i)']],
    [66, 'js/bad-tag-filter', 'test/initialSyncUi.test.js', ['assert.doesNotMatch(markup, /<script>|<img |<svg |<b>|<i>/i)']],
  ].map(([number, rule, file, fragments]) => [`code-scanning:${number}`, {
    matches: a => a.rule?.id === rule && a.rule?.security_severity_level === 'high' &&
      a.most_recent_instance?.location?.path === file && a.most_recent_instance?.ref === 'refs/heads/main' &&
      (a.most_recent_instance?.commit_sha === '453fc063c5ab504be2e51bb0630b4cd9bb0029bb' ||
        (number === 68 && a.most_recent_instance?.commit_sha === '02153c6f9fe558b5343da3a9ba2dfe002f21aa8d')),
    note: 'known: the reviewed fix is present; this is a reviewed main scan finding',
    remedy: () => {
      try {
        const source = fs.readFileSync(path.join(root, file), 'utf8');
        return fragments.every(fragment => source.includes(fragment));
      } catch { return false; }
    },
  }])),
  'code-scanning:64': {
    matches: a => a.rule?.id === 'js/xss-through-dom' &&
      a.rule?.security_severity_level === 'high' &&
      a.most_recent_instance?.location?.path === 'website/scripts/recapture.mjs' &&
      a.most_recent_instance?.ref === 'refs/heads/main' &&
      a.most_recent_instance?.commit_sha === '003c12e0467ec0c44f294cb8177976e50a1b5798',
    note: 'known: the rail image-source allow-list is in develop; this is the superseded main instance, pending the next main scan',
    remedy: () => railImageSourceFixPresent(),
  },
  'code-scanning:49': {
    matches: a => a.rule?.id === 'js/stack-trace-exposure' &&
      a.rule?.security_severity_level === 'medium' &&
      a.most_recent_instance?.location?.path === 'server/src/utils/http.js' &&
      a.most_recent_instance?.ref === 'refs/heads/main' &&
      a.most_recent_instance?.commit_sha === 'ef11918693f1a9ce4bfd0c0225ce1652374c871e',
    note: 'known: restore-conflict errors return fixed user-safe text in develop; this is the main instance, pending the next main scan',
    remedy: () => restoreConflictMessageSafe(),
  },
  'dependabot:17': {
    matches: a => a.dependency?.package?.ecosystem === 'npm' &&
      a.dependency?.package?.name === 'sprintf-js' &&
      a.dependency?.manifest_path === 'reddit-app/package-lock.json' &&
      a.security_advisory?.ghsa_id === 'GHSA-hp3w-g68c-fv3c' &&
      a.security_advisory?.severity === 'medium' &&
      a.security_vulnerability?.vulnerable_version_range === '<= 1.1.3' &&
      a.security_vulnerability?.first_patched_version === null,
    note: 'known: the vulnerable sprintf-js package is in the retired Devvit source removed from develop; GitHub still reports the default-branch alert until that removal reaches main',
    remedy: () => redditAppSourceRetired(),
  },
  ...Object.fromEntries([
    [18, 'GHSA-698v-4r3x-3vcv', 'medium'],
    [19, 'GHSA-587h-7wmj-h5pm', 'high'],
    [20, 'GHSA-r825-w8mm-5pxw', 'medium'],
  ].map(([number, ghsa, severity]) => [`dependabot:${number}`, {
    matches: a => a.dependency?.package?.ecosystem === 'npm' &&
      a.dependency?.package?.name === 'vite' &&
      a.dependency?.manifest_path === 'website/package-lock.json' &&
      a.security_advisory?.ghsa_id === ghsa &&
      a.security_advisory?.severity === severity &&
      a.security_vulnerability?.vulnerable_version_range === '>= 8.3.0, <= 8.3.2' &&
      a.security_vulnerability?.first_patched_version?.identifier === '8.3.3',
    note: 'known: the website lockfile pins a patched vite in develop; GitHub still reports the default-branch alert until that lockfile reaches main',
    remedy: () => websiteVitePatched(),
  }])),
  ...Object.fromEntries([
    [22, 'vite', 'GHSA-698v-4r3x-3vcv', 'medium', '>= 8.2.0, <= 8.2.3', '8.2.4'],
    [24, 'hono', 'GHSA-5r4p-p66f-jhc7', 'medium', '>= 4.12.4, < 4.13.11', '4.13.11'],
    [26, 'vite', 'GHSA-587h-7wmj-h5pm', 'high', '>= 8.2.0, <= 8.2.3', '8.2.4'],
    [28, 'vite', 'GHSA-r825-w8mm-5pxw', 'medium', '>= 8.2.0, <= 8.2.3', '8.2.4'],
    [30, 'vite', 'GHSA-vfpm-58rq-9qcg', 'medium', '>= 8.2.0, <= 8.2.3', '8.2.4'],
    [31, 'vite', 'GHSA-rq7h-c2jc-7f22', 'medium', '>= 8.2.0, <= 8.2.3', '8.2.4'],
    [32, 'vite', 'GHSA-9jrq-w75r-8gcw', 'low', '>= 8.2.0, <= 8.2.3', '8.2.4'],
  ].map(([number, packageName, ghsa, severity, range, fixed]) => [`dependabot:${number}`, {
    matches: a => a.dependency?.package?.ecosystem === 'npm' &&
      a.dependency?.package?.name === packageName &&
      a.dependency?.manifest_path === 'reddit-app/package-lock.json' &&
      a.security_advisory?.ghsa_id === ghsa &&
      a.security_advisory?.severity === severity &&
      a.security_vulnerability?.vulnerable_version_range === range &&
      a.security_vulnerability?.first_patched_version?.identifier === fixed,
    note: 'known: this advisory is in the retired Devvit lockfile, removed from develop; GitHub still reports the default-branch alert until removal reaches main',
    remedy: () => redditAppSourceRetired(),
  }])),
  'dependabot:29': {
    matches: a => a.dependency?.package?.ecosystem === 'npm' &&
      a.dependency?.package?.name === 'ip-address' &&
      a.dependency?.manifest_path === 'package-lock.json' &&
      a.security_advisory?.ghsa_id === 'GHSA-rxp7-6hxx-x8q5' &&
      a.security_advisory?.severity === 'medium' &&
      a.security_vulnerability?.vulnerable_version_range === '<= 10.7.3' &&
      a.security_vulnerability?.first_patched_version?.identifier === '10.7.4',
    note: 'known: develop pins patched ip-address 10.7.5; GitHub still reports the default-branch alert until the lockfile reaches main',
    remedy: () => lockPackagePatched('package-lock.json', 'ip-address', '10.7.4'),
  },
  'dependabot:33': {
    matches: a => a.dependency?.package?.ecosystem === 'npm' &&
      a.dependency?.package?.name === 'astro' &&
      a.dependency?.manifest_path === 'website/package-lock.json' &&
      a.security_advisory?.ghsa_id === 'GHSA-mpr7-6m5w-76rw' &&
      a.security_advisory?.severity === 'low' &&
      a.security_vulnerability?.vulnerable_version_range === '>= 7.1.0, <= 7.3.2' &&
      a.security_vulnerability?.first_patched_version?.identifier === '7.3.3',
    note: 'known: develop pins patched Astro 7.4.1; GitHub still reports the default-branch alert until the lockfile reaches main',
    remedy: () => lockPackagePatched('website/package-lock.json', 'astro', '7.3.3'),
  },
  'dependabot:36': {
    matches: a => a.dependency?.package?.ecosystem === 'npm' &&
      a.dependency?.package?.name === 'astro' &&
      a.dependency?.manifest_path === 'website/package-lock.json' &&
      a.security_advisory?.ghsa_id === 'GHSA-r3h5-4585-7x3w' &&
      a.security_advisory?.severity === 'medium' &&
      a.security_vulnerability?.vulnerable_version_range === '>= 5.14.3, <= 7.4.6' &&
      a.security_vulnerability?.first_patched_version?.identifier === '7.4.7',
    note: 'known: develop pins patched Astro 7.4.13 and the website uses no @astrojs/node adapter; GitHub still reports the default-branch alert until the lockfile reaches main',
    remedy: () => lockPackagePatched('website/package-lock.json', 'astro', '7.4.7'),
  },
  'dependabot:37': {
    matches: a => a.dependency?.package?.ecosystem === 'npm' &&
      a.dependency?.package?.name === 'astro' &&
      a.dependency?.manifest_path === 'website/package-lock.json' &&
      a.security_advisory?.ghsa_id === 'GHSA-mh32-jxcr-mh9f' &&
      a.security_advisory?.severity === 'low' &&
      a.security_vulnerability?.vulnerable_version_range === '<= 7.4.4' &&
      a.security_vulnerability?.first_patched_version?.identifier === '7.4.5',
    note: 'known: develop pins patched Astro 7.4.13; GitHub still reports the default-branch alert until the lockfile reaches main',
    remedy: () => lockPackagePatched('website/package-lock.json', 'astro', '7.4.5'),
  },
  ...Object.fromEntries([
    [42, 'package-lock.json'],
    [43, 'website/package-lock.json'],
  ].map(([number, manifest]) => [`dependabot:${number}`, {
    matches: a => a.dependency?.package?.ecosystem === 'npm' &&
      a.dependency?.package?.name === 'semver' &&
      a.dependency?.manifest_path === manifest &&
      a.security_advisory?.ghsa_id === 'GHSA-rfgr-cjwv-66j6' &&
      a.security_advisory?.severity === 'medium' &&
      a.security_vulnerability?.vulnerable_version_range === '>= 7.0.0, < 7.8.6' &&
      a.security_vulnerability?.first_patched_version?.identifier === '7.8.6',
    note: 'known: develop pins patched semver 7.8.6; GitHub still reports the default-branch alert until the lockfile reaches main',
    remedy: () => lockPackagePatched(manifest, 'semver', '7.8.6'),
  }])),
  ...Object.fromEntries([
    [44, 'GHSA-qx47-vpjg-465w', 'medium', '>= 3.1.0, <= 4.0.2'],
    [45, 'GHSA-67qx-9g9r-35qr', 'high', '>= 2.8.0, <= 4.0.2'],
  ].map(([number, ghsa, severity, range]) => [`dependabot:${number}`, {
    matches: a => a.dependency?.package?.ecosystem === 'npm' &&
      a.dependency?.package?.name === 'domutils' &&
      a.dependency?.manifest_path === 'website/package-lock.json' &&
      a.security_advisory?.ghsa_id === ghsa &&
      a.security_advisory?.severity === severity &&
      a.security_vulnerability?.vulnerable_version_range === range &&
      a.security_vulnerability?.first_patched_version?.identifier === '4.1.0',
    note: 'known: develop pins patched domutils; GitHub still reports the default-branch alert until the lockfile reaches main',
    remedy: () => lockPackagePatched('website/package-lock.json', 'domutils', '4.1.0'),
  }])),
};
export function knownSecurityAlertNote(kind, alert) {
  const entry = KNOWN_SECURITY_ALERTS[`${kind}:${alert.number}`];
  return entry?.matches(alert) ? entry.note : null;
}
function knownSecurityAlertRemedyPresent(kind, alert) {
  return Boolean(KNOWN_SECURITY_ALERTS[`${kind}:${alert.number}`]?.remedy());
}
export function vitePatched(version) {
  return versionAtLeast(version, '8.3.3');
}
export function versionAtLeast(version, minimum) {
  const parse = value => String(value || '').split('.').slice(0, 3).map(part => Number(part));
  const current = parse(version);
  const required = parse(minimum);
  if (current.length !== 3 || required.length !== 3 || !current.every(Number.isInteger) || !required.every(Number.isInteger)) return false;
  for (let i = 0; i < 3; i += 1) {
    if (current[i] !== required[i]) return current[i] > required[i];
  }
  return true;
}
export function assertBuild(version, changelog, expected, channel = 'release') {
  const normalize = s => String(s || '').replace(/^v/, '');
  if (normalize(version.version) !== normalize(expected) || version.channel !== channel) throw Error('Served /version.json version/channel differs from the approved candidate.');
  if (changelog.channel !== channel) throw Error(`Served changelog channel must be ${channel}.`);
  const installed = channel === 'alpha' ? changelog.alphaBuild?.version : channel === 'develop' ? changelog.developBuild?.version : changelog.current;
  if (normalize(installed) !== normalize(expected)) throw Error('Served /api/changelog build differs from the approved candidate.');
}
export function assertCandidateLauncher(commandLine, launcher) {
  const normalize = s => s.replaceAll('\\', '/').toLowerCase();
  const args = (commandLine.match(/"[^"]*"|[^\s]+/g) || []).map(s => s.replace(/^"|"$/g, ''));
  const script = args.slice(1).find(a => !a.startsWith('-'));
  if (!script || normalize(script) !== normalize(launcher)) throw Error('Listener does not run the recorded absolute candidate launcher. Inspect ownership before proceeding.');
}
export function assertRestampOnly(before, after, file = '') {
  // Ignore only explicit version stamps; everything else requires human reconciliation.
  const normalize = s => {
    if (/^(package(-lock)?|changelog(\.alpha|\.develop)?)\.json$/.test(file)) {
      const data = JSON.parse(s);
      for (const key of ['version', 'baseVersion', 'version5Digit']) if (/^\d+(\.\d+){2,4}$/.test(data[key] || '')) data[key] = '<stamp>';
      if (file === 'package-lock.json' && data.packages?.['']?.version) data.packages[''].version = '<stamp>';
      return JSON.stringify(data);
    }
    // The release step rewrites the version in the README's note line.
    if (file === 'README.md') return s.replace(/^(> \*\*)v\d+(\.\d+){2}(?=\.\*\*)/m, '$1v<stamp>');
    return s.replace(/\?v=[\w.-]+/g, '?v=<stamp>')
      .replace(/(sourceVersion["']?\s*:\s*["']?)[\w.-]+/g, '$1<stamp>')
      .replace(/(id="aboutCurrentVersion">)v\d+(\.\d+){2,4}/g, '$1v<stamp>');
  };
  if (normalize(before) !== normalize(after)) throw Error('Develop has content absent/different in the release. Stop and review; do not move develop.');
}
function command(bin, args, cwd = root) {
  const r = spawnSync(bin, args, { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (r.error || r.status !== 0) throw Error(`${bin} ${args.join(' ')} failed: ${r.error?.message || r.stderr || r.stdout}`);
  return r.stdout.trim();
}
const git = (...args) => command('git', args);
const json = p => JSON.parse(fs.readFileSync(p, 'utf8'));
function railImageSourceFixPresent() {
  try {
    const helper = fs.readFileSync(path.join(root, 'website/scripts/lib/rail-src.mjs'), 'utf8');
    const capture = fs.readFileSync(path.join(root, 'website/scripts/recapture.mjs'), 'utf8');
    return helper.includes('export function isAllowedRailSrc') && capture.includes('isAllowedRailSrc') && capture.includes('allowed.includes(src)');
  } catch { return false; }
}
function redditAppSourceRetired() {
  const appSource = [
    'reddit-app/devvit.json',
    'reddit-app/package.json',
    'reddit-app/package-lock.json',
    'reddit-app/scripts/bundle-release.mjs',
    'reddit-app/src/core/release.ts',
    'reddit-app/src/generated/release.json',
    'reddit-app/src/index.ts',
    'reddit-app/src/routes/scheduler.ts',
    'reddit-app/tsconfig.json',
    'reddit-app/vite.config.ts',
  ];
  return appSource.every(file => !fs.existsSync(path.join(root, file)));
}
function websiteVitePatched() {
  try {
    return vitePatched(json(path.join(root, 'website/package-lock.json')).packages?.['node_modules/vite']?.version);
  } catch { return false; }
}
function lockPackagePatched(lockFile, packageName, minimumVersion) {
  try {
    const lock = json(path.join(root, lockFile));
    const suffix = `node_modules/${packageName}`;
    const entries = Object.entries(lock.packages || {})
      .filter(([key]) => key === suffix || key.endsWith(`/${suffix}`));
    return entries.length > 0 && entries.every(([, pkg]) => versionAtLeast(pkg?.version, minimumVersion));
  } catch { return false; }
}
export function npmAuditFindings(report, manifestPath) {
  if (!report || typeof report !== 'object') throw Error(`Local npm audit returned an empty report for ${manifestPath}.`);
  if (report.error) {
    const detail = report.error.summary || report.error.detail || report.error.code || 'unknown error';
    throw Error(`Local npm audit failed for ${manifestPath}: ${detail}`);
  }
  if (!report.vulnerabilities || typeof report.vulnerabilities !== 'object') {
    throw Error(`Local npm audit report for ${manifestPath} is missing vulnerabilities.`);
  }
  const all = Object.values(report.vulnerabilities).map(entry => {
    const directVia = (Array.isArray(entry.via) ? entry.via : []).filter(v => v && typeof v === 'object');
    const advisories = directVia.map(v => {
      const ghsa = String(v.url || '').match(/GHSA-[a-z0-9-]+/i)?.[0];
      return ghsa ? `${ghsa} (${v.title || v.name || entry.name})` : (v.title || v.url || v.name || entry.name);
    });
    return {
      manifest: manifestPath,
      name: entry.name,
      severity: String(entry.severity || '').toLowerCase(),
      range: entry.range || '',
      fixAvailable: Boolean(entry.fixAvailable),
      advisories,
      hasDirectAdvisory: directVia.length > 0,
    };
  });
  const direct = all.filter(item => item.hasDirectAdvisory);
  return (direct.length ? direct : all).map(({ hasDirectAdvisory: _ignored, ...item }) => item);
}
export function isBlockingNpmAuditFinding(finding) {
  const severity = String(finding?.severity || '').toLowerCase();
  if (['moderate', 'medium', 'high', 'critical'].includes(severity)) return true;
  if (severity === 'low' && Boolean(finding?.fixAvailable)) return true;
  return false;
}
function runNpmAudit(cwd, manifestPath) {
  const npmCli = process.env.npm_execpath && fs.existsSync(process.env.npm_execpath)
    ? process.env.npm_execpath
    : path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const r = fs.existsSync(npmCli)
    ? spawnSync(process.execPath, [npmCli, 'audit', '--json'], { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
    : spawnSync('npm', ['audit', '--json'], { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (r.error) throw Error(`Local npm audit could not run for ${manifestPath}: ${r.error.message}`);
  let report;
  try {
    report = JSON.parse(r.stdout || '');
  } catch {
    throw Error(`Local npm audit returned unreadable output for ${manifestPath}: ${(r.stderr || r.stdout || '').trim()}`);
  }
  return npmAuditFindings(report, manifestPath);
}
function assertLocalNpmAuditsClear(repoRoot = root, { quiet = false } = {}) {
  const targets = [
    { dir: repoRoot, manifest: 'package-lock.json' },
    { dir: path.join(repoRoot, 'website'), manifest: 'website/package-lock.json' },
  ].filter(target => fs.existsSync(path.join(repoRoot, target.manifest)));
  const blocking = [];
  for (const target of targets) {
    const findings = runNpmAudit(target.dir, target.manifest);
    for (const f of findings) {
      const detail = f.advisories.length ? f.advisories.join('; ') : f.range || 'advisory';
      const fixText = f.fixAvailable ? 'fix available' : 'no fix available';
      const isBlocking = isBlockingNpmAuditFinding(f);
      if (!quiet || isBlocking) {
        console.log(`Local npm audit (${f.manifest}): ${f.severity} ${f.name} — ${detail} [${fixText}]`);
      }
      if (isBlocking) blocking.push(f);
    }
  }
  if (blocking.length) {
    throw Error(`Local npm audit found ${blocking.length} blocking dependency vulnerabilit${blocking.length === 1 ? 'y' : 'ies'}. Fix on develop before pushing; never skip the audit to clear this check.`);
  }
  if (!quiet) console.log(`Local npm audit passed (${targets.map(t => t.manifest).join(', ')}).`);
}
function restoreConflictMessageSafe() {
  try {
    const http = fs.readFileSync(path.join(root, 'server/src/utils/http.js'), 'utf8');
    return http.includes('error: "An authoritative watch-history restore is active. Try again when it completes."') &&
      !/if\s*\(error\?\.code === "RESTORE_ACTIVE"\)[\s\S]{0,300}error\.message/.test(http);
  } catch { return false; }
}
function node(script, args = [], { cwd = root, quiet = false } = {}) {
  const out = command(process.execPath, [path.join(root, script), ...args], cwd);
  if (!quiet && out) console.log(out);
  return out;
}
function cleanup() { assertCleanup(JSON.parse(command('gh', ['run', 'list', '--workflow', 'ghcr-cleanup.yml', '--limit', '1', '--json', 'status,conclusion,url']))); }
function availableLock() {
  const p = path.join(root, '.git', 'plembfin-release.lock');
  if (fs.existsSync(p)) {
    const decision = lockDecision({ existing: json(p) });
    if (decision.action === 'refuse') throw Error(`Release lock held for ${decision.holder.label}; do not work around it.`);
  }
}
function pinned(config) {
  for (const [ref, hash] of [['origin/alpha', config.alpha], ['origin/main', config.main]]) {
    if (!/^[a-f0-9]{40}$/.test(hash || '') || git('rev-parse', ref) !== hash) throw Error(`${ref} differs from the recorded pin. Stop and reconcile; do not substitute a source.`);
  }
  const remote = git('ls-remote', 'origin', 'refs/heads/alpha', 'refs/heads/main');
  for (const [branch, hash] of [['alpha', config.alpha], ['main', config.main]]) {
    if (!remote.split('\n').some(line => line === `${hash}\trefs/heads/${branch}`)) throw Error(`Remote ${branch} changed during the run. Stop and reconcile before promotion/push.`);
  }
}
async function getJson(url) {
  const headers = process.env.PLEKT_CHECK_COOKIE ? { Cookie: process.env.PLEKT_CHECK_COOKIE } : {};
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(15000), redirect: 'error' });
  if (!response.ok) throw Error(`${new URL(url).pathname}: HTTP ${response.status}; authenticate using PLEKT_CHECK_COOKIE if needed (never print credentials).`);
  return response.json();
}
export function assertReconcileFile(file, developExists, headExists, readDevelop, readHead) {
  if (!developExists && !headExists) return;
  if (!developExists && headExists) throw Error(`Reconcile mismatch: ${file} was deleted on develop but still exists on HEAD.`);
  if (developExists && !headExists) throw Error(`Reconcile mismatch: ${file} exists on develop but is missing on HEAD.`);
  assertRestampOnly(readDevelop(), readHead(), file);
}
function gitObjectExists(spec) {
  return spawnSync('git', ['cat-file', '-e', spec], { cwd: root, stdio: 'ignore' }).status === 0;
}
export function parseWorkflowArgs(argv = []) {
  const positionals = [];
  const options = new Map();
  let quiet = false;
  for (const arg of argv) {
    if (arg === '--quiet' || arg === '-q' || arg === '--summary') {
      quiet = true;
    } else if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq > 2) options.set(arg.slice(2, eq), arg.slice(eq + 1));
      else options.set(arg.slice(2), true);
    } else {
      positionals.push(arg);
    }
  }
  const [phase, workflow, ...rest] = positionals;
  return {
    phase,
    workflow,
    rest,
    quiet,
    option: name => {
      const value = options.get(name);
      return typeof value === 'string' ? value : undefined;
    },
  };
}
async function main() {
  const { phase, workflow, quiet, option } = parseWorkflowArgs(process.argv.slice(2));
  const pass = (label, verboseMessage) => {
    if (quiet) console.log(`WORKFLOW CHECK PASSED: ${label}`);
    else if (verboseMessage) console.log(verboseMessage);
  };
  if (quiet && ['precheck', 'reconcile'].includes(phase)) {
    throw Error('--quiet cannot be used with precheck or reconcile; inspect their full output.');
  }
  if (phase === 'bug-backlog') {
    assertBugBacklogClear();
    pass('bug-backlog');
  } else if (phase === 'audit') {
    assertLocalNpmAuditsClear(root, { quiet });
    pass('audit');
  } else if (phase === 'precheck') {
    if (!['push', 'alpha', 'main'].includes(workflow)) throw Error('Choose push, alpha or main.');
    cleanup(); availableLock();
    if (git('branch', '--show-current') !== 'develop') throw Error('Start this workflow on develop; preserve existing changes before switching.');
    console.log(`Baseline HEAD: ${git('rev-parse', 'HEAD')}\nDevelop tip: ${git('rev-parse', 'develop')}\n${git('status', '--short')}`);
    {
      // Print every relevant alert on every promotion path. Force promotions use
      // direct ref pushes, so their precheck must catch findings before publication.
      let blocked = false;
      const alertKinds = ['code-scanning', 'dependabot'];
      for (const kind of alertKinds) {
        const alerts = JSON.parse(command('gh', ['api', `repos/Lasikiewicz/plekt/${kind}/alerts?state=open&per_page=100`]));
        const changed = [...git('diff', '--name-only', 'HEAD').split('\n'), ...git('diff', '--name-only', 'origin/develop...HEAD').split('\n')];
        for (const a of alerts) {
          const severity = a.rule?.security_severity_level || a.rule?.severity || a.security_advisory?.severity;
          const file = a.most_recent_instance?.location?.path || a.dependency?.manifest_path;
          console.log(`Open ${kind} alert ${a.number}: ${severity} ${file}`);
          const fingerprintNote = knownSecurityAlertNote(kind, a);
          const note = fingerprintNote && knownSecurityAlertRemedyPresent(kind, a) ? fingerprintNote : null;
          if (note) {
            console.log(`Security alert note #${a.number}: ${note}`);
            continue;
          }
          blocked ||= ['high', 'critical'].includes(a.rule?.security_severity_level || a.security_advisory?.severity) || changed.includes(file);
        }
      }
      if (blocked) throw Error('Unreviewed security alert requires an explicit user decision before push. Never dismiss alerts to clear this check.');
    }
    // GitHub Dependabot only scans the default branch (main), never develop or alpha, so an
    // advisory affecting a new or bumped dependency would otherwise appear only after main is
    // pushed. Audit both lockfiles locally before running the slower CodeQL scan.
    assertLocalNpmAuditsClear();
    // GitHub only scans alpha, main and the schedule, never develop, so a finding in new code
    // would first appear after the alpha push. Run the same CodeQL scan and High/Critical gate
    // locally, with no skip option; it takes several minutes and writes only to the temp folder.
    console.log('Running the local CodeQL scan (the same gate as CI; this takes several minutes)...');
    const scan = spawnSync(process.execPath, [path.join(root, 'scripts', 'codeql-local.js')], { cwd: root, stdio: 'inherit' });
    if (scan.status !== 0) throw Error('The local CodeQL scan found a High/Critical finding or could not run. Fix it on develop; never dismiss alerts or skip the scan to clear this check.');
    if (workflow === 'alpha') {
      const stable = JSON.parse(git('show', 'origin/main:changelog.json')).version;
      if (json(path.join(root, 'changelog.json')).version !== stable) throw Error('Develop stable base differs from origin/main. Stop and ask; do not promote a stale base.');
    }
    console.log('Read-only precheck complete. No lock acquired; fetch/pinning and human gates remain required.');
  } else if (phase === 'stable-base') {
    const stable = JSON.parse(git('show', 'origin/main:changelog.json')).version;
    if (json(path.join(root, 'changelog.json')).version !== stable) throw Error('Develop stable base differs from origin/main. Stop and ask before promotion.');
    pass('stable-base', 'Stable base matches origin/main.');
  } else if (phase === 'scope') {
    const baseline = json(path.resolve(workflow));
    assertScope(baseline, git('rev-list', 'HEAD').split('\n'));
    pass('scope', 'Narrow baseline ancestry/pending check passes; review mixed files against recorded status manually.');
  } else if (phase === 'candidate') {
    const config = json(path.resolve(workflow));
    pinned(config);
    if (command('git', ['rev-parse', 'HEAD'], config.worktree) !== config.alpha) throw Error('Candidate HEAD differs from pinned alpha.');
    if (process.platform !== 'win32') throw Error('Port ownership checker currently requires Windows; verify ownership before proceeding.');
    const owners = JSON.parse(command('powershell.exe', ['-NoProfile', '-Command', 'ConvertTo-Json -Compress -InputObject @(Get-NetTCPConnection -LocalPort 5056 -State Listen -ErrorAction Stop | Select-Object -ExpandProperty OwningProcess -Unique)']));
    if (!owners.length || owners.some(p => p !== config.pid)) throw Error('Port 5056 is not owned exclusively by the recorded candidate PID.');
    const proc = JSON.parse(command('powershell.exe', ['-NoProfile', '-Command', `Get-CimInstance Win32_Process -Filter "ProcessId = ${Number(config.pid)}" | Select-Object ExecutablePath,CommandLine | ConvertTo-Json -Compress`]));
    const launcher = path.join(fs.realpathSync(config.worktree), 'scripts', 'start-local.js');
    if (!/node(\.exe)?$/i.test(proc.ExecutablePath || '')) throw Error('Candidate listener is not Node; inspect ownership.');
    assertCandidateLauncher(String(proc.CommandLine || ''), launcher);
    const modified = command('git', ['diff', '--name-only', 'HEAD'], config.worktree).split('\n').filter(Boolean);
    const untracked = command('git', ['ls-files', '--others', '--exclude-standard'], config.worktree).split('\n').filter(Boolean);
    for (const file of [...modified, ...untracked]) {
      if (/^server\.(stdout|stderr)\.log$/.test(file)) continue;
      if (/^(changelog(\.alpha|\.develop)?\.json|CHANGELOG\.md)$/.test(file)) continue;
      if (/^(package(-lock)?\.json|public\/|styles\/|website\/src\/content\/docs\/)/.test(file) && !untracked.includes(file)) {
        assertRestampOnly(command('git', ['show', `HEAD:${file}`], config.worktree), fs.readFileSync(path.join(config.worktree, file), 'utf8').trim(), file);
      } else throw Error(`Unexpected candidate change: ${file}. Do not patch the pinned source.`);
    }
    const base = new URL(config.baseUrl);
    if (!['localhost', '127.0.0.1'].includes(base.hostname) || base.port !== '5056') throw Error('Candidate must use local port 5056.');
    assertBuild(await getJson(new URL('/version.json', base)), await getJson(new URL('/api/changelog', base)), config.version);
    pass('candidate', 'Pinned candidate, port owner and served release metadata pass. Human app/changelog approval is still required.');
  } else if (phase === 'staged') {
    assertSafePaths(git('diff', '--cached', '--name-only').split('\n'));
    if (git('diff', '--name-only', '--', 'README.md', 'package.json', 'package-lock.json', 'changelog.json', 'changelog.alpha.json', 'changelog.develop.json', 'public', 'styles')) throw Error('Index differs from checked README/manifests/public. Stage the complete reviewed restamp set before running staged checks.');
    node('scripts/docs-check.js', [], { quiet }); node('scripts/asset-versions.js', [], { quiet });
    pass('staged');
  } else if (phase === 'before-push') {
    assertBugBacklogClear();
    cleanup(); assertSafePaths(git('diff', '--cached', '--name-only').split('\n'));
    if (workflow === 'push') { node('scripts/check-pending-commits.js', [], { quiet }); node('scripts/rebuild-develop-changelog.js', ['--check'], { quiet }); }
    else if (workflow === 'main') pinned(json(path.resolve(option('record') || '')));
    else if (workflow !== 'alpha') throw Error('Choose push, alpha or main.');
    pass(`before-push ${workflow}`, 'Mechanical pre-push checks pass. Required approvals and the full pre-push build hook still apply.');
  } else if (phase === 'reconcile') {
    if (git('status', '--porcelain')) throw Error('Reconcile requires a clean working tree.');
    const base = git('merge-base', 'develop', 'HEAD');
    const files = git('diff', '--name-only', `${base}...develop`).split('\n').filter(Boolean);
    console.log(git('log', '--oneline', 'origin/main..develop'));
    for (const file of files) {
      assertReconcileFile(
        file,
        gitObjectExists(`develop:${file}`),
        gitObjectExists(`HEAD:${file}`),
        () => git('show', `develop:${file}`),
        () => git('show', `HEAD:${file}`),
      );
    }
    console.log('Develop content is carried or source/asset restamping only. Review listed commits before moving the branch.');
  } else throw Error('Usage: workflow-check.js precheck push|alpha|main [--dry-run] | audit [--quiet] | bug-backlog [--quiet] | stable-base [--quiet] | scope <baseline.json> [--quiet] | candidate <record.json> [--quiet] | staged [--quiet] | before-push push|alpha|main [--record=...] [--quiet] | reconcile');
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(e => { console.error(`WORKFLOW CHECK FAILED: ${e.message}`); process.exitCode = 1; });
