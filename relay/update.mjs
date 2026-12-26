import { createHash } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const repository = 'dankhole/quarterdeck';
const assetName = 'quarterdeck-relay.json';
const markerName = 'quarterdeck-relay-staged.json';
const assetHosts = new Set([
  'release-assets.githubusercontent.com',
  'objects.githubusercontent.com',
  'github-releases.githubusercontent.com',
]);
const redirectStatuses = new Set([301, 302, 303, 307, 308]);
const maxRedirects = 2;
const metadataLimit = 1024 * 1024;
const bundleLimit = 2 * 1024 * 1024;
const downloadTimeoutMs = 30_000;
const versionPattern = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-([a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*))?$/u;
const canceledDownload = 'The release download timed out or was canceled.';
// Schema 1 stages exactly these files; changes require updating the bundle producer and consumer.
const requiredFiles = new Set(['package.json', 'package-lock.json', 'start.js', 'relay.js', 'config.js', 'install.js', 'update.mjs']);
const usage = 'Usage: node update.mjs --version <[v]X.Y.Z[-prerelease]|latest> --stage-dir <existing-directory>';

function parseVersion(value) {
  const match = typeof value === 'string' && value.length <= 128 && versionPattern.exec(value);
  if (!match || match[1]?.split('.').some((part) => /^0\d+$/u.test(part))) {
    throw new Error('Expected an explicit release version (X.Y.Z or X.Y.Z-prerelease), or latest.');
  }
  return { version: value, prerelease: match[1] !== undefined };
}

