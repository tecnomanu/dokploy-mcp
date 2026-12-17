---
name: dokploy
description: Safely operate Dokploy servers through the dokploy MCP server - read and change environment variables of applications, compose stacks and databases without losing other variables or leaking values, deploy or redeploy, and check deployments. Use whenever a task touches Dokploy env vars, a Dokploy deploy, or "the env of the app/stack on Dokploy" - e.g. "add FOO to the production env", "change the API key on Dokploy", "redeploy the stack", "did the deploy work?".
---

# Dokploy (safe env and deploys)

The `dokploy` MCP server exposes Dokploy's API as tools. Most are thin wrappers (`project-all`,
`compose-one`, `application-deploy`, ...). For env variables and deploys, use the safe tools below:
they exist because Dokploy **replaces the whole env string** on every save, so a careless write
deletes every variable it did not include.

## Tools to use

| Goal | Tool |
|---|---|
| Which Dokploy servers are configured | `dokploy-instances` |
| Find a service id | `project-all` (ids of applications, compose stacks and databases are nested in it) |
| See the variables of a service | `env-read` (values masked) |
| Add or change variables | `env-set` |
| Remove variables | `env-unset` |
| Apply the change (restart the service) | `service-deploy` |
| Did the deploy work? | `service-deployments`, then `deployment-readLogs` with a `deploymentId` |

Every tool takes an optional `instance` (see `dokploy-instances`); omit it for the default one.
`type` is one of `application`, `compose`, `postgres`, `mysql`, `mariadb`, `mongo`, `redis`, `libsql`;
`id` is that service's id (`composeId`, `applicationId`, ...).

## The procedure for changing env

1. **Find the service.** `project-all` → pick the application or compose stack. Confirm with the user
   which one if the name is ambiguous (staging vs production look alike).
2. **Read masked.** `env-read` shows keys only (`KEY=***`), whether each is empty, and a `fingerprint`.
   Do not use `reveal` unless the task really needs one current value; it returns exactly one value.
   Never paste a revealed value into chat, a file, a commit or a memory.
3. **Dry run.** `env-set` / `env-unset` without `apply` returns the key-level diff
   (`added` / `changed` / `removed`) and writes nothing. Check it is exactly what you intend.
4. **Write.** Call again with `apply: true` and `expectFingerprint` from step 2 or 3, so the write is
   refused if someone changed the env in between. The tool merges into the current env, writes the full
   result, reads it back and returns `verified: true` only if the only differences are the intended keys.
5. **If `verified` is false, stop.** Nothing is rolled back automatically. Report the returned diff to
   the user and run `env-read` before doing anything else.
6. **Saving does not redeploy.** The running service still has the old values until it is deployed.
   Tell the user, and deploy only as described below.

## Deploying

- `service-deploy` restarts a running service. **On production, ask the user before deploying**, and
  say which service and instance. It requires `confirm: true`.
- `mode: "deploy"` pulls/builds and starts; `mode: "redeploy"` rebuilds the current source.
- `wait: true` polls until the new deployment finishes and returns its status. Otherwise check with
  `service-deployments`. On `error`, read the log with `deployment-readLogs` (build logs can contain
  secrets the app printed: summarise, do not paste them).

## Never

- Never call `compose-update`, `application-update` with an `env` field, or any `*-saveEnvironment`
  tool to change single variables: they replace the whole env. Their descriptions say so.
- Never send a partial env, or an env you reconstructed from masked output.
- Never print, log, commit or store an API key or an env value. Values you set are never echoed back
  by these tools; keep it that way in your own messages.
- Never write to a production stack to "test" something. Use a throwaway service the user approves.

## Configuration (for whoever installs the server)

One instance: `DOKPLOY_URL` and `DOKPLOY_API_KEY`. Several: `DOKPLOY_<NAME>_URL` and
`DOKPLOY_<NAME>_API_KEY` per instance (`<NAME>` becomes the lowercase instance name, `_` → `-`),
plus `DOKPLOY_DEFAULT_INSTANCE`, or a JSON file in `DOKPLOY_CONFIG`. Keep keys in the MCP client's
secret store, never in a repo.
