import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { decide, inspectCommand, splitCommands } from '../../.claude/hooks/git-guard.mjs';

const never = { push: 'never' };
const noForce = { push: 'no-force' };
const hook = path.resolve('.claude/hooks/git-guard.mjs');
const run = (stdin, ...args) => spawnSync(process.execPath, [hook, ...args], { input: stdin, encoding: 'utf8' });
const call = (command, tool = 'Bash') => JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: { command } });

test('splits on shell operators and keeps quoted text together', () => {
  assert.deepEqual(splitCommands(`npm test && git commit -m "fix: a && b" | cat`), [
    ['npm', 'test'],
    ['git', 'commit', '-m', 'fix: a && b'],
    ['cat'],
  ]);
  assert.equal(splitCommands(`git commit -m "oops`), null);
});

// Each of these slips past Bash(git push --force *), Bash(git reset --hard *) or Bash(git clean *).
const forceForms = [
  'git push origin main --force',
  'git push --force-with-lease',
  'git push -fu origin feature',
  'git push origin +main',
  'git push origin :old-branch',
  'git -C . push -f',
  'git --no-pager reset --hard HEAD~1',
  'npm test && git reset --hard',
  'git -c core.pager=cat clean -fdx',
  'GIT_TRACE=1 git clean -xdf',
  '/usr/bin/git push --mirror',
  'sudo -u ci git push --delete origin feature',
  '(cd packages/web && git push -f)',
  'git reset --ha',
  'git push origin main --force-w',
  'git clean --fo',
];
for (const command of forceForms) {
  test(`blocks ${JSON.stringify(command)} even when normal pushes are allowed`, () => {
    assert.equal(inspectCommand(command, noForce).allow, false);
  });
}

const loseWork = [
  'git checkout -- .',
  'git checkout src/app/page.tsx',
  'git restore src/app/page.tsx',
  'git restore --staged --worktree src/app/page.tsx',
  'git switch --discard-changes main',
  'git stash',
  'git stash drop',
  "git config alias.ship 'push --force'",
  "git -c alias.ship='push -f' ship",
  `bash -c "git push -f"`,
  'echo main | xargs git push -f origin',
  'G=git; $G push -f',
  "git commit -m 'unclosed",
];
for (const command of loseWork) {
  test(`blocks ${JSON.stringify(command)}, which loses another agent's work or hides the command`, () => {
    assert.equal(inspectCommand(command, noForce).allow, false);
  });
}

const allowed = [
  'git status',
  'git diff --stat',
  'git log --oneline -5 | head',
  "git add src/app/page.tsx && git commit -m 'feat: checkout --force-free'",
  'git switch -c feature/checkout',
  'git checkout -b feature/checkout main',
  'git restore --staged src/app/page.tsx',
  'git clean -n',
  'git clean --dry-run -d',
  'git clean --dry -d',
  'git stash list',
  'git push -u origin feature/checkout',
  'echo "never run git push --force"',
  'npm run build',
];
for (const command of allowed) {
  test(`allows ${JSON.stringify(command)}`, () => {
    assert.deepEqual(inspectCommand(command, noForce), { allow: true });
  });
}

test('blocks every push under the default policy', () => {
  assert.deepEqual(inspectCommand('git push -u origin feature/checkout', never), {
    allow: false,
    reason: "git push: Agents don't push. The owner reviews and pushes.",
  });
});

test('PowerShell keeps backslashes in Windows paths and fails closed on Invoke-Expression and Start-Process', () => {
  assert.equal(inspectCommand('C:\\Program Files\\Git\\cmd\\git.exe push --force', noForce, 'powershell').allow, false);
  assert.equal(inspectCommand("& 'C:\\Program Files\\Git\\cmd\\git.exe' reset --hard", noForce, 'powershell').allow, false);
  assert.equal(inspectCommand("Invoke-Expression 'git push -f'", noForce, 'powershell').allow, false);
  assert.equal(inspectCommand("Start-Process git -ArgumentList 'push','-f'", noForce, 'powershell').allow, false);
  assert.equal(inspectCommand('cmd /c git clean -fdx', noForce, 'powershell').allow, false);
  assert.equal(inspectCommand('git status; git diff --stat', noForce, 'powershell').allow, true);
});

test('the hook prints a deny decision for Bash and PowerShell calls', () => {
  for (const tool of ['Bash', 'PowerShell']) {
    const result = run(call('git push origin main --force', tool), '--allow-normal-push');
    assert.equal(result.status, 0);
    assert.deepEqual(JSON.parse(result.stdout), {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: 'git push: Force, mirror and delete pushes rewrite or remove remote history.',
      },
    });
  }
});

test('the hook prints nothing for an allowed command or another tool', () => {
  assert.equal(run(call('git status')).stdout, '');
  assert.equal(run(JSON.stringify({ tool_name: 'Read', tool_input: { file_path: 'a.ts' } })).stdout, '');
});

test('the hook fails closed on input it cannot read', () => {
  for (const raw of ['not json', 'null', JSON.stringify({ tool_name: 'Bash', tool_input: {} })]) {
    assert.equal(JSON.parse(decide(raw, never)).hookSpecificOutput.permissionDecision, 'deny');
  }
  assert.equal(JSON.parse(run('not json').stdout).hookSpecificOutput.permissionDecision, 'deny');
});
