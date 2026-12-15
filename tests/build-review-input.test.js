const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

test('annotates diffs and keeps JS/Python source ahead of docs', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-tpl-review-'));
  try {
    const diff = [
      'diff --git a/README.md b/README.md',
      '--- /dev/null',
      '+++ b/README.md',
      '@@ -0,0 +1,2 @@',
      '+doc one',
      '+doc two',
      'diff --git a/src/app.js b/src/app.js',
      '--- /dev/null',
      '+++ b/src/app.js',
      '@@ -0,0 +1,2 @@',
      '+const a = 1;',
      '+export default a;',
      'diff --git a/pkg/main.py b/pkg/main.py',
      '--- /dev/null',
      '+++ b/pkg/main.py',
      '@@ -0,0 +1,2 @@',
      '+def main():',
      '+    return 1',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(dir, 'pr.diff'), diff);

    execFileSync(process.execPath, [path.resolve(__dirname, '../.github/scripts/build-review-input.js')], {
      cwd: dir,
      env: { ...process.env, DIFF_PATH: 'pr.diff' },
      stdio: 'pipe',
    });

    const input = fs.readFileSync(path.join(dir, 'review_input.md'), 'utf8');
    const lines = JSON.parse(fs.readFileSync(path.join(dir, 'review_lines.json'), 'utf8'));

    assert.deepEqual(lines['src/app.js'], [1, 2]);
    assert.deepEqual(lines['pkg/main.py'], [1, 2]);
    assert.deepEqual(lines['README.md'], [1, 2]);

    const srcPos = input.indexOf('### FILE src/app.js');
    const pyPos = input.indexOf('### FILE pkg/main.py');
    const readmePos = input.indexOf('### FILE README.md');
    assert.ok(srcPos >= 0 && pyPos >= 0 && readmePos >= 0);
    assert.ok(readmePos > srcPos, 'docs should be ordered after code');
    assert.ok(readmePos > pyPos, 'docs should be ordered after code');
    assert.match(input, /^\+ +1 \| const a = 1;/m);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
