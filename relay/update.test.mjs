import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { link, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { stageRelayRelease } from './update.mjs';

const api = 'https://api.github.com/repos/dankhole/quarterdeck/releases';
const cdn = 'https://release-assets.githubusercontent.com/github-production-release-asset/123/abcdef?sig=signed';
const sourceSha = '0123456789abcdef'.repeat(2) + '01234567';
const assetName = 'quarterdeck-relay.json';
const markerName = 'quarterdeck-relay-staged.json';
const updater = fileURLToPath(new URL('./update.mjs', import.meta.url));
const relayFiles = {
  'package.json': '{"name":"quarterdeck-companion-relay"}\n',
  'package-lock.json': '{"lockfileVersion":3}\n',
  'start.js': 'console.log("never run by the staging tool");\n',
  'relay.js': 'export {};\n',
  'config.js': 'export {};\n',
  'install.js': 'export {};\n',
  'update.mjs': 'export {};\n',
};

function fixture(version = '1.2.3', changeBundle = () => {}) {
  const bundle = {
    schema: 1, version, sourceSha,
    files: Object.fromEntries(Object.entries(relayFiles).map(([name, contents]) => [name, Buffer.from(contents).toString('base64')])),
  };
  changeBundle(bundle);
  const bytes = Buffer.from(JSON.stringify(bundle));
  const asset = {
    name: assetName, state: 'uploaded', size: bytes.length,
    digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
    browser_download_url: `https://github.com/dankhole/quarterdeck/releases/download/v${version}/${assetName}`,
  };
  const release = {
    draft: false, immutable: true, prerelease: version.includes('-'), published_at: '2026-01-01T00:00:00Z',
    tag_name: `v${version}`, assets: [asset],
  };
  return { bytes, asset, release };
}

async function stageRoot(t) {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'quarterdeck-relay-update-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function fakeGitHub({ release, asset, bytes }, { endpoint = `tags/${release.tag_name}`, reply = () => new Response(bytes) } = {}) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    if (url === `${api}/${endpoint}`) return Response.json(release);
    if (url === asset.browser_download_url || url === cdn) return reply(url);
    throw new Error('Unexpected fake fetch URL');
  };
  return { calls, fetchImpl };
}

async function rejectWithoutStaging(t, options, message) {
  const stageDir = await stageRoot(t);
  await assert.rejects(stageRelayRelease({ version: '1.2.3', stageDir, ...options }), message);
  assert.deepEqual(await readdir(stageDir), []);
}

function redirect(location) {
  return new Response(null, { status: 302, headers: { Location: location } });
}

function completionMarker(version, digest) {
  return `${JSON.stringify({ schema: 1, version, sourceSha, digest })}\n`;
}

test('stages exact prerelease bytes after a GitHub CDN redirect and leaves the old release alone', async (t) => {
  const stageDir = await stageRoot(t);
  const old = join(stageDir, 'v1.2.2');
  await mkdir(old);
  await writeFile(join(old, 'start.js'), 'old release');
  const version = '1.2.3-rc.1';
  const data = fixture(version);
  const { fetchImpl, calls } = fakeGitHub(data, { reply: (url) => url === cdn ? new Response(data.bytes) : redirect(cdn) });
  const directory = join(stageDir, `v${version}`);
  assert.deepEqual(await stageRelayRelease({ version: `v${version}`, stageDir, fetchImpl }), {
    status: 'staged', version, sourceSha, digest: data.asset.digest, directory,
  });
  assert.deepEqual(calls.map(({ url }) => url), [`${api}/tags/v${version}`, data.asset.browser_download_url, cdn]);
  for (const { options } of calls) {
    assert.equal(options.redirect, 'manual');
    assert.equal(options.credentials, 'omit');
    assert.equal(new Headers(options.headers).has('authorization'), false);
    assert.equal(options.signal, calls[0].options.signal);
  }
  assert.deepEqual(new Set(await readdir(directory)), new Set([...Object.keys(relayFiles), markerName]));
  assert.equal(await readFile(join(directory, markerName), 'utf8'), completionMarker(version, data.asset.digest));
  for (const [name, bytes] of Object.entries(relayFiles)) assert.equal(await readFile(join(directory, name), 'utf8'), bytes);
  assert.equal(await readFile(join(old, 'start.js'), 'utf8'), 'old release');
});

