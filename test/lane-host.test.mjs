import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { DEFAULT_BASE_URL, isPlaceholderLaneHost, assertLaneHostPinned, buildLaneRequest } from '../src/cliproxy.mjs';
import { LANE_BASE_URLS } from '../src/lane-host.mjs';
import { LANE_BASE_URL_ALLOWLIST, manifest, enforceManifest } from '../src/manifest.mjs';
import { createModelCapacityPlugin, validateConfigShape, resolveConfig } from '../src/plugin.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

// --- the pin: one build-time module feeds every consumer ---

test('every consumer of the lane host reads the single build-time pin', () => {
  assert.ok(LANE_BASE_URLS.length >= 1);
  assert.equal(DEFAULT_BASE_URL, LANE_BASE_URLS[0]);
  assert.deepEqual([...LANE_BASE_URL_ALLOWLIST], [...LANE_BASE_URLS]);
  for (const m of [manifest, enforceManifest]) {
    const baseUrl = m.instanceConfigSchema.properties.cliproxy.properties.baseUrl;
    assert.deepEqual(baseUrl.enum, [...LANE_BASE_URLS]);
    assert.equal(baseUrl.default, LANE_BASE_URLS[0]);
  }
  assert.deepEqual(validateConfigShape({ cliproxy: { baseUrl: LANE_BASE_URLS[0] } }), []);
  assert.equal(resolveConfig({}).cliproxy.baseUrl, LANE_BASE_URLS[0]);
});

test('pin stays a strict allowlist: other origins are rejected and never carry the key', () => {
  for (const other of ['https://lane.example.com', 'https://lane-host.invalid.example.com', 'http://lane-host.invalid']) {
    if (LANE_BASE_URLS.includes(other)) continue;
    assert.ok(validateConfigShape({ cliproxy: { baseUrl: other } }).length > 0, other);
    assert.equal(resolveConfig({ cliproxy: { baseUrl: other } }).cliproxy.baseUrl, LANE_BASE_URLS[0], other);
  }
});

test('every pinned origin is a bare https origin', () => {
  for (const u of LANE_BASE_URLS) {
    const parsed = new URL(u);
    assert.equal(parsed.protocol, 'https:');
    assert.equal(u, parsed.origin);
  }
  assert.doesNotThrow(() => buildLaneRequest());
});

// --- placeholder: an unpinned build is inert and says so ---

test('placeholder detection covers only RFC 2606 .invalid hosts', () => {
  assert.equal(isPlaceholderLaneHost('https://lane-host.invalid'), true);
  assert.equal(isPlaceholderLaneHost('https://a.b.invalid'), true);
  assert.equal(isPlaceholderLaneHost('https://lane.example.com'), false);
  assert.equal(isPlaceholderLaneHost('https://invalid.example.com'), false);
  assert.equal(isPlaceholderLaneHost('not a url'), false);
});

test('assertLaneHostPinned throws only for a placeholder host', () => {
  assert.throws(() => assertLaneHostPinned('https://lane-host.invalid'), /cliproxy-lane-host-unpinned/);
  assert.throws(() => assertLaneHostPinned('https://a.b.invalid'), /cliproxy-lane-host-unpinned/);
  assert.doesNotThrow(() => assertLaneHostPinned('https://lane.example.com'));
  // The default argument is the build pin: an unpinned build throws.
  if (isPlaceholderLaneHost()) assert.throws(() => assertLaneHostPinned(), /cliproxy-lane-host-unpinned/);
  else assert.doesNotThrow(() => assertLaneHostPinned());
});

const SECRET = { type: 'secret_ref', secretId: '11111111-2222-3333-4444-555555555555' };
const AA_STATE_KEY = { scopeKind: 'company', scopeId: 'acme', namespace: 'model-capacity', stateKey: 'aa-snapshot-v1' };