function assetRedirect(location) {
  try {
    if (!location || location.length > 8192 || /[\s\\#]/u.test(location)) throw new Error();
    const url = new URL(location);
    if (!assetHosts.has(url.hostname) || !location.startsWith(`https://${url.hostname}/`)) throw new Error();
    return url.href;
  } catch {
    // GitHub's redirect may contain a signed query string. Never print it.
    throw new Error('The relay asset redirected outside the approved HTTPS asset hosts.');
  }
}

async function download(url, { limit, label, headers, fetchImpl, signal, allowRedirects = false }) {
  for (let redirects = 0; ; redirects++) {
    if (signal.aborted) throw new Error(canceledDownload);
    let response;
    try {
      response = await fetchImpl(url, { headers, signal, redirect: 'manual', credentials: 'omit' });
    } catch {
      throw new Error(signal.aborted ? canceledDownload : `Could not fetch ${label}.`);
    }
    const body = response.body;
    const length = response.headers.get('content-length');
    if (allowRedirects && redirectStatuses.has(response.status)) {
      void body?.cancel().catch(() => {});
      if (redirects >= maxRedirects) throw new Error('The relay asset exceeded its redirect limit.');
      url = assetRedirect(response.headers.get('location'));
      continue;
    }
    if (response.status !== 200 || !body) {
      void body?.cancel().catch(() => {});
      throw new Error(`Could not fetch ${label} (HTTP ${response.status}).`);
    }
    if (length !== null && (!/^\d+$/u.test(length) || Number(length) > limit)) {
      void body.cancel().catch(() => {});
      throw new Error(`${label} exceeded its size limit or returned an invalid size.`);
    }
    const contents = Buffer.allocUnsafe(limit);
    const reader = body.getReader();
    let bytes = 0;
    try {
      for (;;) {
        let chunk;
        try {
          chunk = await reader.read();
        } catch {
          throw new Error(signal.aborted ? canceledDownload : `Could not read ${label}.`);
        }
        if (chunk.done) break;
        if (chunk.value.byteLength > limit - bytes) throw new Error(`${label} exceeded its size limit.`);
        contents.set(chunk.value, bytes);
        bytes += chunk.value.byteLength;
      }
      return contents.subarray(0, bytes);
    } finally {
      void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
}

function decodeObject(bytes, label) {
  try {
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {
    // Reject malformed UTF-8 and JSON without echoing downloaded data.
  }
  throw new Error(`${label} must be a UTF-8 JSON object.`);
}

function selectAsset(release, requested) {
  if (release.draft !== false || typeof release.prerelease !== 'boolean' ||
      typeof release.published_at !== 'string' || !Number.isFinite(Date.parse(release.published_at))) {
    throw new Error('The requested release is not a published GitHub release.');
  }
  if (release.immutable !== true) throw new Error('The published GitHub release is not marked immutable.');
  if (typeof release.tag_name !== 'string' || !release.tag_name.startsWith('v')) {
    throw new Error('The GitHub release tag is invalid.');
  }
  const { version, prerelease } = parseVersion(release.tag_name.slice(1));
  if (release.prerelease !== prerelease || (requested === 'latest' ? prerelease : requested !== version)) {
    throw new Error('The GitHub release tag or prerelease status does not match the requested release.');
  }
  const assets = Array.isArray(release.assets) ? release.assets.filter((asset) => asset?.name === assetName) : [];
  if (assets.length !== 1 || assets[0].state !== 'uploaded') {
    throw new Error(`The release must contain exactly one uploaded ${assetName} asset.`);
  }
  const { browser_download_url: url, digest, size } = assets[0];
  if (url !== `https://github.com/${repository}/releases/download/v${version}/${assetName}`) {
    throw new Error('The relay asset URL does not match the official release.');
  }
  if (typeof digest !== 'string' || !/^sha256:[a-f0-9]{64}$/u.test(digest)) {
    throw new Error('The GitHub release asset is missing a valid SHA-256 digest.');
  }
  if (!Number.isSafeInteger(size) || size <= 0 || size > bundleLimit) {
    throw new Error('The GitHub release asset size is invalid or exceeds its size limit.');
  }
  return { url, digest, size, version };
}

function decodeBundle(bytes, version) {
  const bundle = decodeObject(bytes, 'The relay bundle');
  if (Object.keys(bundle).length !== 4 || bundle.schema !== 1 || bundle.version !== version ||
      typeof bundle.sourceSha !== 'string' || !/^[a-f0-9]{40}$/u.test(bundle.sourceSha) ||
      !bundle.files || typeof bundle.files !== 'object' || Array.isArray(bundle.files)) {
    throw new Error('The relay bundle schema, version, or source metadata is invalid.');
  }
  const files = new Map();
  for (const [name, encoded] of Object.entries(bundle.files)) {
    if (!requiredFiles.has(name)) throw new Error('The relay bundle contains a disallowed filename.');
    if (typeof encoded !== 'string' || !encoded) throw new Error('The relay bundle contains invalid file data.');
    const contents = Buffer.from(encoded, 'base64');
    if (contents.toString('base64') !== encoded) throw new Error('The relay bundle contains invalid file data.');
    files.set(name, contents);
  }
  if (files.size !== requiredFiles.size) throw new Error('The relay bundle is missing required files.');
  decodeObject(files.get('package.json'), 'The relay package manifest');
  decodeObject(files.get('package-lock.json'), 'The relay package lockfile');
  return { files, sourceSha: bundle.sourceSha };
}

async function trustedStageRoot(path) {
  if (typeof path !== 'string' || !path || path.startsWith('-')) {
    throw new Error('Specify an existing staging directory with --stage-dir.');
  }
  const requested = resolve(path);
  const entry = await lstat(requested);
  const canonical = await realpath(requested);
  if (!entry.isDirectory() || relative(requested, canonical) !== '') {
    throw new Error('The staging directory must be a real directory without symlink components.');
  }
  return canonical;
}

async function matchesStagedFiles(directory, files) {
  if (!(await lstat(directory)).isDirectory()) return false;
  const entries = new Set(await readdir(directory));
  if (entries.size !== files.size) return false;
  for (const [name, bytes] of files) {
    if (!entries.has(name)) return false;
    const path = join(directory, name);
    const info = await lstat(path);
    if (!info.isFile() || info.nlink !== 1 || info.size !== bytes.length || !(await readFile(path)).equals(bytes)) {
      return false;
    }
  }
  return true;
}

async function stageFiles(directory, files) {
  try {
    await mkdir(directory, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (await matchesStagedFiles(directory, files)) return 'already-staged';
    throw new Error('The version directory is occupied and is not a pristine, completed stage; nothing was changed.');
  }
  try {
    for (const [name, bytes] of files) {
      await writeFile(join(directory, name), bytes, { flag: 'wx', mode: 0o600, flush: true });
    }
  } catch (error) {
    // Never delete or overwrite unknown content. An interrupted or failed write can leave a partial directory.
    const reason = error.code ? ` (${error.code})` : '';
    throw new Error(`Could not finish writing the new version directory${reason}. Do not activate it; inspect it before retrying.`);
  }
  return 'staged';
}

export async function stageRelayRelease({ version: input, stageDir, fetchImpl = fetch, signal: abortSignal }) {
  const exact = typeof input === 'string' && input.startsWith('v') ? input.slice(1) : input;
  const requested = input === 'latest' ? input : parseVersion(exact).version;
  const root = await trustedStageRoot(stageDir);
  const deadline = AbortSignal.timeout(downloadTimeoutMs);
  const signal = abortSignal ? AbortSignal.any([deadline, abortSignal]) : deadline;
  const endpoint = requested === 'latest' ? 'latest' : `tags/v${requested}`;
  const metadata = await download(`https://api.github.com/repos/${repository}/releases/${endpoint}`, {
    limit: metadataLimit, label: 'the release metadata', fetchImpl, signal,
    headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
  });
  const { url, digest, size, version } = selectAsset(decodeObject(metadata, 'The release metadata'), requested);
  const bytes = await download(url, {
    limit: size, label: 'the relay asset', fetchImpl, signal, allowRedirects: true,
    headers: { Accept: 'application/octet-stream' },
  });
  if (bytes.length !== size || `sha256:${createHash('sha256').update(bytes).digest('hex')}` !== digest) {
    throw new Error('The relay asset does not match the published size or SHA-256 digest.');
  }
  const { files, sourceSha } = decodeBundle(bytes, version);
  // The operator-owned root must not be shared with untrusted writers, and must not be relocated during staging.
  await trustedStageRoot(root);
  if (abortSignal?.aborted) throw new Error(canceledDownload);
  const directory = join(root, `v${version}`);
  // The local marker is never accepted from the bundle. Append it so it is written last, then require
  // its exact bytes on future verifications. An absent or partial marker is not a completed stage.
  files.set(markerName, Buffer.from(`${JSON.stringify({ schema: 1, version, sourceSha, digest })}\n`));
  const status = await stageFiles(directory, files);
  return { status, version, sourceSha, digest, directory };
}

async function main(args) {
  if (args.length === 1 && args[0] === '--help') {
    console.log(usage);
    return;
  }
  const names = new Set([args[0], args[2]]);
  if (args.length !== 4 || !names.has('--version') || !names.has('--stage-dir')) throw new Error(usage);
  const options = new Map([[args[0], args[1]], [args[2], args[3]]]);
  const result = await stageRelayRelease({ version: options.get('--version'), stageDir: options.get('--stage-dir') });
  console.log(JSON.stringify(result));
}

if (import.meta.main ?? (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url)) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(`Relay staging failed: ${error.message}`);
    process.exitCode = 1;
  }
}
