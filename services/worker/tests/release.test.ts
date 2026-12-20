import { spawnSync } from 'node:child_process';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vite-plus/test';

const workflow = readFileSync(
  join(import.meta.dirname, '../../../.github/workflows/release.yml'),
  'utf8',
);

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
