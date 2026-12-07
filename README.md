# copilot-skill-plugin-sample

Sample multi-plugin repository mirroring `microsoft/hve-core`'s split-plugin layout, used to research, test, and verify **local plugin installation workflows** across:

* **Visual Studio Code** (`microsoft/vscode`, Copilot harness)
* **VS Code Agents App** (Agents Window / Copilot Agent Host)
* **GitHub Copilot App** (`github/app`)
* **GitHub Copilot CLI** (`copilot`)

## Repository Layout

```text
.github/
  plugin/
    marketplace.json          # Multi-plugin catalog ("sample-marketplace")
  plugins/
    alpha/                    # sample-alpha (Copilot plugin.json format, mirrors hve-base)
      plugin.json
      agents/alpha/alpha-helper.agent.md
      instructions/alpha/alpha-style.instructions.md
      skills/alpha/alpha-greet/SKILL.md
    beta/                     # sample-beta (Copilot plugin.json format, mirrors hve-sdlc)
      plugin.json
      agents/beta/beta-reviewer.agent.md
      instructions/beta/beta-rules.instructions.md
      skills/beta/beta-check/SKILL.md
    gamma/                    # sample-gamma (Agent Plugins 1.0 $schema format)
      plugin.json
      skills/gamma-ping/SKILL.md
      com.github.copilot/
        agents/gamma-agent.agent.md
        rules/gamma-guide.instructions.md
plugin.json                   # Root bundle ("sample-core", mirrors hve-core root plugin)
scripts/
  local-plugin.mjs            # Zero-dependency cross-platform local live plugin installer
tests/
  local-plugin.test.mjs       # Unit + end-to-end Copilot CLI tests
```

## Recommended Local Install Architecture

All four target clients share the **Copilot CLI / Copilot SDK runtime** (`~/.copilot/settings.json` plus repository `.github/copilot/settings.local.json`).

The key mechanism supported natively by that runtime is a **directory-source marketplace** (`"source": "directory"`), which loads every path-sourced plugin **live from disk** (nothing is copied to `~/.copilot/installed-plugins/`, and edits take effect on the next session or mid-session customization reload).

### Why a `-local` Marketplace Alias Solves Every Pain Point

Running `copilot plugin marketplace add /path/to/local-repo` directly fails with `Marketplace "<name>" already registered` if the developer already has the published GitHub marketplace installed (for example `microsoft/hve-core` using `"name": "hve-core"`).

However, Copilot CLI/SDK keys marketplaces by their property name in `extraKnownMarketplaces` — even when `.github/plugin/marketplace.json` declares the published name. Registering the local clone under `<marketplace-name>-local`:

```json
{
  "extraKnownMarketplaces": {
    "sample-marketplace-local": {
      "source": {
        "source": "directory",
        "path": "/abs/path/to/copilot-skill-plugin-sample"
      }
    }
  },
  "enabledPlugins": {
    "sample-alpha@sample-marketplace-local": true
  }
}
```

gives developers:

1. **Selective single-plugin installation** — enable only `sample-alpha@sample-marketplace-local` while `sample-beta`, `sample-gamma`, and `sample-core` remain disabled.
2. **Live edits with zero reinstall** — nothing is copied; edits to skills, agents, or canvases/extensions apply immediately on the next session (or mid-session reload).
3. **Zero collision with published marketplaces** — coexists cleanly alongside the published GitHub marketplace without overwriting or pruning it.
4. **Full cross-tool parity** — discovered natively by VS Code (Copilot harness), the VS Code Agents App, the GitHub Copilot App, and Copilot CLI.

## Quick Start

### 1. List available local plugins and status

```bash
npm run plugin:local:list
```

### 2. Install one specific plugin globally (live across all repos & all tools)

```bash
npm run plugin:local:install -- sample-alpha
```

If you also have the published plugin installed globally and want to shadow it temporarily to avoid duplicate agents/skills:

```bash
npm run plugin:local:install -- sample-alpha --disable-published
```

### 3. Install one specific plugin for a single repository only (hybrid mode)

Registers the local directory marketplace in `~/.copilot/settings.json` (with all plugins disabled globally so VS Code and the Agents App still show them in **Agent Customizations → Plugins**) and enables the chosen plugin only in `<target>/.github/copilot/settings.local.json` (gitignored):

```bash
# Inside this repository:
npm run plugin:local:install -- sample-alpha --scope repo

# Against another test repository:
npm run plugin:local:install -- sample-alpha --scope repo --target ../my-test-app
```

For a strictly repo-local setup that makes **no** edits to `~/.copilot/settings.json` (using a relative `"path": "."` or relative sibling path inside `.github/copilot/settings.local.json`):

```bash
npm run plugin:local:install -- sample-alpha --scope repo --self-contained
```

