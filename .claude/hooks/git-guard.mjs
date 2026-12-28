// PreToolUse hook: reads a Bash or PowerShell command the way git will, not the way a prefix rule does.
// Permission rules match the text before the first `*` literally, so `Bash(git push --force *)` misses
// `git push origin main --force`, `git -C . push -f` and `git reset --ha` (git accepts option prefixes).
// This hook denies destructive git forms wherever they appear, and fails closed on commands it can't read.
// No network, no file writes. It prints a deny decision or nothing; the exit code is always 0.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** @typedef {'never' | 'no-force'} PushPolicy */
/** @typedef {{ readonly push: PushPolicy }} GuardPolicy */
/** @typedef {{ readonly allow: true } | { readonly allow: false, readonly reason: string }} GuardVerdict */
/** @typedef {'bash' | 'powershell'} Shell */
/** @typedef {(args: readonly string[], policy: GuardPolicy) => string | null} Rule */

/** @type {GuardVerdict} */
const ALLOW = Object.freeze({ allow: true });
/** @param {string} reason @returns {GuardVerdict} */
const block = (reason) => ({ allow: false, reason });

// ---- Shell words ---------------------------------------------------------------------------

const SEPARATORS = new Set([';', '&', '|', '\n', '(', ')', '{', '}', '<', '>']);
const OPAQUE = {
  bash: /`|\$\(|<\(|>\(|\beval\b|\bxargs\b|\b(?:ba|z|da|k)?sh\s+-[A-Za-z]*c\b/,
  // In PowerShell the backtick is the escape character, and these run a string as a new command.
  powershell: /`|\$\(|\b(?:invoke-expression|iex|start-process|saps|start)\b|\bcmd(?:\.exe)?\s+\/c\b|\b(?:pwsh|powershell)(?:\.exe)?\s+-(?:c|command|e|ec|encodedcommand)\b/i,
};

/**
 * Splits a command into simple commands and words. Returns null when quotes don't close.
 * Bash treats a backslash as an escape; PowerShell keeps it (it is a path separator there).
 * @param {string} command
 * @param {Shell} [shell]
 * @returns {string[][] | null}
 */
export function splitCommands(command, shell = 'bash') {
  /** @type {string[][]} */
  const commands = [];
  /** @type {string[]} */
  let words = [];
  let word = '';
  let inWord = false;
  /** @type {"'" | '"' | null} */
  let quote = null;
  const escapes = shell === 'bash';

  const endWord = () => {
    if (inWord) words.push(word);
    word = '';
    inWord = false;
  };
  const endCommand = () => {
    endWord();
    if (words.length > 0) commands.push(words);
    words = [];
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i] ?? '';
    if (quote === "'") {
      if (ch === "'") quote = null;
      else word += ch;
    } else if (quote === '"') {
      if (ch === '"') quote = null;
      else if (escapes && ch === '\\' && i + 1 < command.length) word += command[++i];
      else word += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      inWord = true;
    } else if (escapes && ch === '\\' && i + 1 < command.length) {
      const next = command[++i] ?? '';
      if (next !== '\n') {
        word += next;
        inWord = true;
      }
    } else if (SEPARATORS.has(ch)) {
      endCommand();
    } else if (ch === ' ' || ch === '\t' || ch === '\r') {
      endWord();
    } else {
      word += ch;
      inWord = true;
    }
  }
  if (quote !== null) return null;
  endCommand();
  return commands;
}

// ---- git's own argument rules -----------------------------------------------------------------

const GLOBAL_OPTIONS_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env']);

/** @param {string} word */
const isGit = (word) => {
  const base = (word.split(/[\\/]/).pop() ?? '').toLowerCase();
  return base === 'git' || base === 'git.exe';
};

/** Options before a lone "--". Everything after it is a path, even "-f". @param {readonly string[]} args */
function optionsOf(args) {
  const end = args.indexOf('--');
  return (end === -1 ? args : args.slice(0, end)).filter((a) => a.startsWith('-'));
}

/** @param {readonly string[]} args */
function positionalsOf(args) {
  const end = args.indexOf('--');
  return (end === -1 ? args : args.slice(0, end)).filter((a) => !a.startsWith('-'));
}

/** True for "-f", and for clusters like "-fd" or "-uf". @param {readonly string[]} options @param {string} letter */
function hasShortFlag(options, letter) {
  return options.some((o) => /^-[A-Za-z]+$/.test(o) && o.includes(letter));
}

/**
 * git accepts any unambiguous prefix of a long option: "git reset --ha" is "--hard" and
 * "git push --force-w" is a force push. So "--ha" counts as "--hard" here too.
 * @param {readonly string[]} options
 * @param {...string} names
 */
function hasLong(options, ...names) {
  return options.some((option) => {
    if (!option.startsWith('--')) return false;
    const flag = option.split('=', 1)[0] ?? '';
    return flag.length > 2 && names.some((name) => name.startsWith(flag));
  });
}

/** @type {Rule} */
const push = (args, policy) => {
  if (policy.push === 'never') return "Agents don't push. The owner reviews and pushes.";
  const options = optionsOf(args);
  if (
    hasLong(options, '--force', '--force-with-lease', '--mirror', '--delete', '--prune') ||
    hasShortFlag(options, 'f') ||
    hasShortFlag(options, 'd')
  ) {
    return 'Force, mirror and delete pushes rewrite or remove remote history.';
  }
  if (positionalsOf(args).some((p) => p.startsWith('+') || p.startsWith(':'))) {
    return 'A "+" refspec force-pushes and a ":" refspec deletes a remote branch.';
  }
  return null;
};