test('latest explicitly selects stable and an exact existing stage can be verified without changes', async (t) => {
  const stageDir = await stageRoot(t);
  const data = fixture();
  const { fetchImpl, calls } = fakeGitHub(data, { endpoint: 'latest' });
  const options = { version: 'latest', stageDir, fetchImpl };
  assert.equal((await stageRelayRelease(options)).status, 'staged');
  const result = await stageRelayRelease(options);
  assert.equal(result.status, 'already-staged');
  assert.equal(result.version, '1.2.3');
  assert.deepEqual(calls.map(({ url }) => url), [
    `${api}/latest`, data.asset.browser_download_url, `${api}/latest`, data.asset.browser_download_url,
  ]);
});

test('invalid or missing version requests make no network calls', async (t) => {
  const stageDir = await stageRoot(t);
  let calls = 0;
  const fetchImpl = async () => { calls++; };
  for (const version of [undefined, '', 'LATEST', '1.2', '01.2.3', '1.2.3-rc.01', '1.2.3+meta', '1.2.3/../4', '1.2.3\n', '1.2.3 --exec']) {
    await assert.rejects(stageRelayRelease({ version, stageDir, fetchImpl }), /explicit release version/);
  }
  assert.equal(calls, 0);
  assert.deepEqual(await readdir(stageDir), []);
});

test('rejects draft, unpublished, mutable, mismatched or ambiguous release metadata before downloading bytes', async (t) => {
  const cases = [
    ['draft', ({ release }) => { release.draft = true; }, /published GitHub release/],
    ['unpublished', ({ release }) => { release.published_at = null; }, /published GitHub release/],
    ['missing immutability', ({ release }) => { delete release.immutable; }, /not marked immutable/],
    ['mutable', ({ release }) => { release.immutable = false; }, /not marked immutable/],
    ['immutability string', ({ release }) => { release.immutable = 'true'; }, /not marked immutable/],
    ['wrong tag', ({ release }) => { release.tag_name = 'v1.2.4'; }, /does not match/],
    ['wrong release type', ({ release }) => { release.prerelease = true; }, /does not match/],
    ['missing asset', ({ release }) => { release.assets = []; }, /exactly one uploaded/],
    ['duplicate asset', ({ release, asset }) => { release.assets.push(asset); }, /exactly one uploaded/],
    ['incomplete upload', ({ asset }) => { asset.state = 'new'; }, /exactly one uploaded/],
    ['other repository', ({ asset }) => { asset.browser_download_url = asset.browser_download_url.replace('/dankhole/', '/not-dankhole/'); }, /official release/],
    ['unexpected signed query', ({ asset }) => { asset.browser_download_url += '?token=secret'; }, /official release/],
    ['missing digest', ({ asset }) => { delete asset.digest; }, /valid SHA-256 digest/],
    ['wrong digest algorithm', ({ asset }) => { asset.digest = asset.digest.replace('sha256:', 'sha1:'); }, /valid SHA-256 digest/],
    ['oversized asset', ({ asset }) => { asset.size = 3 * 1024 * 1024; }, /exceeds its size limit/],
  ];
  for (const [name, change, message] of cases) {
    await t.test(name, async (sub) => {
      const data = fixture();
      change(data);
      const { calls, fetchImpl } = fakeGitHub(data, { endpoint: 'tags/v1.2.3' });
      await rejectWithoutStaging(sub, { fetchImpl }, message);
      assert.equal(calls.length, 1);
    });
  }
  await t.test('latest never selects a prerelease', async (sub) => {
    const { calls, fetchImpl } = fakeGitHub(fixture('1.2.3-rc.1'), { endpoint: 'latest' });
    await rejectWithoutStaging(sub, { version: 'latest', fetchImpl }, /does not match/);
    assert.equal(calls.length, 1);
  });
});