test('the lane secret is read only after the pin check, by default', async () => {
  const now = Date.parse('2026-10-08T23:00:00Z');
  const store = new Map();
  const jobs = new Map();
  const calls = { resolve: 0, fetch: [], errors: [] };
  const fake = {
    config: { get: async () => ({ cliproxy: { laneKeySecretRef: SECRET } }) },
    state: { get: async k => store.get(JSON.stringify(k)) ?? null, set: async (k, v) => { store.set(JSON.stringify(k), v); } },
    secrets: { resolve: async () => { calls.resolve += 1; return 'lane-key'; } },
    http: { fetch: async url => { calls.fetch.push(url); return { status: 200, json: async () => ({ accounts: [] }) }; } },
    agents: { get: async () => null },
    issues: { get: async () => null },
    jobs: { register: (n, fn) => { jobs.set(n, fn); } },
    events: { on() {} },
    logger: { info() {}, error: (_m, e) => calls.errors.push(e?.reason) },
  };
  // No requirePinnedLaneHost override: this is the deployed configuration.
  const plugin = createModelCapacityPlugin({ clock: () => now });
  await plugin.setup(fake);
  store.set(JSON.stringify(AA_STATE_KEY), { fetchedAt: new Date(now).toISOString(), rows: [], duplicateSlugs: [] });
  await plugin.onConfigChanged({ cliproxy: { laneKeySecretRef: SECRET } }, { companyId: 'acme' });
  if (isPlaceholderLaneHost()) {
    await assert.rejects(() => jobs.get('quota-refresh')({}), /quota-refresh-failed/);
    assert.deepEqual(calls.errors, ['cliproxy-lane-host-unpinned']);
    assert.equal(calls.resolve, 0, 'unpinned build must not resolve the lane secret');
    assert.deepEqual(calls.fetch, [], 'unpinned build must not issue any request');
  } else {
    await jobs.get('quota-refresh')({});
    assert.equal(calls.resolve, 1);
    assert.equal(calls.fetch.length, 1);
    assert.ok(calls.fetch[0].startsWith(LANE_BASE_URLS[0]));
  }
});

test('the worker entry never disables the pin guard', () => {
  const worker = readFileSync(join(ROOT, 'src', 'worker.mjs'), 'utf8');
  assert.match(worker, /createModelCapacityPlugin\(\{variant:BUILD_VARIANT\}\)/);
  assert.doesNotMatch(worker, /requirePinnedLaneHost/);
});

test('onHealth degrades when the build did not pin a lane host', async () => {
  const plugin = createModelCapacityPlugin({ clock: () => Date.parse('2026-10-08T23:00:00Z') });
  const fake = {
    config: { get: async () => ({}) },
    state: { get: async () => null, set: async () => {} },
    secrets: { resolve: async () => 'lane-key' },
    http: { fetch: async () => ({ status: 200, json: async () => ({ accounts: [] }) }) },
    agents: { get: async () => null },
    issues: { get: async () => null },
    jobs: { register() {} },
    events: { on() {} },
    logger: { info() {}, error() {} },
  };
  await plugin.setup(fake);
  await plugin.onConfigChanged({}, { companyId: 'acme' });
  const health = await plugin.onHealth();
  const pinned = !isPlaceholderLaneHost();
  assert.equal(health.details.laneHostPinned, pinned);
  if (pinned) {
    assert.equal(health.status, 'ok');
  } else {
    assert.equal(health.status, 'degraded');
    assert.match(health.message, /Lane host not pinned/);
  }
});

// --- the public tree carries no internal host ---

// Hosts the public tree may name. The deployment's real lane host lives
// only in the package-build overlay of the pin file, never here.
const PUBLIC_HOSTS = new Set([
  'artificialanalysis.ai',
  'api.github.com', // fixed read-only reviewer-demand census, not a lane host
  'cliproxy', // docker service name used as a negative-test input
  'z.ai', // model provider named in an error-path fixture, not a lane host
  'registry.npmjs.org', // pinned test-only Zod dependency tarball
  'github.com', // public dependency funding/license metadata
  'openrouter.ai', // unmodified upstream routing-schema fixture
  'codex-reset.com', // public Codex free-reset timeline feeding burnHorizon history, not a lane host
]);

// Reserved names: never routable to a real deployment.
const isReserved = host =>
  host.endsWith('.invalid') ||
  host === 'example.com' ||
  host.endsWith('.example.com') ||
  host.endsWith('.example') ||
  host.endsWith('.test') ||
  host === 'localhost' ||
  host === '127.0.0.1' || // loopback-only operator HTTP test server, never a lane host
  host.endsWith('.localhost');

