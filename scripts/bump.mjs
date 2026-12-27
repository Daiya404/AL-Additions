import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const BUMP_KEYWORDS = new Set([
  'patch',
  'minor',
  'major',
  'prepatch',
  'preminor',
  'premajor',
  'prerelease'
]);
const SEMVER_RE =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*)?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$/;

const README_PATH = 'README.md';
// Matches the "| **Version** | x.y.z ([changelog](...)) |" table row
const README_VERSION_RE = /^(\|[ \t]*\*\*Version\*\*[ \t]*\| )([^|\r\n]*)\|/m;
const CHANGELOG_PATH = 'CHANGELOG.md';
const CHANGELOG_UNRELEASED_RE = /^##[ \t]+Unreleased[ \t]*$/m;

if (process.argv.length > 3) {
  console.error('Usage: node scripts/bump.mjs [patch|minor|major|prepatch|preminor|premajor|prerelease|<semver>]');
  process.exit(1);
}

const target = process.argv[2] === undefined ? 'patch' : process.argv[2];
if (!BUMP_KEYWORDS.has(target) && !SEMVER_RE.test(target)) {
  console.error(
    `Invalid version target "${target}". Expected a bump keyword (${[...BUMP_KEYWORDS].join(', ')}) or strict semver (e.g. 1.2.3).`
  );
  process.exit(1);
}

function runNpm(args) {
  if (process.env.npm_execpath) {
    execFileSync(process.execPath, [process.env.npm_execpath, ...args], { stdio: 'inherit' });
    return;
  }
  if (process.platform === 'win32') {
    execFileSync('cmd.exe', ['/d', '/s', '/c', 'npm', ...args], { stdio: 'inherit' });
    return;
  }
  execFileSync('npm', args, { stdio: 'inherit' });
}

function runTscCheck() {
  const tscBin = path.resolve('node_modules/typescript/bin/tsc');
  if (fs.existsSync(tscBin)) {
    execFileSync(process.execPath, [tscBin, '--noEmit'], { stdio: 'inherit' });
    return;
  }
  runNpm(['exec', '--', 'tsc', '--noEmit']);
}

function updateReadmeVersion(version) {
  const readme = fs.readFileSync(README_PATH, 'utf8');
  fs.writeFileSync(
    README_PATH,
    readme.replace(README_VERSION_RE, (_, label, cell) => {
      const updated = cell.trimEnd().replace(/^\S+/, () => version);
      // Keep the table columns aligned
      return `${label}${updated.padEnd(cell.length - 1)} |`;
    })
  );
  console.log(`Updated ${README_PATH} to v${version}`);
}

function updateChangelogVersion(version) {
  const changelog = fs.readFileSync(CHANGELOG_PATH, 'utf8');
  fs.writeFileSync(
    CHANGELOG_PATH,
    changelog.replace(CHANGELOG_UNRELEASED_RE, `## ${version}`)
  );
  console.log(`Updated ${CHANGELOG_PATH} to ## ${version}`);
}

// Fail before bumping anything if the README row or CHANGELOG Unreleased heading is missing
if (!README_VERSION_RE.test(fs.readFileSync(README_PATH, 'utf8'))) {
  console.error(`Could not find the Version row in ${README_PATH}.`);
  process.exit(1);
}
if (!CHANGELOG_UNRELEASED_RE.test(fs.readFileSync(CHANGELOG_PATH, 'utf8'))) {
  console.error(`Could not find an "## Unreleased" heading in ${CHANGELOG_PATH}.`);
  process.exit(1);
}

runTscCheck();
runNpm(['test']);
runNpm(['version', target, '--no-git-tag-version']);

const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const newVersion = pkg.version;

updateReadmeVersion(newVersion);
updateChangelogVersion(newVersion);

console.log(`\nBuilding v${newVersion}...`);
runNpm(['run', 'build']);