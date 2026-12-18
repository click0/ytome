/**
 * Тег релізу для версії з package.json і чи він уже є — для автоматичного
 * релізу після мерджу в main (.github/workflows/auto-release.yml).
 *
 * Тег: vX.Y для X.Y.0 (як v0.99), інакше vX.Y.Z (v0.99.1, v1.0.0-rc.1).
 * Наявним вважається і vX.Y, і vX.Y.0 — обидва check-version приймає для X.Y.0.
 *
 *   node scripts/release-tag.mjs                  # друкує тег і чи він є
 *   node scripts/release-tag.mjs --github-output  # + version/tag/exists у $GITHUB_OUTPUT
 */
import { readFileSync, appendFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const SEMVER = /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?$/;

/** 0.99.0 → v0.99; 0.99.1 → v0.99.1; 1.0.0-rc.1 → v1.0.0-rc.1 */
export function releaseTag(version) {
  const m = SEMVER.exec(version);
  if (!m) throw new Error(`not a semver version: ${version}`);
  const [, major, minor, patch, pre] = m;
  return patch === '0' && !pre ? `v${major}.${minor}` : `v${version}`;
}

/** Теги, якими ця версія вже могла бути випущена */
export function tagCandidates(version) {
  const tag = releaseTag(version);
  return tag === `v${version}` ? [tag] : [tag, `v${version}`];
}

/** Наявний тег версії серед `tags` (імена без refs/tags/) або null */
export function findReleaseTag(version, tags) {
  const have = new Set(tags);
  return tagCandidates(version).find(t => have.has(t)) ?? null;
}

/** Імена тегів з виводу `git ls-remote --tags --refs` */
export function parseLsRemote(text) {
  return text.split('\n')
    .map(line => line.split('\t')[1] ?? '')
    .filter(ref => ref.startsWith('refs/tags/'))
    .map(ref => ref.slice('refs/tags/'.length));
}

function main() {
  const version = JSON.parse(readFileSync('package.json', 'utf8')).version;
  const tag = releaseTag(version);
  const remote = execFileSync('git', ['ls-remote', '--tags', '--refs', 'origin'], { encoding: 'utf8' });
  const existing = findReleaseTag(version, parseLsRemote(remote));

  console.log(existing
    ? `version ${version}: already released as ${existing}`
    : `version ${version}: no tag yet, release as ${tag}`);

  if (process.argv.includes('--github-output')) {
    const out = process.env.GITHUB_OUTPUT;
    if (!out) throw new Error('GITHUB_OUTPUT is not set');
    appendFileSync(out, `version=${version}\ntag=${existing ?? tag}\nexists=${existing ? 'true' : 'false'}\n`);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) main();
