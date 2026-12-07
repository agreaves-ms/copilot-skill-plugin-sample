import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  getRepoLocalSettingsPath,
  getStatus,
  getUserSettingsPath,
  installLocalPlugins,
  linkMarketplace,
  stripJsonc,
  uninstallLocalPlugins,
  unlinkMarketplace,
  verifyWithCli,
} from '../scripts/local-plugin.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeTempEnv(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const home = path.join(root, 'copilot-home');
  const cache = path.join(root, 'copilot-cache');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(cache, { recursive: true });
  return {
    root,
    home,
    cache,
    env: { ...process.env, COPILOT_HOME: home, COPILOT_CACHE_HOME: cache },
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

function hasCopilotCli() {
  try {
    execFileSync('copilot', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

describe('stripJsonc', () => {
  it('strips line/block comments and trailing commas while preserving URLs in strings', () => {
    const input = `{
      // Line comment
      "url": "https://example.com/a//b/*not-a-comment*/",
      /* Block
         comment */
      "enabledPlugins": {
        "a@b": true,
      },
    }`;
    const { text, hasComments } = stripJsonc(input);
    assert.equal(hasComments, true);
    assert.deepEqual(JSON.parse(text), {
      url: 'https://example.com/a//b/*not-a-comment*/',
      enabledPlugins: { 'a@b': true },
    });
  });
});

describe('local-plugin configuration management', () => {
  it('installs a single plugin in user scope without colliding with published marketplace', () => {
    const lab = makeTempEnv('local-plugin-unit-user-');
    try {
      const userSettingsPath = getUserSettingsPath(lab.env);
      fs.writeFileSync(
        userSettingsPath,
        `// Existing user config\n{\n  "model": "auto",\n  "extraKnownMarketplaces": {\n    "sample-marketplace": { "source": { "source": "github", "repo": "agreaves-ms/copilot-skill-plugin-sample" } }\n  },\n  "enabledPlugins": {\n    "sample-core@sample-marketplace": true,\n    "sample-alpha@sample-marketplace": true\n  }\n}\n`,
        'utf8'
      );

      const res = installLocalPlugins({
        repoRoot: REPO_ROOT,
        pluginNames: ['sample-alpha'],
        scope: 'user',
        disablePublished: true,
        env: lab.env,
      });

      assert.equal(res.alias, 'sample-marketplace-local');
      assert.equal(fs.existsSync(`${userSettingsPath}.bak`), true);

      const updated = JSON.parse(fs.readFileSync(userSettingsPath, 'utf8'));
      assert.equal(updated.model, 'auto');
      assert.equal(updated.extraKnownMarketplaces['sample-marketplace'].source.source, 'github');
      assert.deepEqual(updated.extraKnownMarketplaces['sample-marketplace-local'], {
        source: { source: 'directory', path: REPO_ROOT },
      });
      assert.equal(updated.enabledPlugins['sample-alpha@sample-marketplace-local'], true);
      assert.equal(updated.enabledPlugins['sample-beta@sample-marketplace-local'], undefined);
      assert.equal(updated.enabledPlugins['sample-alpha@sample-marketplace'], false);
      assert.equal(updated.enabledPlugins['sample-core@sample-marketplace'], false);

      // Uninstall with --restore-published restores published entries and preserves unrelated settings.
      uninstallLocalPlugins({
        repoRoot: REPO_ROOT,
        pluginNames: ['sample-alpha'],
        scope: 'user',
        restorePublished: true,
        env: lab.env,
      });
      const afterUninstall = JSON.parse(fs.readFileSync(userSettingsPath, 'utf8'));
      assert.equal(afterUninstall.enabledPlugins['sample-alpha@sample-marketplace-local'], undefined);
      assert.equal(afterUninstall.enabledPlugins['sample-alpha@sample-marketplace'], true);
      assert.equal(afterUninstall.enabledPlugins['sample-core@sample-marketplace'], true);

      // Unlink removes local marketplace alias while leaving GitHub marketplace untouched.
      unlinkMarketplace({ repoRoot: REPO_ROOT, scope: 'user', env: lab.env });
      const afterUnlink = JSON.parse(fs.readFileSync(userSettingsPath, 'utf8'));
      assert.equal(afterUnlink.extraKnownMarketplaces['sample-marketplace-local'], undefined);
      assert.equal(afterUnlink.extraKnownMarketplaces['sample-marketplace'].source.source, 'github');
    } finally {
      lab.cleanup();
    }
  });

  it('supports hybrid repo scope and self-contained repo scope with relative paths', () => {
    const lab = makeTempEnv('local-plugin-unit-repo-');
    try {
      const targetRepo = path.join(lab.root, 'consumer-app');
      fs.mkdirSync(targetRepo, { recursive: true });
      fs.writeFileSync(path.join(targetRepo, '.gitignore'), '.github/copilot/settings.local.json\n');

      // Hybrid mode: marketplace in user settings, enablement in target repo settings.local.json.
      const hybridRes = installLocalPlugins({
        repoRoot: REPO_ROOT,
        pluginNames: ['sample-alpha'],
        scope: 'repo',
        targetDir: targetRepo,
        env: lab.env,
      });
      assert.equal(hybridRes.warnings.length, 0);

      const userJson = JSON.parse(fs.readFileSync(getUserSettingsPath(lab.env), 'utf8'));
      const repoJson = JSON.parse(fs.readFileSync(getRepoLocalSettingsPath(targetRepo), 'utf8'));
      assert.deepEqual(userJson.extraKnownMarketplaces['sample-marketplace-local'], {
        source: { source: 'directory', path: REPO_ROOT },
      });
      assert.equal(userJson.enabledPlugins, undefined);
      assert.equal(repoJson.extraKnownMarketplaces, undefined);
      assert.deepEqual(repoJson.enabledPlugins, { 'sample-alpha@sample-marketplace-local': true });

      // Clean and test self-contained mode inside a copy of the plugin repo itself.
      unlinkMarketplace({ repoRoot: REPO_ROOT, scope: 'all', targetDir: targetRepo, env: lab.env });
      const repoCopy = path.join(lab.root, 'plugin-repo-copy');
      fs.cpSync(REPO_ROOT, repoCopy, { recursive: true });

      installLocalPlugins({
        repoRoot: repoCopy,
        pluginNames: ['sample-beta'],
        scope: 'repo',
        selfContained: true,
        env: lab.env,
      });
      const selfJson = JSON.parse(fs.readFileSync(getRepoLocalSettingsPath(repoCopy), 'utf8'));
      assert.deepEqual(selfJson.extraKnownMarketplaces['sample-marketplace-local'], {
        source: { source: 'directory', path: '.' },
      });
      assert.deepEqual(selfJson.enabledPlugins, { 'sample-beta@sample-marketplace-local': true });
    } finally {
      lab.cleanup();
    }
  });

  it('supports dry-run without writing files and rejects unknown plugins', () => {
    const lab = makeTempEnv('local-plugin-unit-dry-');
    try {
      const res = installLocalPlugins({
        repoRoot: REPO_ROOT,
        pluginNames: ['sample-alpha'],
        scope: 'user',
        dryRun: true,
        env: lab.env,
      });
      assert.equal(res.edits[0].written, false);
      assert.equal(fs.existsSync(getUserSettingsPath(lab.env)), false);

      assert.throws(
        () =>
          installLocalPlugins({
            repoRoot: REPO_ROOT,
            pluginNames: ['does-not-exist'],
            scope: 'user',
            env: lab.env,
          }),
        /Unknown plugin "does-not-exist"/
      );
    } finally {
      lab.cleanup();
    }
  });

  it('reports link and status accurately', () => {
    const lab = makeTempEnv('local-plugin-unit-status-');
    try {
      linkMarketplace({ repoRoot: REPO_ROOT, env: lab.env });
      const status = getStatus({ repoRoot: REPO_ROOT, env: lab.env });
      assert.equal(status.user.linked, true);
      assert.equal(status.marketplace.alias, 'sample-marketplace-local');
      assert.ok(status.plugins.some((p) => p.name === 'sample-alpha' && p.userEnabled === null));
    } finally {
      lab.cleanup();
    }
  });
});

describe('Copilot CLI live end-to-end integration', { skip: !hasCopilotCli() }, () => {
  it('loads ONLY the selected plugin live from disk with zero copies and instant edit visibility', () => {
    const lab = makeTempEnv('local-plugin-e2e-live-');
    try {
      const repoCopy = path.join(lab.root, 'sample-repo');
      const otherProject = path.join(lab.root, 'other-project');
      fs.cpSync(REPO_ROOT, repoCopy, { recursive: true });
      fs.mkdirSync(otherProject, { recursive: true });
      execFileSync('git', ['init', '-q'], { cwd: otherProject });
      fs.writeFileSync(
        path.join(lab.home, 'config.json'),
        JSON.stringify({ trustedFolders: [repoCopy, otherProject] })
      );

      installLocalPlugins({
        repoRoot: repoCopy,
        pluginNames: ['sample-alpha'],
        scope: 'user',
        env: lab.env,
      });

      // Verify via real Copilot CLI from another project directory.
      const check1 = verifyWithCli({
        repoRoot: repoCopy,
        pluginName: 'sample-alpha',
        targetDir: otherProject,
        env: lab.env,
      });
      assert.equal(check1.matching.length, 1);
      assert.equal(check1.matching[0].source, 'live');
      assert.equal(check1.matching[0].enabled, true);
      assert.match(check1.skillsOutput, /alpha-greet/);
      assert.doesNotMatch(check1.skillsOutput, /beta-check/);
      assert.equal(fs.existsSync(path.join(lab.home, 'installed-plugins')), false);

      // Edit SKILL.md directly in the local working tree and verify immediate pickup without reinstall.
      const skillFile = path.join(repoCopy, '.github/plugins/alpha/skills/alpha/alpha-greet/SKILL.md');
      const updatedBody = fs.readFileSync(skillFile, 'utf8').replace(
        'verifying local plugin discovery and live reload',
        'LIVE_EDIT_VERIFIED_E2E'
      );
      fs.writeFileSync(skillFile, updatedBody);

      const check2 = verifyWithCli({
        repoRoot: repoCopy,
        pluginName: 'sample-alpha',
        targetDir: otherProject,
        env: lab.env,
      });
      assert.match(check2.skillsOutput, /LIVE_EDIT_VERIFIED_E2E/);
    } finally {
      lab.cleanup();
    }
  });

  it('scopes hybrid repo install strictly to the target repository while keeping global marketplace visibility', () => {
    const lab = makeTempEnv('local-plugin-e2e-hybrid-');
    try {
      const targetProject = path.join(lab.root, 'target-project');
      const unrelatedProject = path.join(lab.root, 'unrelated-project');
      fs.mkdirSync(targetProject, { recursive: true });
      fs.mkdirSync(unrelatedProject, { recursive: true });
      execFileSync('git', ['init', '-q'], { cwd: targetProject });
      execFileSync('git', ['init', '-q'], { cwd: unrelatedProject });
      fs.writeFileSync(
        path.join(lab.home, 'config.json'),
        JSON.stringify({ trustedFolders: [targetProject, unrelatedProject] })
      );

      installLocalPlugins({
        repoRoot: REPO_ROOT,
        pluginNames: ['sample-alpha'],
        scope: 'repo',
        targetDir: targetProject,
        env: lab.env,
      });

      const inTarget = verifyWithCli({
        repoRoot: REPO_ROOT,
        pluginName: 'sample-alpha',
        targetDir: targetProject,
        env: lab.env,
      });
      assert.equal(inTarget.matching[0].enabled, true);
      assert.match(inTarget.skillsOutput, /alpha-greet/);

      const inUnrelated = verifyWithCli({
        repoRoot: REPO_ROOT,
        pluginName: 'sample-alpha',
        targetDir: unrelatedProject,
        env: lab.env,
      });
      assert.equal(inUnrelated.matching[0].enabled, false);
      assert.doesNotMatch(inUnrelated.skillsOutput, /alpha-greet/);
    } finally {
      lab.cleanup();
    }
  });

  it('resolves self-contained relative "." path even from nested subdirectories', () => {
    const lab = makeTempEnv('local-plugin-e2e-self-');
    try {
      const repoCopy = path.join(lab.root, 'sample-repo');
      fs.cpSync(REPO_ROOT, repoCopy, { recursive: true });
      fs.writeFileSync(
        path.join(lab.home, 'config.json'),
        JSON.stringify({ trustedFolders: [repoCopy] })
      );

      installLocalPlugins({
        repoRoot: repoCopy,
        pluginNames: ['sample-beta'],
        scope: 'repo',
        selfContained: true,
        env: lab.env,
      });

      const nestedDir = path.join(repoCopy, '.github', 'plugins', 'beta');
      const check = verifyWithCli({
        repoRoot: repoCopy,
        pluginName: 'sample-beta',
        targetDir: nestedDir,
        env: lab.env,
      });
      assert.equal(check.matching.length, 1);
      assert.equal(check.matching[0].source, 'live');
      assert.equal(check.matching[0].enabled, true);
      assert.match(check.skillsOutput, /beta-check/);
      assert.doesNotMatch(check.skillsOutput, /alpha-greet/);
    } finally {
      lab.cleanup();
    }
  });
});
