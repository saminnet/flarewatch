import { spawnSync } from 'node:child_process';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vite-plus/test';

const workflow = readFileSync(
  join(import.meta.dirname, '../../../.github/workflows/release.yml'),
  'utf8',
);

it('only skips application work for valid changelog changes on a green base', () => {
  const deploy = readFileSync(
    join(import.meta.dirname, '../../../.github/workflows/deploy.yml'),
    'utf8',
  );
  const script = deploy
    .split('        id: changelog\n')[1]!
    .split('        run: |\n')[1]!
    .split('\n\n      - name:')[0]!;
  const cwd = mkdtempSync(join(tmpdir(), 'changelog-'));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  const notes = '## 1.2.3 - 2025-02-01\n\n### Fixed\n\n- A fix.\n';
  const check = (files: string, conclusion: string, changelog = notes) => {
    writeFileSync(join(cwd, 'CHANGELOG.md'), changelog);
    const output = join(cwd, 'output');
    writeFileSync(output, '');
    const result = spawnSync(
      'bash',
      [
        '-eo',
        'pipefail',
        '-c',
        `
      git(){ test "$FILES" != missing && echo "$FILES"; }
      gh(){ test "$RESULT" != unavailable && echo "$RESULT"; }
      ${script}`,
      ],
      {
        cwd,
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH,
          BASE: 'abc',
          FILES: files,
          RESULT: conclusion,
          GITHUB_OUTPUT: output,
          GITHUB_REPOSITORY: 'example/project',
        },
      },
    );
    if (result.status !== 0) return 'invalid';
    return readFileSync(output, 'utf8').trim();
  };
  expect(check('CHANGELOG.md', 'success')).toBe('only=true');
  expect(check('CHANGELOG.md\napp.ts', 'success')).toBe('');
  expect(check('missing', 'success')).toBe('');
  for (const result of ['failure', 'unavailable', 'null', '']) {
    expect(check('CHANGELOG.md', result)).toBe('');
  }
  expect(check('CHANGELOG.md', 'success', notes.replace('02-01', '02-30'))).toBe('invalid');
  expect(check('CHANGELOG.md', 'success', notes.replace('1.2.3', '1.2'))).toBe('invalid');
  expect(check('CHANGELOG.md', 'success', notes.replace('- A fix.', ''))).toBe('invalid');
});

it('retries the site dispatch after publication without republishing or releasing another commit', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'release-'));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, 'CHANGELOG.md'), '## Unreleased\n\n## 1.2.3 - 2025-02-01\n\nA fix.\n');
  const output = join(cwd, 'github-output');
  const steps = workflow.split('      - name: ').slice(1);
  const dryRun = (existing: string, fail = '') => {
    let tag = '';
    let publish = false;
    const effects: string[] = [];
    for (const step of steps) {
      if (step.includes('if: steps.version.outputs.publish') && !publish) continue;
      if (step.includes('if: steps.version.outputs.tag') && !tag) continue;
      const script = step.split('        run: ')[1]!.trimEnd().replace(/^\|\n/, '');
      writeFileSync(output, '');
      const result = spawnSync(
        'bash',
        [
          '-c',
          `
 git(){ if [[ -n "$EXISTING" ]]; then printf '%s\\trefs/tags/v1.2.3\\n' "$EXISTING"; fi; }
 gh(){
   case "$1 $2" in
     'release view') echo false;;
     'release create') echo published;;
     'workflow run') echo dispatched; test -z "$FAIL";;
     *) exit 99;;
   esac
 }
 ${script}`,
        ],
        {
          cwd,
          encoding: 'utf8',
          env: {
            PATH: '/bin:/usr/bin',
            EXISTING: existing,
            FAIL: fail,
            SHA: 'abc',
            TAG: tag,
            GITHUB_OUTPUT: output,
            RUNNER_TEMP: cwd,
            GITHUB_REPOSITORY: 'example/project',
          },
        },
      );
      for (const line of readFileSync(output, 'utf8').split('\n')) {
        if (line === 'publish=true') publish = true;
        if (line.startsWith('tag=')) tag = line.slice(4);
      }
      for (const line of result.stdout.split('\n')) {
        if (line === 'published' || line === 'dispatched') effects.push(line);
      }
      if (result.status !== 0) return { effects, failed: true };
    }
    return { effects, failed: false };
  };
  expect(dryRun('', 'stop')).toEqual({ effects: ['published', 'dispatched'], failed: true });
  expect(dryRun('abc')).toEqual({ effects: ['dispatched'], failed: false });
  expect(dryRun('def')).toEqual({ effects: [], failed: false });
});