/** @type {Rule} */
const reset = (args) =>
  hasLong(optionsOf(args), '--hard') ? "reset --hard throws away uncommitted work, including other agents' work." : null;

/** @type {Rule} */
const clean = (args) => {
  const options = optionsOf(args);
  const dryRun = hasLong(options, '--dry-run') || hasShortFlag(options, 'n');
  return dryRun ? null : "git clean deletes untracked files, including other agents' new files.";
};

/** @type {Rule} */
const checkout = (args) => {
  // "git checkout <name>" can mean a branch or a file, and the file form discards changes.
  // Allow only creating a branch; use "git switch" for everything else.
  const options = optionsOf(args);
  const createsBranch = options.length === 1 && options[0] === '-b' && !args.includes('--');
  return createsBranch ? null : 'git checkout can discard file changes. Use "git switch" to change branches.';
};

/** @type {Rule} */
const switchBranch = (args) => {
  const options = optionsOf(args);
  return hasLong(options, '--discard-changes', '--force') || hasShortFlag(options, 'f')
    ? 'switch --discard-changes throws away uncommitted work.'
    : null;
};

/** @type {Rule} */
const restore = (args) => {
  const options = optionsOf(args);
  const staged = hasLong(options, '--staged') || hasShortFlag(options, 'S');
  const worktree = hasLong(options, '--worktree') || hasShortFlag(options, 'W');
  return staged && !worktree ? null : 'git restore overwrites files in the working tree.';
};

/** @type {Rule} */
const stash = (args) => {
  const sub = positionalsOf(args)[0];
  return sub === 'list' || sub === 'show' ? null : "git stash moves every agent's uncommitted work out of the shared tree.";
};

/** @type {Rule} */
const config = (args) =>
  args.some((a) => a.toLowerCase().startsWith('alias.')) ? 'A git alias can hide a command from this guard.' : null;

/** Open for extension: add a subcommand here without touching the parser. @type {Readonly<Record<string, Rule>>} */
export const RULES = Object.freeze({ push, reset, clean, checkout, switch: switchBranch, restore, stash, config });

/** @param {readonly string[]} argv @param {GuardPolicy} policy @returns {GuardVerdict} */
function inspectGit(argv, policy) {
  let i = 0;
  while (i < argv.length) {
    const word = argv[i] ?? '';
    if (!word.startsWith('-')) break;
    const takesValue = GLOBAL_OPTIONS_WITH_VALUE.has(word);
    const value = takesValue ? (argv[i + 1] ?? '') : word.split('=').slice(1).join('=');
    if ((word === '-c' || word.startsWith('--config-env')) && value.toLowerCase().startsWith('alias.')) {
      return block('A git alias defined inline can hide a command from this guard.');
    }
    i += takesValue ? 2 : 1;
  }
  const subcommand = argv[i];
  if (subcommand === undefined) return ALLOW;
  const rule = Object.hasOwn(RULES, subcommand) ? RULES[subcommand] : undefined;
  const reason = rule ? rule(argv.slice(i + 1), policy) : null;
  return reason === null ? ALLOW : block(`git ${subcommand}: ${reason}`);
}

/**
 * @param {string} command
 * @param {GuardPolicy} policy
 * @param {Shell} [shell]
 * @returns {GuardVerdict}
 */
export function inspectCommand(command, policy, shell = 'bash') {
  const mentionsGit = /\bgit\b/i.test(command);
  if (mentionsGit && OPAQUE[shell].test(command)) {
    return block("This command runs git in a way this guard can't read (a subshell, eval, xargs or a new shell). Run git directly.");
  }
  const commands = splitCommands(command, shell);
  if (commands === null) return mentionsGit ? block('Unbalanced quotes in a git command.') : ALLOW;

  for (const words of commands) {
    if (mentionsGit && words[0]?.startsWith('$')) {
      return block("The program name is a variable, so this guard can't tell whether it runs git.");
    }
    // Wrappers such as env, sudo or time come first. The first word that is git starts git's argv.
    const start = words.findIndex(isGit);
    if (start === -1) continue;
    const verdict = inspectGit(words.slice(start + 1), policy);
    if (!verdict.allow) return verdict;
  }
  return ALLOW;
}

// ---- Hook entry -------------------------------------------------------------------------------

/**
 * @param {string} raw hook input JSON from Claude Code
 * @param {GuardPolicy} policy
 * @returns {string} the JSON to print, or "" for no decision
 */
export function decide(raw, policy) {
  /** @param {string} reason */
  const deny = (reason) =>
    JSON.stringify({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
    });
  /** @type {unknown} */
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    return deny('git-guard could not read this tool call, so it is blocked.');
  }
  if (typeof input !== 'object' || input === null) return deny('git-guard could not read this tool call, so it is blocked.');
  const { tool_name: toolName, tool_input: toolInput } = /** @type {Record<string, unknown>} */ (input);
  if (toolName !== 'Bash' && toolName !== 'PowerShell') return '';
  const command =
    typeof toolInput === 'object' && toolInput !== null ? /** @type {Record<string, unknown>} */ (toolInput)['command'] : undefined;
  if (typeof command !== 'string') return deny('git-guard could not read this tool call, so it is blocked.');
  const verdict = inspectCommand(command, policy, toolName === 'PowerShell' ? 'powershell' : 'bash');
  return verdict.allow ? '' : deny(verdict.reason);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  /** @type {GuardPolicy} */
  const policy = { push: process.argv.includes('--allow-normal-push') ? 'no-force' : 'never' };
  let out = '';
  try {
    out = decide(fs.readFileSync(0, 'utf8'), policy);
  } catch {
    out = decide('', policy);
  }
  if (out) process.stdout.write(out);
}
