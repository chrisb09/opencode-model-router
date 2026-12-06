# Migrating from `-auth` Plugins to ACP + Model Router

This guide explains how to migrate an existing OpenCode setup from the legacy
`opencode-antigravity-auth` and `opencode-vibe-auth` plugins to official ACP
agents (`agy acp` and `vibe-acp` via `opencode-acp-provider`), and update
`opencode-model-router` so subagent routing continues to work seamlessly.

---

## What changes and why

- **Direct sessions** use `acp-vibe/*` and `acp-antigravity/*` through
  `opencode-acp-provider`. The external CLI owns authentication, tool calls,
  and upstream requests.
- **Routed subagents** skip `acp-*` entries and automatically fall back to
  guarded native subscription providers (`opencode-go`, `openai`, and optionally
  `oneprovider`), because ACP does not expose the signed-in account or
  per-request token/cost bounds to OpenCode's transport guards.
- Because `opencode-acp-provider` intentionally returns unknown token usage to
  OpenCode (`cost: []`, `limit.context: 0`), per-request cost is not reported
  from ACP turns. Account-level usage windows can still be tracked separately in
  `ai-usage` (`https://usage.christian-f-brinkmann.de` or your local collector).

---

## 1. Prerequisites (ACP CLIs and login)

Verify that both official ACP commands work and are signed in under your user
account (no `root` required):

```sh
which vibe-acp agy
```

Sign in / confirm login for each CLI if you have not already done so:
- Mistral Vibe CLI (`vibe-acp`)
- Antigravity CLI (`agy`)

Also confirm `opencode-acp-provider` is installed (for example under
`~/.local/share/opencode-acp-provider/node_modules/opencode-acp-provider`).

---

## 2. Remove the legacy `-auth` plugins

Check both `~/.config/opencode/opencode.jsonc` and `~/.config/opencode/cli.json`
and remove any entries referencing `opencode-antigravity-auth` or
`opencode-vibe-auth`.

Keep `opencode-acp-provider` and `opencode-model-router/plugin` in
`~/.config/opencode/opencode.jsonc`:

```jsonc
{
  "plugins": [
    {
      "package": "/home/<user>/.local/share/opencode-acp-provider/node_modules/opencode-acp-provider",
      "options": {
        "mcp": false,
        "skills": false,
        "servers": [
          {
            "id": "vibe",
            "name": "Mistral Vibe (ACP)",
            "command": ["/home/<user>/.local/bin/vibe-acp"],
            "mode": "ask",
            "autoApprove": false
          },
          {
            "id": "antigravity",
            "name": "Antigravity (ACP)",
            "command": ["/home/<user>/.local/bin/agy", "acp", "--process-per-session"],
            "mode": "default",
            "autoApprove": false
          }
        ]
      }
    },
    {
      "package": "/home/<user>/git/opencode-model-router/plugin",
      "options": {
        "config": "/home/<user>/.config/opencode-model-router/config.json",
        "enabled": true
      }
    }
  ],
  "permissions": [
    { "action": "acp_tool", "resource": "*", "effect": "ask" }
  ]
}
```

Adjust paths (`<user>`, binary locations, and other plugins you use such as
`opencode-oneprovider` or `opencode-zcode-auth`) to match your machine.

---

## 3. Pull and install/update `opencode-model-router`

Pull the latest `opencode-model-router` so you have:
- `limit.context: 0` schema support for `acp-*` catalog entries (`src/schemas.ts`)
- Explicit direct-only ACP rejection in `recommend()` (`src/policy.ts`)
- Indexed SQLite concurrency queries (`src/ledger.ts`)
- Support for `opencode-go` `raw.usedPercent` collector payloads (`src/collector.ts`)
- The built-in `acp` routing profile (`config/profiles/acp.json`)
- Installer tolerance for removed `-auth` providers (`scripts/install.ts`)

```sh
cd ~/git/opencode-model-router
git pull --ff-only
bun install
bun test tests
```

### Existing model-router installation

Restart the background service so it loads the updated code and `acp` profile:

```sh
systemctl --user restart opencode-model-router.service
```

### Fresh model-router installation

Start OpenCode first (so the installer can discover active credentials and
`AI_USAGE_BASIC`), then run:

```sh
bun scripts/install.ts
```

---

## 4. Enable the `acp` routing profile

Activate the built-in `acp` profile so direct-session aliases resolve to
`acp-vibe/*` and `acp-antigravity/gemini-4-hydrogen#*` while every subagent role
and tier routes through guarded native fallbacks (`opencode-go`, `openai`, and
`oneprovider` if enabled):

- **Via MCP tool** inside OpenCode: call `model-router_set_default_profile`
  with `{ "name": "acp" }`.
- **Or via config file**: set `"defaultProfile": "acp"` in
  `~/.config/opencode-model-router/config.json`, then reload:

```sh
cd ~/git/opencode-model-router
bun src/cli.ts reload
```

*(If you want a custom profile—for instance enabling `allowPaid`/`allowKimi` or
pinning different effort variants—create or update a live profile under
`~/.config/opencode-model-router/profiles/` rather than editing repo files.)*

---

## 5. Verify everything works

1. **Restart or reload OpenCode** if it was running before the config changes,
   then confirm the ACP and Go models appear:

   ```sh
   opencode models | grep -E '^(acp-|opencode-go/|openai/)'
   ```

2. **Test direct inference** for ACP and OpenCode Go:

   ```sh
   opencode run --archived --title "Vibe ACP check" -m acp-vibe/deepseek-v4-1-flash-1017#high "Use no tools. Reply with exactly VIBE_ACP_OK."
   opencode run --archived --title "Antigravity ACP check" -m acp-antigravity/gemini-4-hydrogen#low "Use no tools. Reply with exactly ANTIGRAVITY_ACP_OK."
   opencode run --archived --title "OpenCode Go check" -m opencode-go/deepseek-v4.1-flash#low "Use no tools. Reply with exactly OPENCODE_GO_OK."
   ```

3. **Verify router status and subagent selection**:

   ```sh
   cd ~/git/opencode-model-router
   bun src/cli.ts status
   bun src/cli.ts recommend '{"role":"explore","tier":"LOW","importance":"normal","parentAgent":"build","parentSessionID":"ses_probe","directory":"'"$PWD"'","inputTokens":100,"modalities":["text"]}'
   ```

   Confirm `defaultProfile` is `"acp"` (or your custom profile), `opencode-go`
   windows have `"source": "provider"`, and `recommend` returns an eligible
   native fallback (`rejected: []`).