// Suffixes a bare dotted token must end in to count as a host candidate.
// Kept tight so code chains (which end in words like "model" or "read")
// never match; only real host suffixes do.
const BARE_HOST_SUFFIX = new Set([
  'com', 'net', 'org', 'io', 'dev', 'app', 'cloud', 'ai',
  'co', 'us', 'uk', 'de', 'fr', 'jp', 'xyz', 'me', 'so', 'sh', 'cc',
  'internal', 'corp', 'local', 'lan', 'home', 'intranet', 'private',
  'invalid', 'example', 'test', 'localhost',
]);

function collectUrlHosts(text) {
  const hosts = [];
  for (const m of text.matchAll(/https?:\/\/([A-Za-z0-9._-]+)/g)) {
    hosts.push(m[1].toLowerCase());
  }
  return hosts;
}

const AGENT_CHECK_WORKFLOW_PATH = '.github/workflows/agent-check.yml';
const LOCAL_AGENT_CHECK_PATH = '.github/' + 'agent-check' + '.sh';
const GH_REPO_PRIVATE_PROP = 'github.event.repository' + '.private';
const escapeRegExp = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const LOCAL_AGENT_CHECK_PATH_SRC = escapeRegExp(LOCAL_AGENT_CHECK_PATH);
const GH_REPO_PRIVATE_PROP_SRC = escapeRegExp(GH_REPO_PRIVATE_PROP);
const CHECK_PATH_ARG_SRC = `(?:"${LOCAL_AGENT_CHECK_PATH_SRC}"|'${LOCAL_AGENT_CHECK_PATH_SRC}'|${LOCAL_AGENT_CHECK_PATH_SRC})`;
const CHECK_ARG_SRC = '(?:"\\$[A-Za-z_][A-Za-z0-9_]*"|\'\\$[A-Za-z_][A-Za-z0-9_]*\'|\\$[A-Za-z_][A-Za-z0-9_]*|[A-Za-z0-9_-]+)';
const YAML_BLOCK_HEADER_RE = /^\s*(?:-\s+)?([A-Za-z_][A-Za-z0-9_-]*):\s*[>|](?:[+-][1-9]?|[1-9][+-]?)?\s*(?:#.*)?$/;
const WF_DESC_CHECK_RE = new RegExp(
  `^\\s*description:\\s+(?:[^#]*\\s)?${LOCAL_AGENT_CHECK_PATH_SRC}(?:\\s[^#]*)?$`,
);
const WF_INLINE_RUN_CHECK_RE = new RegExp(
  `^\\s*(?:-\\s+)?run:\\s+(?:bash|sh)\\s+${CHECK_PATH_ARG_SRC}(?:\\s+${CHECK_ARG_SRC})*\\s*$`,
);
const SH_EXEC_CHECK_RE = new RegExp(
  `^\\s*(?:bash|sh)\\s+${CHECK_PATH_ARG_SRC}(?:\\s+${CHECK_ARG_SRC})*\\s*$`,
);
const SH_USAGE_CHECK_RE = new RegExp(
  `^\\s*echo\\s+(["'])usage:\\s+${LOCAL_AGENT_CHECK_PATH_SRC}(?:\\s+[A-Za-z0-9|_-]+)?\\1\\s*(?:>&2)?\\s*$`,
);
const WF_PRIVATE_ATOM_SRC = `(?:toJSON\\(\\s*${GH_REPO_PRIVATE_PROP_SRC}\\s*\\)\\s*(?:==|!=)\\s*'(?:true|false)'|!\\s*${GH_REPO_PRIVATE_PROP_SRC}|${GH_REPO_PRIVATE_PROP_SRC}(?:\\s*(?:==|!=)\\s*(?:true|false))?)`;
const WF_IF_BLOCK_LINE_RE = new RegExp(
  `^\\s*(?:(?:&&|\\|\\|)\\s+)?${WF_PRIVATE_ATOM_SRC}(?:\\s*(?:&&|\\|\\|))?\\s*$`,
);
const WF_INLINE_IF_LINE_RE = new RegExp(
  `^\\s*(?:-\\s+)?if:\\s*(?:\\$\\{\\{\\s*${WF_PRIVATE_ATOM_SRC}\\s*\\}\\}|${WF_PRIVATE_ATOM_SRC})\\s*$`,
);

function hostScanContext(file) {
  const rel = (file.startsWith(ROOT) ? file.slice(ROOT.length) : file)
    .replaceAll('\\', '/')
    .replace(/^\/+/, '');
  if (rel === AGENT_CHECK_WORKFLOW_PATH) return 'workflow';
  if (rel === LOCAL_AGENT_CHECK_PATH) return 'check-script';
  return 'none';
}

function enclosingYamlBlockKey(text, lineStart) {
  const lineEnd = text.indexOf('\n', lineStart);
  const curLine = text.slice(lineStart, lineEnd === -1 ? text.length : lineEnd).replace(/\r$/, '');
  let minIndent = curLine.match(/^ */)[0].length;
  let key = null;
  let pos = lineStart - 1;
  while (pos > 0 && minIndent > 0) {
    const prevNewline = text.lastIndexOf('\n', pos - 1);
    const prevStart = prevNewline + 1;
    const prevLine = text.slice(prevStart, pos).replace(/\r$/, '');
    if (!/^\s*$/.test(prevLine)) {
      const indent = prevLine.match(/^ */)[0].length;
      if (indent < minIndent) {
        minIndent = indent;
        const m = prevLine.match(YAML_BLOCK_HEADER_RE);
        if (m) key = m[1];
      }
    }
    pos = prevNewline;
  }
  return key;
}

function isExemptLineToken(text, matchStart, matchEnd, hasPort, context) {
  if (hasPort || (context !== 'workflow' && context !== 'check-script')) return false;
  const lineStart = matchStart === 0 ? 0 : text.lastIndexOf('\n', matchStart - 1) + 1;
  const lineEndIdx = text.indexOf('\n', matchStart);
  const line = text.slice(lineStart, lineEndIdx === -1 ? text.length : lineEndIdx).replace(/\r$/, '');
  const pathStart = matchStart - '.github/'.length;
  if (pathStart >= 0 && text.slice(pathStart, matchEnd) === LOCAL_AGENT_CHECK_PATH) {
    if (context === 'check-script') {
      return SH_EXEC_CHECK_RE.test(line) || SH_USAGE_CHECK_RE.test(line);
    }
    const blockKey = enclosingYamlBlockKey(text, lineStart);
    if (blockKey === null) return WF_DESC_CHECK_RE.test(line) || WF_INLINE_RUN_CHECK_RE.test(line);
    return blockKey === 'run' && SH_EXEC_CHECK_RE.test(line);
  }
  if (context === 'workflow' && text.slice(matchStart, matchEnd) === GH_REPO_PRIVATE_PROP) {
    const blockKey = enclosingYamlBlockKey(text, lineStart);
    if (blockKey === null) return WF_INLINE_IF_LINE_RE.test(line);
    return blockKey === 'if' && WF_IF_BLOCK_LINE_RE.test(line);
  }
  return false;
}

function collectBareHosts(text, { context = 'none' } = {}) {
  const hosts = [];
  for (const m of text.matchAll(/\b([A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)+)(:[0-9]{2,5})?\b/g)) {
    const dotted = m[1].toLowerCase();
    const tld = dotted.split('.').pop();
    if (!BARE_HOST_SUFFIX.has(tld)) continue;
    if (!/[a-z]/.test(tld)) continue; // skip version-like numeric tails
    const hasPort = Boolean(m[5]);
    const matchStart = m.index;
    const matchEnd = m.index + m[1].length;
    if (isExemptLineToken(text, matchStart, matchEnd, hasPort, context)) continue;
    hosts.push(dotted);
  }
  return hosts;
}

function isAllowlistedHost(host) {
  return PUBLIC_HOSTS.has(host) || isReserved(host);
}

function walkFiles(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    if (entry === '.git' || entry === 'node_modules') continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) walkFiles(full, out);
    else if (st.isFile()) out.push(full);
  }
  return out;
}

