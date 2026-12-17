![dokploy-mcp: let AI agents run Dokploy without ever wiping an env](docs/assets/banner.png)

# Dokploy MCP (safe env)

An MCP server for [Dokploy](https://dokploy.com) that lets AI agents change environment variables
**without wiping the rest of the env, without leaking values, and with proof of what changed**,
plus deploys, deployment status and every endpoint of the Dokploy API.

It is a fork of the official [Dokploy/mcp](https://github.com/Dokploy/mcp) (Apache-2.0): all of its
generated API tools are kept, and this fork adds:

- **Safe env tools** — `env-read`, `env-set`, `env-unset` for applications, compose stacks and
  databases. Values are masked, writes merge into the current env, run as a dry run by default,
  and are read back and verified.
- **Deploy tools** — `service-deploy` (optionally waits for the result) and `service-deployments`.
- **Several Dokploy servers in one MCP server**, with an `instance` argument on every tool.
- **An agent skill** ([`skills/dokploy/SKILL.md`](skills/dokploy/SKILL.md)) with the safe procedure.
- A smaller default toolset (`standard` preset) so clients do not choke on 600 tools.

## Why

Dokploy's `compose.update`, `application.saveEnvironment` and the database `saveEnvironment`
procedures take the **whole env as one string** and replace it. An agent that wants to add one
variable and sends only that line deletes every other variable of the service. The safe tools do the
only correct thing every time:

1. read the current env (`<router>.one`),
2. merge the requested keys into it, keeping every other line byte-for-byte (comments, order, quoting),
3. write the full result (sending back an application's build args and build secrets unchanged),
4. read it back and check that **only** the intended keys changed (`verified: true`),
5. remind you that saving does not redeploy.

## Tools added by this fork

| Tool | What it does |
|---|---|
| `dokploy-instances` | Lists the configured Dokploy instances and the default one. |
| `env-read` | Env of a service as `KEY=***`, with an `empty` flag per key and a fingerprint. `reveal: "NAME"` returns that one value only. |
| `env-set` | Sets variables. Dry run by default: returns `added` / `changed` keys, no values. `apply: true` writes and verifies. `expectFingerprint` refuses the write if the env changed since you read it. |
| `env-unset` | Removes variables, same cycle as `env-set`. |
| `service-deploy` | `deploy` or `redeploy` an application or compose stack. Requires `confirm: true`; `wait: true` polls until it finishes. |
| `service-deployments` | Latest deployments, newest first: id, title, status, times, error message. |

`type` is `application`, `compose`, `postgres`, `mysql`, `mariadb`, `mongo`, `redis` or `libsql`, and
`id` is the service id (`composeId`, `applicationId`, ...). Diffs and results never contain values.

The generated tools that replace the whole env (`compose-update`, `application-update`,
`*-saveEnvironment`) are still there for compatibility, with a warning in their description.
For the full list of generated tools see [TOOLS.md](TOOLS.md).

### Example

```text
env-read      { "type": "compose", "id": "<composeId>" }
  -> 24 variables, all values masked, fingerprint "3f9c1a0b7d2e"
env-set       { "type": "compose", "id": "<composeId>", "vars": { "FEATURE_X": "on" } }
  -> Dry run, nothing written: added FEATURE_X
env-set       { ..., "apply": true, "expectFingerprint": "3f9c1a0b7d2e" }
  -> Env saved and verified: added FEATURE_X. Saving does not redeploy.
service-deploy { "type": "compose", "id": "<composeId>", "confirm": true, "wait": true }
  -> Deployment finished with status "done"
```

## Install

Requires Node.js 20 or later.

```bash
git clone https://github.com/tecnomanu/dokploy-mcp.git
cd dokploy-mcp
pnpm install   # or: npm install (builds through the prepare script)
pnpm build
```

Then point your MCP client at `node /path/to/dokploy-mcp/build/index.js`. For example, Claude Code:

```bash
claude mcp add dokploy --scope user \
  -e DOKPLOY_URL=https://dokploy.example.com \
  -e DOKPLOY_API_KEY=your-api-key \
  -- node /path/to/dokploy-mcp/build/index.js
```

Any other client takes the same command, args and env. Client-specific snippets (Cursor, VS Code,
Claude Desktop, Docker, HTTP transport) are in [docs/UPSTREAM_README.md](docs/UPSTREAM_README.md);
replace `npx -y @dokploy/mcp` with the `node .../build/index.js` command above.

Create the API key in Dokploy under **Settings → Profile → API/CLI**. Keep it in your client's secret
store or environment, never in a repository.

### The skill

Copy or link `skills/dokploy` into your agent's skills folder (for Claude Code:
`~/.claude/skills/dokploy`). It tells the agent to read masked, dry-run first, write with a
fingerprint, check `verified`, and ask before deploying production.

## Configuration

### One Dokploy server

| Variable | Description |
|---|---|
| `DOKPLOY_URL` | Panel URL, e.g. `https://dokploy.example.com` (a trailing `/api` is accepted). |
| `DOKPLOY_API_KEY` | API key for that server. |

### Several Dokploy servers

Either one pair per instance:

```bash
DOKPLOY_PROD_URL=https://dokploy.example.com
DOKPLOY_PROD_API_KEY=...
DOKPLOY_LAB_URL=http://192.0.2.10:3000
DOKPLOY_LAB_API_KEY=...
DOKPLOY_DEFAULT_INSTANCE=lab
```

`DOKPLOY_<NAME>_URL` creates the instance `<name>` in lowercase, with `_` turned into `-`
(`DOKPLOY_EDGE_EU_URL` → `edge-eu`). `DOKPLOY_<NAME>_CUSTOM_HEADERS` adds headers for that one.

Or a JSON file named by `DOKPLOY_CONFIG`:

```json
{
  "default": "prod",
  "instances": {
    "prod": { "url": "https://dokploy.example.com", "apiKeyEnv": "PROD_DOKPLOY_KEY" },
    "lab": { "url": "http://192.0.2.10:3000", "apiKey": "..." }
  }
}
```

`apiKeyEnv` names another environment variable holding the key, so the file itself can stay free of
secrets. Without `DOKPLOY_DEFAULT_INSTANCE` (or `default` in the file) the default is the
`DOKPLOY_URL` instance, or else the first one found.

### Other settings

| Variable | Default | Description |
|---|---|---|
| `DOKPLOY_TOOL_PRESET` | `standard` | Generated tools to load: `standard` (project, environment, application, compose, domain, deployment, postgres, mysql), `all` (600+ tools), `minimal`, `core`, `deploy`, `databases`, `git`. The safe tools are always loaded. |
| `DOKPLOY_ENABLED_TAGS` | | Comma-separated tags to load instead of a preset (e.g. `project,compose,redis`). |
| `DOKPLOY_DISABLED_TAGS` | | Tags to drop after the preset. `safe` drops the safe tools. |
| `DOKPLOY_CUSTOM_HEADERS` | | JSON object of extra headers for every instance (e.g. Cloudflare Access service tokens). |
| `DOKPLOY_REDACT_ENV` | `true` | Redacts env, compose files, passwords, tokens and keys from generated tools' responses. |
| `DOKPLOY_REDACT_FIELDS` | see upstream | Field names to redact. |
| `DOKPLOY_TIMEOUT` | `30000` | Request timeout in ms. |

## Security notes

- API keys are only sent as the `x-api-key` header to their own instance. They are never logged or
  returned by a tool.
- Env values are never logged and never returned, except the single key named in `env-read`'s
  `reveal`. Dry runs and diffs list key names only.
- `service-deploy` requires `confirm: true`, and the skill tells agents to ask before deploying
  production. The server itself cannot know which of your services is production.
- Deployment logs (`deployment-readLogs`) are returned as Dokploy stores them; if your build prints
  secrets, they will be there.

## Development

```bash
pnpm install
pnpm test          # unit tests, Dokploy API mocked
pnpm lint
pnpm type-check
pnpm build
```

`scripts/live-readonly-check.ts` runs a **read-only** check against real servers through the built
server (lists projects, reads one env masked, lists deployments) and prints counts only:

```bash
pnpm build
DOKPLOY_URL=https://dokploy.example.com DOKPLOY_API_KEY=... pnpm live:check
```

`scripts/live-write-check.ts` checks the env tools for real: it creates a throwaway project with a
compose and an application, sets, changes and unsets variables on both, verifies every step, and
removes the project. It never deploys. Run it only on a server where a throwaway project is fine:

```bash
DOKPLOY_URL=https://dokploy.example.com DOKPLOY_API_KEY=... pnpm live:write-check
```

Regenerate the API tools from Dokploy's OpenAPI document with `pnpm generate:all`.

## License

Apache-2.0, same as the original. See [LICENSE](LICENSE) and [NOTICE](NOTICE). The original server is
by Dokploy Technologies, Inc. and its contributors.