test('rejects unsafe redirects and bounds fetch count', async (t) => {
  for (const location of [
    'https://github.com/dankhole/quarterdeck/releases',
    'https://release-assets.githubusercontent.com.example.net/file',
    'http://release-assets.githubusercontent.com/file',
    'https://someone@release-assets.githubusercontent.com/file',
    'https://release-assets.githubusercontent.com:444/file',
    'https://release-assets.githubusercontent.com/file#secret',
  ]) {
    await t.test(location, async (sub) => {
      const { calls, fetchImpl } = fakeGitHub(fixture(), { reply: () => redirect(location) });
      await rejectWithoutStaging(sub, { fetchImpl }, /outside the approved HTTPS asset hosts/);
      assert.equal(calls.length, 2);
    });
  }
  await t.test('API redirects are not followed', async (sub) => {
    const urls = [];
    const fetchImpl = async (url) => { urls.push(url); return redirect(cdn); };
    await rejectWithoutStaging(sub, { fetchImpl }, /HTTP 302/);
    assert.deepEqual(urls, [`${api}/tags/v1.2.3`]);
  });
  await t.test('asset redirect loops stop after two redirects', async (sub) => {
    const { calls, fetchImpl } = fakeGitHub(fixture(), { reply: () => redirect(cdn) });
    await rejectWithoutStaging(sub, { fetchImpl }, /redirect limit/);
    assert.equal(calls.length, 4);
  });
});

test('bounded downloads fail closed on oversized streams, tampering, truncation and cancellation', async (t) => {
  await t.test('asset response larger than declared by GitHub', async (sub) => {
    const data = fixture();
    const { fetchImpl } = fakeGitHub(data, {
      reply: () => new Response(new ReadableStream({ start(controller) { controller.enqueue(Buffer.alloc(data.asset.size + 1)); controller.close(); } })),
    });
    await rejectWithoutStaging(sub, { fetchImpl }, /exceeded its size limit/);
  });
  await t.test('oversized metadata content length', async (sub) => {
    const fetchImpl = async () => new Response('{}', { headers: { 'Content-Length': 2 * 1024 * 1024 } });
    await rejectWithoutStaging(sub, { fetchImpl }, /exceeded its size limit/);
  });
  await t.test('same-length tampered bytes', async (sub) => {
    const data = fixture();
    const changed = Buffer.from(data.bytes);
    changed[1] = 0;
    const { fetchImpl } = fakeGitHub(data, { reply: () => new Response(changed) });
    await rejectWithoutStaging(sub, { fetchImpl }, /SHA-256 digest/);
  });
  await t.test('truncated asset', async (sub) => {
    const data = fixture();
    const { fetchImpl } = fakeGitHub(data, { reply: () => new Response(data.bytes.subarray(1)) });
    await rejectWithoutStaging(sub, { fetchImpl }, /published size/);
  });
  await t.test('cancellation reaches the in-progress body', async (sub) => {
    const abort = new AbortController();
    const data = fixture();
    const fetchImpl = async (url, { signal }) => {
      if (url.startsWith(api)) return Response.json(data.release);
      return new Response(new ReadableStream({
        start(controller) {
          signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
          abort.abort();
        },
      }));
    };
    await rejectWithoutStaging(sub, { fetchImpl, signal: abort.signal }, /timed out or was canceled/);
  });
});

test('even a digest-matching asset must validate completely before staging', async (t) => {
  const cases = [
    ['wrong schema', (bundle) => { bundle.schema = 2; }, /source metadata is invalid/],
    ['mismatched version', (bundle) => { bundle.version = '1.2.4'; }, /source metadata is invalid/],
    ['malformed source SHA', (bundle) => { bundle.sourceSha = sourceSha.toUpperCase(); }, /source metadata is invalid/],
    ...Object.keys(relayFiles).map((name) => [
      `missing ${name}`, (bundle) => { delete bundle.files[name]; }, /missing required files/,
    ]),
    ['invalid base64', (bundle) => { bundle.files['start.js'] = 'Zg==\n'; }, /invalid file data/],
    ['invalid manifest', (bundle) => { bundle.files['package.json'] = 'AA=='; }, /manifest must be a UTF-8 JSON object/],
    ['file map not an object', (bundle) => { bundle.files = []; }, /source metadata is invalid/],
    ...['../escape.js', '..\\escape.js', '/relay.js', 'relay.js:stream', 'package.json.', 'RUN.js', 'relay.test.js', '.env', 'other.mjs', 'node_modules/ws/index.js', markerName].map((name) => [
      name, (bundle) => { bundle.files[name] = 'Zg=='; }, /disallowed filename/,
    ]),
  ];
  for (const [name, change, message] of cases) {
    await t.test(name, async (sub) => {
      const { fetchImpl } = fakeGitHub(fixture('1.2.3', change));
      await rejectWithoutStaging(sub, { fetchImpl }, message);
    });
  }
});