function trackedFiles() {
  // Every file in the worktree except the build overlay point: prose,
  // workflows and scripts are where a host typically comes back.
  const overlay = join(ROOT, 'src', 'lane-host.mjs');
  return walkFiles(ROOT).filter(f => f !== overlay);
}

test('public files name only allowlisted hosts (no internal host in the tree)', () => {
  const offenders = [];
  const seen = new Set();
  for (const file of trackedFiles()) {
    let text;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    for (const host of [...collectUrlHosts(text), ...collectBareHosts(text, { context: hostScanContext(file) })]) {
      if (isAllowlistedHost(host)) continue;
      const key = `${file.slice(ROOT.length)}: ${host}`;
      if (seen.has(key)) continue;
      seen.add(key);
      offenders.push(key);
    }
  }
  assert.deepEqual(offenders, []);
});

test('host guard scans workflows and scripts, not just src and docs', () => {
  const files = trackedFiles().map(f => f.slice(ROOT.length));
  assert.ok(files.some(f => f.endsWith(join('.github', 'workflows', 'ci.yml'))));
  assert.ok(files.some(f => f.endsWith(join('scripts', 'check-public-pin.mjs'))));
  assert.ok(!files.some(f => f.endsWith(join('src', 'lane-host.mjs'))));
});

test('host collectors catch bare and port forms and ignore code chains', () => {
  const corpNet = '.corp-internal' + '.net';
  assert.deepEqual(
    collectUrlHosts('see ' + 'https://' + 'metrics' + corpNet + '/x'),
    ['metrics' + corpNet],
  );
  assert.deepEqual(
    collectBareHosts('lane at ' + 'router' + corpNet + ':8443'),
    ['router' + corpNet],
  );
  assert.deepEqual(collectBareHosts('lane at ' + 'router' + corpNet), ['router' + corpNet]);
  assert.deepEqual(collectBareHosts('payload.modelDecision.model and issue.comments.read'), []);
  assert.deepEqual(collectBareHosts('managed ' + 'Z' + '.ai capacity remains'), ['z.ai']);
  assert.ok(isAllowlistedHost('z.ai'));
  assert.ok(!isAllowlistedHost('metrics' + corpNet));
});

