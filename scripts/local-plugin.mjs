#!/usr/bin/env node
/**
 * Live local plugin installer for multi-plugin GitHub Copilot repositories.
 *
 * Registers a repository's local directory marketplace under a distinct alias
 * (default: "<marketplace-name>-local") so developers can selectively enable
 * individual plugins live from their local working tree across VS Code, the
 * VS Code Agents app, the GitHub Copilot app, and Copilot CLI without copying
 * files or colliding with a published GitHub marketplace.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MARKETPLACE_CANDIDATES = [
  '.github/plugin/marketplace.json',
  'marketplace.json',
  '.plugin/marketplace.json',
  '.claude-plugin/marketplace.json',
];

const PLUGIN_MANIFEST_CANDIDATES = [
  'plugin.json',
  '.claude-plugin/plugin.json',
  '.plugin/plugin.json',
];

/**
 * Strips single-line comments, block comments, and trailing commas outside
 * JSON string literals so JSONC settings files parse reliably.
 */
export function stripJsonc(text) {
  let out = '';
  let hasComments = false;
  let i = 0;
  const len = text.length;
  let inString = false;

  while (i < len) {
    const ch = text[i];
    const next = text[i + 1];

    if (inString) {
      out += ch;
      if (ch === '\\' && i + 1 < len) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      hasComments = true;
      i += 2;
      while (i < len && text[i] !== '\n') {
        i += 1;
      }
      continue;
    }

    if (ch === '/' && next === '*') {
      hasComments = true;
      i += 2;
      while (i < len && !(text[i] === '*' && text[i + 1] === '/')) {
        i += 1;
      }
      i += 2;
      continue;
    }

    out += ch;
    i += 1;
  }

  // Remove trailing commas before } or ] outside strings.
  let cleaned = '';
  inString = false;
  for (let j = 0; j < out.length; j += 1) {
    const ch = out[j];
    if (inString) {
      cleaned += ch;
      if (ch === '\\' && j + 1 < out.length) {
        cleaned += out[j + 1];
        j += 1;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ',') {
      let k = j + 1;
      while (k < out.length && /\s/.test(out[k])) {
        k += 1;
      }
      if (out[k] === '}' || out[k] === ']') {
        continue;
      }
    }
    cleaned += ch;
  }

  return { text: cleaned, hasComments };
}

export function readJsoncFile(filePath) {
  if (!fs.existsSync(filePath)) {
    return { data: {}, exists: false, hasComments: false };
  }
  const raw = fs.readFileSync(filePath, 'utf8');
  if (!raw.trim()) {
    return { data: {}, exists: true, hasComments: false };
  }
  const { text, hasComments } = stripJsonc(raw);
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object in ${filePath}`);
  }
  return { data: parsed, exists: true, hasComments };
}

export function writeJsonAtomic(filePath, data, { mode, backupIfComments = false, hasComments = false, dryRun = false } = {}) {
  const serialized = `${JSON.stringify(data, null, 2)}\n`;
  if (dryRun) {
    return { written: false, serialized };
  }
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  if (backupIfComments && hasComments && fs.existsSync(filePath)) {
    const backupPath = `${filePath}.bak`;
    if (!fs.existsSync(backupPath)) {
      fs.copyFileSync(filePath, backupPath);
    }
  }
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(tmpPath, serialized, { encoding: 'utf8', ...(mode !== undefined ? { mode } : {}) });
  fs.renameSync(tmpPath, filePath);
  return { written: true, serialized };
}

export function getCopilotHome(env = process.env) {
  return env.COPILOT_HOME ? path.resolve(env.COPILOT_HOME) : path.join(os.homedir(), '.copilot');
}

export function getUserSettingsPath(env = process.env) {
  return path.join(getCopilotHome(env), 'settings.json');
}

export function getRepoLocalSettingsPath(targetDir) {
  return path.join(path.resolve(targetDir), '.github', 'copilot', 'settings.local.json');
}

export function loadMarketplace(repoRoot) {
  const resolvedRoot = path.resolve(repoRoot);
  for (const rel of MARKETPLACE_CANDIDATES) {
    const candidate = path.join(resolvedRoot, rel);
    if (fs.existsSync(candidate)) {
      const { data } = readJsoncFile(candidate);
      if (typeof data.name !== 'string' || !data.name.trim()) {
        throw new Error(`Marketplace manifest at ${candidate} is missing a valid "name" field.`);
      }
      if (!Array.isArray(data.plugins)) {
        throw new Error(`Marketplace manifest at ${candidate} is missing a "plugins" array.`);
      }
      const plugins = data.plugins.map((entry) => {
        const source = typeof entry.source === 'string' ? entry.source : null;
        const pluginDir = source ? path.resolve(resolvedRoot, source) : null;
        const hasManifest = pluginDir
          ? PLUGIN_MANIFEST_CANDIDATES.some((m) => fs.existsSync(path.join(pluginDir, m)))
          : false;
        return {
          name: entry.name,
          source,
          pluginDir,
          hasManifest,
          isRootBundle: source === '.' || source === './',
          description: entry.description ?? '',
          version: entry.version ?? data.metadata?.version ?? '',
        };
      });
      return {
        repoRoot: resolvedRoot,
        manifestPath: candidate,
        name: data.name.trim(),
        plugins,
      };
    }
  }
  throw new Error(`No marketplace.json found under ${resolvedRoot}. Checked: ${MARKETPLACE_CANDIDATES.join(', ')}`);
}

function defaultAlias(marketplace) {
  return `${marketplace.name}-local`;
}

function computeDirectoryPath(repoRoot, targetDir, preferRelative) {
  const absRepo = path.resolve(repoRoot);
  if (!preferRelative) {
    return absRepo;
  }
  const absTarget = path.resolve(targetDir);
  if (absRepo === absTarget) {
    return '.';
  }
  const rel = path.relative(absTarget, absRepo);
  if (!rel) {
    return '.';
  }
  // Keep POSIX slashes in JSON settings for cross-platform portability when relative.
  if (!path.isAbsolute(rel)) {
    return rel.split(path.sep).join('/');
  }
  return absRepo;
}

function isLocalSettingsIgnored(targetDir) {
  const gitignorePath = path.join(path.resolve(targetDir), '.gitignore');
  if (!fs.existsSync(gitignorePath)) {
    return false;
  }
  const content = fs.readFileSync(gitignorePath, 'utf8');
  return /(^|\n)\s*\.?\/?\.github\/copilot\/settings\.local\.json\s*($|\n)|(^|\n)\s*settings\.local\.json\s*($|\n)/.test(content);
}

function validatePluginNames(marketplace, requestedNames) {
  if (!requestedNames.length) {
    const names = marketplace.plugins.map((p) => p.name).join(', ');
    throw new Error(`Specify at least one plugin name (or "all"). Available plugins: ${names}`);
  }
  if (requestedNames.length === 1 && requestedNames[0] === 'all') {
    return marketplace.plugins;
  }
  const byName = new Map(marketplace.plugins.map((p) => [p.name, p]));
  const resolved = [];
  for (const name of requestedNames) {
    const found = byName.get(name);
    if (!found) {
      const names = marketplace.plugins.map((p) => p.name).join(', ');
      throw new Error(`Unknown plugin "${name}" in ${marketplace.manifestPath}. Available plugins: ${names}`);
    }
    if (!found.pluginDir || !fs.existsSync(found.pluginDir)) {
      throw new Error(`Plugin "${name}" source directory does not exist: ${found.pluginDir ?? '(non-directory source)'}`);
    }
    if (!found.hasManifest) {
      throw new Error(`Plugin "${name}" directory is missing a plugin manifest (${PLUGIN_MANIFEST_CANDIDATES.join(', ')}): ${found.pluginDir}`);
    }
    resolved.push(found);
  }
  return resolved;
}

function ensureObject(parent, key) {
  if (!parent[key] || typeof parent[key] !== 'object' || Array.isArray(parent[key])) {
    parent[key] = {};
  }
  return parent[key];
}

function pruneEmptyObject(parent, key) {
  if (parent[key] && typeof parent[key] === 'object' && !Array.isArray(parent[key]) && Object.keys(parent[key]).length === 0) {
    delete parent[key];
  }
}

export function linkMarketplace({ repoRoot, alias, env = process.env, dryRun = false }) {
  const marketplace = loadMarketplace(repoRoot);
  const mpAlias = alias || defaultAlias(marketplace);
  const userSettingsPath = getUserSettingsPath(env);
  const { data, hasComments } = readJsoncFile(userSettingsPath);

  const extra = ensureObject(data, 'extraKnownMarketplaces');
  extra[mpAlias] = {
    source: {
      source: 'directory',
      path: marketplace.repoRoot,
    },
  };

  const result = writeJsonAtomic(userSettingsPath, data, {
    mode: 0o600,
    backupIfComments: true,
    hasComments,
    dryRun,
  });

  return {
    marketplace,
    alias: mpAlias,
    settingsPath: userSettingsPath,
    ...result,
  };
}

export function installLocalPlugins({
  repoRoot,
  pluginNames,
  scope = 'user',
  targetDir,
  alias,
  selfContained = false,
  disablePublished = false,
  env = process.env,
  dryRun = false,
}) {
  if (scope !== 'user' && scope !== 'repo') {
    throw new Error(`Invalid --scope "${scope}". Expected "user" or "repo".`);
  }
  const marketplace = loadMarketplace(repoRoot);
  const selected = validatePluginNames(marketplace, pluginNames);
  const mpAlias = alias || defaultAlias(marketplace);
  const resolvedTarget = path.resolve(targetDir || marketplace.repoRoot);
  const warnings = [];
  const edits = [];

  const publishedSpecsToShadow = [];
  if (disablePublished) {
    for (const plugin of selected) {
      publishedSpecsToShadow.push(`${plugin.name}@${marketplace.name}`);
    }
    // Also shadow any root bundle plugin (e.g. hve-core@hve-core) when enabling a split plugin.
    for (const plugin of marketplace.plugins) {
      if (plugin.isRootBundle) {
        const rootSpec = `${plugin.name}@${marketplace.name}`;
        if (!publishedSpecsToShadow.includes(rootSpec)) {
          publishedSpecsToShadow.push(rootSpec);
        }
      }
    }
  }

  if (scope === 'user') {
    const userSettingsPath = getUserSettingsPath(env);
    const { data, hasComments } = readJsoncFile(userSettingsPath);
    const extra = ensureObject(data, 'extraKnownMarketplaces');
    extra[mpAlias] = {
      source: {
        source: 'directory',
        path: marketplace.repoRoot,
      },
    };
    const enabled = ensureObject(data, 'enabledPlugins');
    for (const plugin of selected) {
      enabled[`${plugin.name}@${mpAlias}`] = true;
    }
    for (const pubSpec of publishedSpecsToShadow) {
      if (enabled[pubSpec] === true || extra[marketplace.name]) {
        enabled[pubSpec] = false;
      }
    }
    const writeRes = writeJsonAtomic(userSettingsPath, data, {
      mode: 0o600,
      backupIfComments: true,
      hasComments,
      dryRun,
    });
    edits.push({ path: userSettingsPath, ...writeRes });
  } else {
    // Hybrid mode (default for --scope repo): register the live directory marketplace globally
    // so VS Code & Agents App Plugins UI discover all local plugins, while keeping enablement
    // strictly scoped to <target>/.github/copilot/settings.local.json.
    if (!selfContained) {
      const linkRes = linkMarketplace({ repoRoot: marketplace.repoRoot, alias: mpAlias, env, dryRun });
      edits.push({ path: linkRes.settingsPath, written: linkRes.written, serialized: linkRes.serialized });
    }

    const repoSettingsPath = getRepoLocalSettingsPath(resolvedTarget);
    const { data, hasComments } = readJsoncFile(repoSettingsPath);
    if (selfContained) {
      const extra = ensureObject(data, 'extraKnownMarketplaces');
      extra[mpAlias] = {
        source: {
          source: 'directory',
          path: computeDirectoryPath(marketplace.repoRoot, resolvedTarget, true),
        },
      };
    }
    const enabled = ensureObject(data, 'enabledPlugins');
    for (const plugin of selected) {
      enabled[`${plugin.name}@${mpAlias}`] = true;
    }
    for (const pubSpec of publishedSpecsToShadow) {
      enabled[pubSpec] = false;
    }
    const writeRes = writeJsonAtomic(repoSettingsPath, data, {
      backupIfComments: true,
      hasComments,
      dryRun,
    });
    edits.push({ path: repoSettingsPath, ...writeRes });

    if (!isLocalSettingsIgnored(resolvedTarget)) {
      warnings.push(
        `Add ".github/copilot/settings.local.json" to ${path.join(resolvedTarget, '.gitignore')} so personal local plugin overrides are not committed.`
      );
    }
  }

  return {
    marketplace,
    alias: mpAlias,
    scope,
    selfContained,
    targetDir: resolvedTarget,
    selected,
    edits,
    warnings,
  };
}

export function uninstallLocalPlugins({
  repoRoot,
  pluginNames,
  scope = 'user',
  targetDir,
  alias,
  restorePublished = false,
  env = process.env,
  dryRun = false,
}) {
  if (scope !== 'user' && scope !== 'repo') {
    throw new Error(`Invalid --scope "${scope}". Expected "user" or "repo".`);
  }
  const marketplace = loadMarketplace(repoRoot);
  const selected = validatePluginNames(marketplace, pluginNames);
  const mpAlias = alias || defaultAlias(marketplace);
  const resolvedTarget = path.resolve(targetDir || marketplace.repoRoot);
  const settingsPath = scope === 'user' ? getUserSettingsPath(env) : getRepoLocalSettingsPath(resolvedTarget);

  const { data, exists, hasComments } = readJsoncFile(settingsPath);
  if (!exists) {
    return { marketplace, alias: mpAlias, scope, settingsPath, removed: [], written: false };
  }

  const removed = [];
  if (data.enabledPlugins && typeof data.enabledPlugins === 'object') {
    for (const plugin of selected) {
      const key = `${plugin.name}@${mpAlias}`;
      if (key in data.enabledPlugins) {
        delete data.enabledPlugins[key];
        removed.push(key);
      }
      if (restorePublished) {
        const pubKey = `${plugin.name}@${marketplace.name}`;
        if (scope === 'repo' && pubKey in data.enabledPlugins) {
          delete data.enabledPlugins[pubKey];
        } else if (scope === 'user' && data.enabledPlugins[pubKey] === false) {
          data.enabledPlugins[pubKey] = true;
        }
      }
    }
    if (restorePublished) {
      for (const plugin of marketplace.plugins) {
        if (plugin.isRootBundle) {
          const rootKey = `${plugin.name}@${marketplace.name}`;
          if (scope === 'repo' && rootKey in data.enabledPlugins) {
            delete data.enabledPlugins[rootKey];
          } else if (scope === 'user' && data.enabledPlugins[rootKey] === false) {
            data.enabledPlugins[rootKey] = true;
          }
        }
      }
    }
    pruneEmptyObject(data, 'enabledPlugins');
  }

  const writeRes = writeJsonAtomic(settingsPath, data, {
    ...(scope === 'user' ? { mode: 0o600 } : {}),
    backupIfComments: true,
    hasComments,
    dryRun,
  });

  return { marketplace, alias: mpAlias, scope, settingsPath, removed, ...writeRes };
}

export function unlinkMarketplace({
  repoRoot,
  scope = 'all',
  targetDir,
  alias,
  restorePublished = false,
  env = process.env,
  dryRun = false,
}) {
  if (!['user', 'repo', 'all'].includes(scope)) {
    throw new Error(`Invalid --scope "${scope}". Expected "user", "repo", or "all".`);
  }
  const marketplace = loadMarketplace(repoRoot);
  const mpAlias = alias || defaultAlias(marketplace);
  const resolvedTarget = path.resolve(targetDir || marketplace.repoRoot);
  const suffix = `@${mpAlias}`;
  const edits = [];

  const cleanFile = (filePath, isUser) => {
    const { data, exists, hasComments } = readJsoncFile(filePath);
    if (!exists) {
      return;
    }
    let changed = false;
    if (data.extraKnownMarketplaces && typeof data.extraKnownMarketplaces === 'object' && mpAlias in data.extraKnownMarketplaces) {
      delete data.extraKnownMarketplaces[mpAlias];
      pruneEmptyObject(data, 'extraKnownMarketplaces');
      changed = true;
    }
    if (data.enabledPlugins && typeof data.enabledPlugins === 'object') {
      for (const key of Object.keys(data.enabledPlugins)) {
        if (key.endsWith(suffix)) {
          delete data.enabledPlugins[key];
          changed = true;
        }
      }
      if (restorePublished) {
        for (const plugin of marketplace.plugins) {
          const pubKey = `${plugin.name}@${marketplace.name}`;
          if (!isUser && pubKey in data.enabledPlugins) {
            delete data.enabledPlugins[pubKey];
            changed = true;
          } else if (isUser && data.enabledPlugins[pubKey] === false) {
            data.enabledPlugins[pubKey] = true;
            changed = true;
          }
        }
      }
      pruneEmptyObject(data, 'enabledPlugins');
    }
    if (changed) {
      const writeRes = writeJsonAtomic(filePath, data, {
        ...(isUser ? { mode: 0o600 } : {}),
        backupIfComments: true,
        hasComments,
        dryRun,
      });
      edits.push({ path: filePath, ...writeRes });
    }
  };

  if (scope === 'user' || scope === 'all') {
    cleanFile(getUserSettingsPath(env), true);
  }
  if (scope === 'repo' || scope === 'all') {
    cleanFile(getRepoLocalSettingsPath(resolvedTarget), false);
  }

  return { marketplace, alias: mpAlias, scope, edits };
}

export function getStatus({ repoRoot, targetDir, alias, env = process.env }) {
  const marketplace = loadMarketplace(repoRoot);
  const mpAlias = alias || defaultAlias(marketplace);
  const resolvedTarget = path.resolve(targetDir || marketplace.repoRoot);

  const userSettingsPath = getUserSettingsPath(env);
  const repoSettingsPath = getRepoLocalSettingsPath(resolvedTarget);
  const userData = readJsoncFile(userSettingsPath).data;
  const repoData = readJsoncFile(repoSettingsPath).data;

  const userMarketplace = userData.extraKnownMarketplaces?.[mpAlias] ?? null;
  const repoMarketplace = repoData.extraKnownMarketplaces?.[mpAlias] ?? null;
  const userEnabled = userData.enabledPlugins ?? {};
  const repoEnabled = repoData.enabledPlugins ?? {};

  const plugins = marketplace.plugins.map((p) => {
    const spec = `${p.name}@${mpAlias}`;
    const publishedSpec = `${p.name}@${marketplace.name}`;
    return {
      name: p.name,
      source: p.source,
      version: p.version,
      description: p.description,
      localSpec: spec,
      userEnabled: userEnabled[spec] ?? null,
      repoEnabled: repoEnabled[spec] ?? null,
      publishedUserEnabled: userEnabled[publishedSpec] ?? null,
      publishedRepoEnabled: repoEnabled[publishedSpec] ?? null,
    };
  });

  return {
    marketplace: {
      name: marketplace.name,
      alias: mpAlias,
      repoRoot: marketplace.repoRoot,
      manifestPath: marketplace.manifestPath,
    },
    user: {
      settingsPath: userSettingsPath,
      linked: Boolean(userMarketplace),
      source: userMarketplace?.source ?? null,
    },
    repo: {
      targetDir: resolvedTarget,
      settingsPath: repoSettingsPath,
      linked: Boolean(repoMarketplace),
      source: repoMarketplace?.source ?? null,
    },
    plugins,
  };
}

export function verifyWithCli({ repoRoot, pluginName, targetDir, alias, env = process.env }) {
  const marketplace = loadMarketplace(repoRoot);
  const mpAlias = alias || defaultAlias(marketplace);
  const cwd = path.resolve(targetDir || marketplace.repoRoot);

  const rawPlugins = execFileSync('copilot', ['plugin', 'list', '--json'], {
    cwd,
    env,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const plugins = JSON.parse(rawPlugins);
  const matching = plugins.filter((p) => p.marketplace === mpAlias && (!pluginName || p.name === pluginName));

  const skillsOutput = execFileSync('copilot', ['skill', 'list'], {
    cwd,
    env,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  return {
    alias: mpAlias,
    cwd,
    matching,
    skillsOutput,
  };
}

function parseCliArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      flags.help = true;
    } else if (arg === '--dry-run') {
      flags.dryRun = true;
    } else if (arg === '--self-contained') {
      flags.selfContained = true;
    } else if (arg === '--disable-published') {
      flags.disablePublished = true;
    } else if (arg === '--restore-published') {
      flags.restorePublished = true;
    } else if (arg === '--json') {
      flags.json = true;
    } else if (['--scope', '--target', '--alias', '--repo'].includes(arg)) {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) {
        throw new Error(`Flag ${arg} requires a value.`);
      }
      flags[arg.slice(2)] = value;
      i += 1;
    } else if (arg.startsWith('--')) {
      throw new Error(`Unknown flag: ${arg}`);
    } else {
      positionals.push(arg);
    }
  }
  return { command: positionals[0] || 'help', args: positionals.slice(1), flags };
}

function printHelp() {
  console.log(`Usage: node scripts/local-plugin.mjs <command> [plugins...] [options]

Manage live local directory-marketplace plugin installations across VS Code,
the VS Code Agents app, the GitHub Copilot app, and Copilot CLI.

Commands:
  list                       Show catalog plugins and current local enablement status
  link                       Register only the local marketplace alias in ~/.copilot/settings.json
  install <plugin...|all>    Enable specific local plugin(s) live (no files copied)
  uninstall <plugin...|all>  Disable/remove specific local plugin(s) from settings
  unlink                     Remove the local marketplace alias and all its enablement keys
  verify [plugin]            Run "copilot plugin list --json" and "copilot skill list" to verify

Options:
  --scope <user|repo|all>    Target ~/.copilot/settings.json (user, default) or
                             <target>/.github/copilot/settings.local.json (repo).
                             "unlink" defaults to "all".
  --target <dir>             Repository directory for --scope repo or verify (default: this repo)
  --alias <name>             Marketplace key to use (default: "<marketplace-name>-local")
  --self-contained           With --scope repo, write extraKnownMarketplaces directly into
                             settings.local.json (no changes to ~/.copilot/settings.json)
  --disable-published        Also set matching "<plugin>@<marketplace>" to false to avoid duplicates
  --restore-published        On uninstall/unlink, restore shadowed published plugin entries
  --repo <dir>               Plugin marketplace repository root (default: parent of scripts/)
  --dry-run                  Preview changes without writing files
  --json                     Machine-readable output for "list"
  -h, --help                 Show this help message
`);
}

function main() {
  const { command, args, flags } = parseCliArgs(process.argv.slice(2));
  if (flags.help || command === 'help') {
    printHelp();
    return;
  }

  const defaultRepoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const repoRoot = flags.repo ? path.resolve(flags.repo) : defaultRepoRoot;

  switch (command) {
    case 'list': {
      const status = getStatus({ repoRoot, targetDir: flags.target, alias: flags.alias });
      if (flags.json) {
        console.log(JSON.stringify(status, null, 2));
        return;
      }
      console.log(`Marketplace: ${status.marketplace.name} (local alias: ${status.marketplace.alias})`);
      console.log(`  User settings : ${status.user.settingsPath} [${status.user.linked ? 'linked' : 'not linked'}]`);
      console.log(`  Repo settings : ${status.repo.settingsPath} [${status.repo.linked ? 'self-contained' : 'overlay/none'}]`);
      console.log('\nPlugins:');
      for (const p of status.plugins) {
        const userState = p.userEnabled === true ? 'user:on' : p.userEnabled === false ? 'user:off' : 'user:-';
        const repoState = p.repoEnabled === true ? 'repo:on' : p.repoEnabled === false ? 'repo:off' : 'repo:-';
        console.log(`  • ${p.name.padEnd(18)} [${userState}, ${repoState}]  ${p.source}  — ${p.description}`);
      }
      return;
    }
    case 'link': {
      const res = linkMarketplace({ repoRoot, alias: flags.alias, dryRun: Boolean(flags.dryRun) });
      console.log(`${flags.dryRun ? '[dry-run] Would register' : 'Registered'} live local marketplace "${res.alias}" -> ${res.marketplace.repoRoot}`);
      console.log(`  Settings: ${res.settingsPath}`);
      if (flags.dryRun) {
        console.log(res.serialized);
      } else {
        console.log('  Tip: Open VS Code / Agents App -> Agent Customizations -> Plugins to toggle individual plugins, or run "install <plugin>".');
      }
      return;
    }
    case 'install': {
      const res = installLocalPlugins({
        repoRoot,
        pluginNames: args,
        scope: flags.scope || 'user',
        targetDir: flags.target,
        alias: flags.alias,
        selfContained: Boolean(flags.selfContained),
        disablePublished: Boolean(flags.disablePublished),
        dryRun: Boolean(flags.dryRun),
      });
      const specs = res.selected.map((p) => `${p.name}@${res.alias}`).join(', ');
      console.log(`${flags.dryRun ? '[dry-run] Would enable' : 'Enabled'} live local plugin(s): ${specs}`);
      for (const edit of res.edits) {
        console.log(`  ${flags.dryRun ? 'Preview' : 'Updated'}: ${edit.path}`);
        if (flags.dryRun) {
          console.log(edit.serialized);
        }
      }
      for (const warning of res.warnings) {
        console.warn(`Warning: ${warning}`);
      }
      if (!flags.dryRun) {
        console.log('Edits in your local checkout load live on the next session (no copy, no reinstall needed).');
      }
      return;
    }
    case 'uninstall': {
      const res = uninstallLocalPlugins({
        repoRoot,
        pluginNames: args,
        scope: flags.scope || 'user',
        targetDir: flags.target,
        alias: flags.alias,
        restorePublished: Boolean(flags.restorePublished),
        dryRun: Boolean(flags.dryRun),
      });
      console.log(`${flags.dryRun ? '[dry-run] Would remove' : 'Removed'} enablement for: ${res.removed.length ? res.removed.join(', ') : '(none active)'}`);
      console.log(`  Settings: ${res.settingsPath}`);
      if (flags.dryRun && res.serialized) {
        console.log(res.serialized);
      }
      return;
    }
    case 'unlink': {
      const res = unlinkMarketplace({
        repoRoot,
        scope: flags.scope || 'all',
        targetDir: flags.target,
        alias: flags.alias,
        restorePublished: Boolean(flags.restorePublished),
        dryRun: Boolean(flags.dryRun),
      });
      console.log(`${flags.dryRun ? '[dry-run] Would unlink' : 'Unlinked'} local marketplace "${res.alias}" (${res.edits.length} file(s) updated).`);
      for (const edit of res.edits) {
        console.log(`  ${flags.dryRun ? 'Preview' : 'Updated'}: ${edit.path}`);
        if (flags.dryRun) {
          console.log(edit.serialized);
        }
      }
      return;
    }
    case 'verify': {
      const res = verifyWithCli({
        repoRoot,
        pluginName: args[0],
        targetDir: flags.target,
        alias: flags.alias,
      });
      console.log(`Verified marketplace "${res.alias}" in ${res.cwd}:`);
      if (!res.matching.length) {
        console.error(`No plugins found for marketplace "${res.alias}"${args[0] ? ` (plugin "${args[0]}")` : ''}.`);
        process.exitCode = 1;
        return;
      }
      for (const p of res.matching) {
        console.log(`  • ${p.name}@${p.marketplace}  source=${p.source}  enabled=${p.enabled}  rootPath=${p.rootPath ?? '(none)'}`);
      }
      console.log('\nDiscovered skills:\n' + res.skillsOutput.trim());
      return;
    }
    default:
      throw new Error(`Unknown command "${command}". Run with --help for usage.`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