> **Note:** In `--self-contained` mode, Copilot runtime sessions (CLI, VS Code Copilot sessions, GitHub Copilot App sessions) load the plugin automatically when the repository is trusted, but VS Code's **Agent Customizations → Plugins** list only enumerates marketplaces registered globally in `~/.copilot/settings.json`. Prefer default hybrid `--scope repo` when you want VS Code / Agents App UI visibility as well.

### 4. Register only the marketplace and toggle plugins in the UI

```bash
npm run plugin:local:link
```

Then open **Agent Customizations → Plugins** in VS Code or the VS Code Agents App to toggle individual local plugins globally or per workspace.

### 5. Verify and clean up

```bash
# Verify live discovery via Copilot CLI
npm run plugin:local:verify -- sample-alpha

# Disable/remove a plugin (add --restore-published to re-enable shadowed published plugins)
npm run plugin:local:uninstall -- sample-alpha --restore-published

# Unlink the local marketplace alias cleanly
npm run plugin:local:unlink -- --restore-published
```

## Comparison of Local Install Approaches

| Approach | Selective Single Plugin | Live Edits (No Copy) | VS Code (Copilot) | VS Code Agents App | GitHub Copilot App | Copilot CLI | Notes / Caveats |
| --- | :---: | :---: | :---: | :---: | :---: | :---: | --- |
| **Directory marketplace with `-local` alias** (`~/.copilot/settings.json`, or hybrid + `.github/copilot/settings.local.json`) | Yes | Yes | Yes | Yes | Yes\* | Yes | **Recommended.** Coexists with published marketplace; supports global & per-repo enablement; loads skills, agents, and canvas extensions live. |
| **Native `copilot plugin marketplace add <local-path>` + `install <plugin>@<mp>`** | Yes | Yes | Yes | Yes | Yes\* | Yes | Zero scripts needed, but **fails if the published marketplace with the same `name` is already registered**. |
| **Self-contained `.github/copilot/settings.local.json`** (`"path": "."` or relative sibling path) | Yes | Yes | Sessions only | Sessions only | Sessions only | Yes | Zero global state; works even from nested subdirs. Not listed in VS Code's Plugins UI unless marketplace is also registered globally. |
| **VS Code `chat.pluginLocations`** (User settings) | Yes | Yes | Yes | Yes | **No** | **No** | `ConfigurationScope.MACHINE` (cannot be committed in `.vscode/settings.json`). Editor-only; ignored by Copilot CLI and GitHub Copilot App. |
| **Direct local path install** (`copilot plugin install ./.github/plugins/alpha` or VS Code *Install Plugin from Source*) | Yes | **No** (copies to `_direct/`) | Yes | Yes | Yes | Yes | **Deprecated** by Copilot CLI (`Warning: Direct plugin installs ... are deprecated`). Copies files so edits do not live-reload. |
| **CLI `--plugin-dir <path>`** | Yes | Yes | **No** | **No** | **No** | Yes | Ephemeral to a single CLI invocation; does not persist across GUI tools. |
| **`.vscode/settings.json` `chat.agent*Locations` / `chat.agentSkillsLocations`** | **No** (all folders) | Yes | Yes | Yes | **No** | **No** | Editor-only; loads every listed folder instead of one plugin; causes duplicate agents/skills if combined with a plugin install. |

*\*In GitHub Copilot App (`github/app`), live directory-marketplace plugins load their skills and agents in sessions (verified against the bundled Copilot SDK 1.0.119-3), though open issue `github/app#4710` tracks a UI display omission in **Customize → Plugins → Installed** on some app builds.*

## Verified Edge Cases & Caveats

1. **Avoid duplicate loading with `.vscode/settings.json`:** If a repo lists `.github/plugins/...` in `.vscode/settings.json` (`chat.agentFilesLocations`, `chat.agentSkillsLocations`) *and* you also enable a local plugin, VS Code forwards the standalone locations alongside the plugin, causing duplicate agents/skills.
2. **Gitignore `.github/copilot/settings.local.json`:** Always ensure `.github/copilot/settings.local.json` is in `.gitignore` so personal dev toggles are never committed.
3. **Plugin `rules` (`.instructions.md`) in Copilot CLI 1.0.119-3:** Empirically, Copilot CLI's `instructions.discover` / `copilot instruction list` currently loads `.mdc` files when `plugin.json` points `"rules"` to a directory, and ignores `.instructions.md` files (see `github/copilot-cli#5440`), whereas VS Code's own plugin parser reads `.instructions.md` rules. Skills, custom agents, and canvas extensions load live across all tools.
4. **No `file://` URIs in Copilot CLI:** `copilot plugin marketplace add` expects a raw filesystem path (`/abs/path`), not `file:///...` (unlike VS Code's `chat.plugins.marketplaces` setting, which expects `file:///...`).

## Running Tests

```bash
npm test
```