test('the public census hostname exception is exact and does not alter the lane allowlist', () => {
  assert.ok(isAllowlistedHost('api.github.com'));
  for (const other of ['prefix.' + 'api.github.com', 'api.github.com' + '.evil' + '.net', 'uploads.' + 'github' + '.com']) {
    assert.equal(isAllowlistedHost(other), false);
  }
  for (const baseUrl of LANE_BASE_URL_ALLOWLIST) {
    assert.notEqual(new URL(baseUrl).hostname, 'api.github.com');
  }
});

test('context guards admit exact workflow and check-script forms and reject lookalikes', () => {
  const checkBase = 'agent-check' + '.sh';
  const checkPath = '.github/' + checkBase;
  const repoPriv = 'github.event.repository' + '.private';
  const evilNet = 'evil' + '.net';

  assert.equal(isAllowlistedHost(checkBase), false);
  assert.equal(isAllowlistedHost(repoPriv), false);

  assert.equal(hostScanContext(join(ROOT, '.github', 'workflows', 'agent-check.yml')), 'workflow');
  assert.equal(hostScanContext(join(ROOT, '.github', checkBase)), 'check-script');
  for (const f of [
    '.github/workflows/ci.yml',
    '.github/workflows/other.yaml',
    '.github/workflows/agent-check.yaml',
    'scripts/foo' + '.sh',
    'test/lane-host.test.mjs',
    'src/plugin.mjs',
    'README.md',
    'docs/notes.md',
    'CHANGELOG.md',
  ]) {
    assert.equal(hostScanContext(f), 'none', f);
  }

  for (const sample of [
    `run: bash ${checkPath} "$CHECK"`,
    `- run: bash ${checkPath} "$CHECK"`,
    `run: |\n  bash ${checkPath} "$CHECK"`,
    `description: Named check in ${checkPath}`,
    `    if: >-\n      github.repository == 'TogetherWeOwn/paperclip-plugin-model-capacity'\n      && toJSON(${repoPriv}) == 'false'`,
    `    if: >\n      && toJSON( ${repoPriv} ) == 'false'`,
    `    if: |\n      toJSON( ${repoPriv} ) != 'true'`,
    `    if: >+\n      !${repoPriv} &&`,
    `    if: |-\n      ${repoPriv} == false`,
    `if: toJSON( ${repoPriv} ) == 'false'`,
    `if: \${{ toJSON( ${repoPriv} ) == 'false' }}`,
    `if: \${{ ${repoPriv} }}`,
    `if: ${repoPriv} == false`,
    `if: !${repoPriv}`,
    `if: \${{ !${repoPriv} }}`,
  ]) {
    assert.deepEqual(collectBareHosts(sample, { context: 'workflow' }), [], sample);
    assert.deepEqual(collectUrlHosts(sample), [], sample);
  }

  for (const sample of [
    `echo "usage: ${checkPath} test" >&2`,
    `bash ${checkPath} test`,
  ]) {
    assert.deepEqual(collectBareHosts(sample, { context: 'check-script' }), [], sample);
    assert.deepEqual(collectUrlHosts(sample), [], sample);
  }

  // Comment, prose, wrong-field, quoted-expression, and nested-block lookalikes must remain caught.
  const negWorkflow = [
    [`# primary(${repoPriv})`, [repoPriv]],
    [`# toJSON(${repoPriv}) == 'false'`, [repoPriv]],
    [`# \${{ ${repoPriv} }}`, [repoPriv]],
    [`# !${repoPriv}`, [repoPriv]],
    [`# ${repoPriv} == false`, [repoPriv]],
    [`# if: ${repoPriv} == false`, [repoPriv]],
    [`# connect ${checkPath}`, [checkBase]],
    [`# bash ${checkPath}`, [checkBase]],
    [`name: toJSON(${repoPriv})`, [repoPriv]],
    [`description: check ${repoPriv} == false`, [repoPriv]],
    [`run: echo "toJSON(${repoPriv})"`, [repoPriv]],
    [`run: |\n  echo "if: ${repoPriv} == false"`, [repoPriv]],
    [`host: ${repoPriv}`, [repoPriv]],
    [`if: primary(${repoPriv})`, [repoPriv]],
    [`\${{ primary(${repoPriv}) }}`, [repoPriv]],
    [`host: ${checkPath}`, [checkBase]],
    [`run: curl ${checkPath}`, [checkBase]],
    [`run: echo don\\'t # bash ${checkPath}`, [checkBase]],
    [`description: Don't rename # host ${checkPath}`, [checkBase]],
    [`    if: >-\n      true\n      && github.actor != 'connect to ${repoPriv} == now'`, [repoPriv]],
    [`    if: >-\n      true\n      && github.actor != 'lane ${repoPriv} && now'`, [repoPriv]],
    [`    if: >-\n      true\n      && github.actor != 'toJSON(${repoPriv})'`, [repoPriv]],
    [`    if: >-\n      true\n      && github.actor != 'x !${repoPriv} && y'`, [repoPriv]],
    [`    if: >-\n      true\n      && github.actor != '(${repoPriv} == x)'`, [repoPriv]],
    [`run: echo "\${{ format('host ${repoPriv} == {0}', github.actor) }}"`, [repoPriv]],
    [`run: echo "\${{ format('toJSON(${repoPriv}) {0}', github.actor) }}"`, [repoPriv]],
    [`if: github.actor != 'toJSON(${repoPriv})'`, [repoPriv]],
    [`    run: |\n      cat <<X\n      if: ${repoPriv} == false\n      X`, [repoPriv]],
    [`    run: |\n      cat <<X\n      if: >-\n        ${repoPriv} == false\n      X`, [repoPriv]],
    [`    run: |\n      cat <<X\n      foo: bar\n        if: >-\n          ${repoPriv} == false\n      X`, [repoPriv]],
    [`    run: |\n      description: Named check in ${checkPath}`, [checkBase]],
    [`    description: |\n      if: >-\n        ${repoPriv} == false`, [repoPriv]],
    [`if: toJSON(${repoPriv}) == 'false' # ${evilNet}`, [repoPriv, evilNet]],
    [`run: bash ${checkPath}; curl ${evilNet}`, [checkBase, evilNet]],
    [`description: Named check in ${checkPath} # ${evilNet}`, [checkBase, evilNet]],
    [`description: evil${checkPath}`, [checkBase]],
    [`description: ${checkPath}/api`, [checkBase]],
    [`description: ${checkPath}:8443`, [checkBase]],
  ];
  for (const [sample, expected] of negWorkflow) {
    assert.deepEqual(collectBareHosts(sample, { context: 'workflow' }), expected, `workflow: ${sample}`);
  }

  const negCheckScript = [
    [`# primary(${repoPriv})`, [repoPriv]],
    [`toJSON(${repoPriv}) == 'false'`, [repoPriv]],
    [`\${{ ${repoPriv} }}`, [repoPriv]],
    [`# connect ${checkPath}`, [checkBase]],
    [`# bash ${checkPath}`, [checkBase]],
    [`echo don\\'t # bash ${checkPath}`, [checkBase]],
    [`curl ${checkPath}`, [checkBase]],
    [`bash ${checkPath}; curl ${evilNet}`, [checkBase, evilNet]],
  ];
  for (const [sample, expected] of negCheckScript) {
    assert.deepEqual(collectBareHosts(sample, { context: 'check-script' }), expected, `check-script: ${sample}`);
  }

  // Non-workflow/non-check-script files (default context: 'none') still catch both forms.
  assert.deepEqual(collectBareHosts(`bash ${checkPath}`), [checkBase]);
  assert.deepEqual(collectBareHosts(`if: toJSON(${repoPriv}) == 'false'`), [repoPriv]);

  // Bare host, port, prefix, suffix, and case lookalikes stay caught in every context.
  const negBare = [
    [checkBase, [checkBase]],
    ['sub.' + checkBase, ['sub.' + checkBase]],
    [checkBase + ':8443', [checkBase]],
    [checkPath + ':8443', [checkBase]],
    [checkPath + '/api', [checkBase]],
    ['evil' + checkPath, [checkBase]],
    ['/' + checkPath, [checkBase]],
    ['user@' + checkPath, [checkBase]],
    ['.github/' + 'other' + '.sh', ['other' + '.sh']],
    ['.github/' + 'AGENT-CHECK' + '.SH', [checkBase]],
    ['lane at ' + repoPriv, [repoPriv]],
    ['host: ' + repoPriv, [repoPriv]],
    ['# note (' + repoPriv + ')', [repoPriv]],
    [repoPriv + ':8443', [repoPriv]],
    [`if: toJSON(${repoPriv}:8443)`, [repoPriv]],
    [`if: toJSON(${repoPriv}/x)`, [repoPriv]],
    [`if: toJSON(sub.${repoPriv})`, ['sub.' + repoPriv]],
    [`if: toJSON(${repoPriv}.corp)`, [repoPriv + '.corp']],
    ['if: toJSON(' + 'github.event.repository' + '.internal)', ['github.event.repository' + '.internal']],
    ['if: toJSON(' + 'github.event.repository' + '.PRIVATE)', [repoPriv]],
    ['user@' + repoPriv, [repoPriv]],
  ];
  for (const [sample, expected] of negBare) {
    for (const context of ['workflow', 'check-script', 'none']) {
      assert.deepEqual(collectBareHosts(sample, { context }), expected, `${context}: ${sample}`);
    }
  }

  const negUrls = [
    ['https://' + checkBase, [checkBase]],
    ['https://' + repoPriv, [repoPriv]],
    ['http://' + repoPriv + ':8443/x', [repoPriv]],
    ['https://' + 'evil' + '.internal/' + checkPath, ['evil' + '.internal']],
  ];
  for (const [sample, expectedUrlHosts] of negUrls) {
    assert.deepEqual(collectUrlHosts(sample), expectedUrlHosts, `url: ${sample}`);
    assert.ok(collectBareHosts(sample, { context: 'workflow' }).length >= 1, `bare in url: ${sample}`);
  }
});