test('refuses existing directories with incomplete, edited, or linked entries without overwriting', async (t) => {
  const stageDir = await stageRoot(t);
  const { fetchImpl } = fakeGitHub(fixture());
  const options = { version: '1.2.3', stageDir, fetchImpl };
  const destination = join(stageDir, 'v1.2.3');
  await mkdir(destination);
  await assert.rejects(stageRelayRelease(options), /is occupied/);
  assert.deepEqual(await readdir(destination), []);
  await rm(destination, { recursive: true });
  await stageRelayRelease(options);
  const file = join(destination, 'start.js');
  await writeFile(file, 'manual change');
  await assert.rejects(stageRelayRelease(options), /is occupied/);
  assert.equal(await readFile(file, 'utf8'), 'manual change');
  await rm(file);
  const outside = join(stageDir, 'file.js');
  await writeFile(outside, relayFiles['start.js']);
  await link(outside, file);
  await assert.rejects(stageRelayRelease(options), /is occupied/);
  assert.equal(await readFile(outside, 'utf8'), relayFiles['start.js']);
});

test('a partial stage or a missing, truncated, or mismatched marker is never completed on retry', async (t) => {
  const stageDir = await stageRoot(t);
  const data = fixture();
  const { fetchImpl } = fakeGitHub(data);
  const options = { version: '1.2.3', stageDir, fetchImpl };
  const directory = join(stageDir, 'v1.2.3');
  const marker = join(directory, markerName);
  await mkdir(directory);
  for (const [name, bytes] of Object.entries(relayFiles)) await writeFile(join(directory, name), bytes);
  await assert.rejects(stageRelayRelease(options), /is occupied/);
  await assert.rejects(lstat(marker), { code: 'ENOENT' });
  const expected = completionMarker('1.2.3', data.asset.digest);
  for (const contents of [expected.slice(0, -7), completionMarker('1.2.3', `sha256:${'f'.repeat(64)}`)]) {
    await writeFile(marker, contents, { flag: 'wx' });
    await assert.rejects(stageRelayRelease(options), /is occupied/);
    assert.equal(await readFile(marker, 'utf8'), contents);
    await rm(marker);
  }
  await writeFile(marker, expected, { flag: 'wx' });
  await rm(join(directory, 'install.js'));
  await assert.rejects(stageRelayRelease(options), /is occupied/);
  await assert.rejects(lstat(join(directory, 'install.js')), { code: 'ENOENT' });
  assert.equal(await readFile(marker, 'utf8'), expected);
});

test('rejects a linked completion marker without altering its target', async (t) => {
  const stageDir = await stageRoot(t);
  const outside = await stageRoot(t);
  const data = fixture();
  const { fetchImpl } = fakeGitHub(data);
  const options = { version: '1.2.3', stageDir, fetchImpl };
  const { directory } = await stageRelayRelease(options);
  const marker = join(directory, markerName);
  const target = join(outside, markerName);
  const expected = completionMarker('1.2.3', data.asset.digest);
  await writeFile(target, expected);
  await rm(marker);
  try {
    await symlink(target, marker, 'file');
  } catch (error) {
    if (process.platform !== 'win32' || !['EACCES', 'EPERM'].includes(error.code)) throw error;
    await symlink(outside, marker, 'junction');
  }
  await assert.rejects(stageRelayRelease(options), /is occupied/);
  assert.equal((await lstat(marker)).isSymbolicLink(), true);
  assert.equal(await readFile(target, 'utf8'), expected);
});

test('a prepared release with a real node_modules directory is occupied, not already-staged', async (t) => {
  const stageDir = await stageRoot(t);
  const { fetchImpl } = fakeGitHub(fixture());
  const options = { version: '1.2.3', stageDir, fetchImpl };
  const { directory } = await stageRelayRelease(options);
  const dependencies = join(directory, 'node_modules');
  await mkdir(dependencies);
  await assert.rejects(stageRelayRelease(options), /is occupied/);
  assert.deepEqual(await readdir(dependencies), []);
});