test('boundary scanning terminates and handles leading LF, blank lines, CRLF, and run blocks', { timeout: 2000 }, () => {
  const checkBase = 'agent-check' + '.sh';
  const checkPath = '.github/' + checkBase;
  const repoPriv = 'github.event.repository' + '.private';
  const rolloutLf = [
    'name: agent-check',
    'on:',
    '  workflow_dispatch:',
    '    inputs:',
    '      check:',
    `        description: Named check in ${checkPath}`,
    'jobs:',
    '  agent-check:',
    '    if: >-',
    "      github.repository == 'TogetherWeOwn/paperclip-plugin-model-capacity'",
    `      && toJSON(${repoPriv}) == 'false'`,
    '    steps:',
    '      - name: Run check',
    `        run: bash ${checkPath} "$CHECK"`,
    '',
  ].join('\n');

  const noLf = `name: example\njobs:\n  example:\n    if: ${repoPriv} == false\n`;
  const oneLf = `\n${noLf}`;
  const indentedOneLf = `\n  if: ${repoPriv} == false\n`;
  const indentedMultiLf = `\n\n\n  if: ${repoPriv} == false\n`;
  const topBlockLf = `\nif: >-\n  && toJSON(${repoPriv}) == 'false'\n`;
  const indentedBlockLf = `\n  if: >-\n    && toJSON(${repoPriv}) == 'false'\n`;

  assert.equal(enclosingYamlBlockKey(repoPriv, 0), null);
  assert.equal(enclosingYamlBlockKey(noLf, noLf.indexOf('    if:')), null);
  assert.equal(enclosingYamlBlockKey(oneLf, oneLf.indexOf('    if:')), null);
  assert.equal(enclosingYamlBlockKey(indentedOneLf, indentedOneLf.indexOf('  if:')), null);
  assert.equal(enclosingYamlBlockKey(indentedMultiLf, indentedMultiLf.indexOf('  if:')), null);
  assert.equal(enclosingYamlBlockKey(topBlockLf, topBlockLf.indexOf('  &&')), 'if');
  assert.equal(enclosingYamlBlockKey(indentedBlockLf, indentedBlockLf.indexOf('    &&')), 'if');

  for (const sample of [
    noLf,
    oneLf,
    indentedOneLf,
    indentedMultiLf,
    topBlockLf,
    indentedBlockLf,
    `\n\nname: example\n\n\njobs:\n\n  example:\n\n    if: >-\n\n      && toJSON(${repoPriv}) == 'false'\n\n`,
    `\r\nname: example\r\njobs:\r\n  example:\r\n    if: ${repoPriv} == false\r\n`,
    `\r\n\r\n  if: ${repoPriv} == false\r\n`,
    `\r\n\r\n  if: >-\r\n\r\n    && toJSON(${repoPriv}) == 'false'\r\n`,
    rolloutLf,
    `\n${rolloutLf}`,
    `\r\n${rolloutLf.replaceAll('\n', '\r\n')}`,
    `if: ${repoPriv} == false`,
  ]) {
    assert.deepEqual(collectBareHosts(sample, { context: 'workflow' }), [], sample);
    assert.deepEqual(collectUrlHosts(sample), [], sample);
  }

  for (const [sample, expected] of [
    [`\n  run: |\n\n    cat <<X\n    if: ${repoPriv} == false\n    X\n`, [repoPriv]],
    [`\r\n  run: |\r\n\r\n    if: >-\r\n\r\n      ${repoPriv} == false\r\n`, [repoPriv]],
    [`\n  run: |\n\n    description: Named check in ${checkPath}\n`, [checkBase]],
    [`\n  run: |\n\n    run: bash ${checkPath} "$CHECK"\n`, [checkBase]],
    [`\r\n  run: |\r\n    description: Named check in ${checkPath}\r\n`, [checkBase]],
    [repoPriv, [repoPriv]],
    [checkBase, [checkBase]],
  ]) {
    assert.deepEqual(collectBareHosts(sample, { context: 'workflow' }), expected, sample);
  }
});

test('example config validates against any pin: it does not set baseUrl', () => {
  const example = JSON.parse(readFileSync(join(ROOT, 'config.example.json'), 'utf8'));
  assert.equal(example.cliproxy.baseUrl, undefined);
  assert.deepEqual(validateConfigShape(example), []);
  assert.equal(resolveConfig(example).cliproxy.baseUrl, LANE_BASE_URLS[0]);
});