test('concurrent conflicting stages produce exactly one intact payload and completion marker', { timeout: 5000 }, async (t) => {
  const stageDir = await stageRoot(t);
  const version = '1.2.3';
  const variants = [fixture(), fixture(version, (bundle) => {
    for (const name of ['start.js', 'relay.js']) {
      bundle.files[name] = Buffer.from(`${relayFiles[name]}// second verified payload\n`).toString('base64');
    }
  })];
  const { promise: bothDownloaded, resolve: releaseDownloads } = Promise.withResolvers();
  let downloads = 0;
  const results = await Promise.allSettled(variants.map((data) => {
    const { fetchImpl } = fakeGitHub(data, { reply: async () => {
      if (++downloads === 2) releaseDownloads();
      await bothDownloaded;
      return new Response(data.bytes);
    } });
    return stageRelayRelease({ version, stageDir, fetchImpl });
  }));
  const successes = results.filter(({ status }) => status === 'fulfilled');
  const failures = results.filter(({ status }) => status === 'rejected');
  assert.equal(successes.length, 1);
  assert.equal(failures.length, 1);
  assert.match(failures[0].reason.message, /is occupied/);
  const { status, digest, directory } = successes[0].value;
  assert.equal(status, 'staged');
  const winner = variants.find(({ asset }) => asset.digest === digest);
  assert.ok(winner);
  assert.equal(await readFile(join(directory, markerName), 'utf8'), completionMarker(version, digest));
  assert.deepEqual(new Set(await readdir(directory)), new Set([...Object.keys(relayFiles), markerName]));
  for (const [name, encoded] of Object.entries(JSON.parse(winner.bytes).files)) {
    assert.deepEqual(await readFile(join(directory, name)), Buffer.from(encoded, 'base64'));
  }
});

test('rejects symlink or junction roots and destinations', async (t) => {
  const stageDir = await stageRoot(t);
  const outside = await stageRoot(t);
  const type = process.platform === 'win32' ? 'junction' : 'dir';
  const alias = join(stageDir, 'alias');
  await symlink(outside, alias, type);
  const { calls, fetchImpl } = fakeGitHub(fixture());
  await assert.rejects(stageRelayRelease({ version: '1.2.3', stageDir: alias, fetchImpl }), /without symlink components/);
  await mkdir(join(outside, 'nested'));
  await assert.rejects(stageRelayRelease({ version: '1.2.3', stageDir: join(alias, 'nested'), fetchImpl }), /without symlink components/);
  assert.equal(calls.length, 0);
  await symlink(outside, join(stageDir, 'v1.2.3'), type);
  await assert.rejects(stageRelayRelease({ version: '1.2.3', stageDir, fetchImpl }), /is occupied/);
  assert.deepEqual(await readdir(outside), ['nested']);
});

test('CLI supports help and refuses implicit requests', () => {
  const help = spawnSync(process.execPath, [updater, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--version .* --stage-dir/);
  assert.equal(help.stderr, '');
  const invalid = spawnSync(process.execPath, [updater], { encoding: 'utf8' });
  assert.equal(invalid.status, 1);
  assert.equal(invalid.stdout, '');
  assert.match(invalid.stderr, /Usage:/);
});

test('CLI stages on a fake fetch and prints a machine-readable result', async (t) => {
  const stageDir = join(await stageRoot(t), 'operator staging dir');
  await mkdir(stageDir);
  const { release, asset, bytes } = fixture();
  const preload = `globalThis.fetch = async (url) => {
    if (url === ${JSON.stringify(`${api}/tags/v1.2.3`)}) return Response.json(${JSON.stringify(release)});
    if (url === ${JSON.stringify(asset.browser_download_url)}) return new Response(Buffer.from(${JSON.stringify(bytes.toString('base64'))}, 'base64'));
    throw new Error('Unexpected fetch');
  };`;
  const child = spawnSync(process.execPath, [
    '--import', `data:text/javascript,${encodeURIComponent(preload)}`,
    updater, '--stage-dir', stageDir, '--version', '1.2.3',
  ], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stderr, '');
  assert.deepEqual(JSON.parse(child.stdout), {
    status: 'staged', version: '1.2.3', digest: asset.digest, sourceSha, directory: join(stageDir, 'v1.2.3'),
  });
});
