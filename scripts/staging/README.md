# Staging rotation rehearsal

A Worker that hosts this package from `src/` (the Durable Object, the rotation
Workflow, and operator routes behind a bearer token), to run one rotation
against a real store before production (`spec.secret-rotation.md`, open
question 1). It is not an app: no webhooks, no admin UI.

Use a dev store of a test app: the run rotates and revokes the client secret.

## Setup (once)

```bash
npm exec -w scripts/staging -- cf auth login
npm run staging:kv              # copy the printed id into scripts/staging/cloudflare.config.ts (SESSION)
npm run staging -- init            # operator token and a staging keyring, in .rehearsal/staging.json
npm run staging -- deploy          # build and deploy with the secrets; prints the workers.dev URL
npm run staging -- url https://shop-sessions-staging.<subdomain>.workers.dev
```

The Worker is configured in `cloudflare.config.ts` and built with Vite
(`vite.config.ts`); this directory is an npm workspace of the package, so the
root `npm install` installs `cf` and the Vite plugin. `cf` is declared only
here: run it through the workspace (`npm exec -w scripts/staging -- cf …`).
If your login covers more than one account, set `CLOUDFLARE_ACCOUNT_ID`: in
`.env` for `deploy` (operate.ts loads it), and in the shell for `staging:kv`. `deploy` reads `.env` and
pipes SHOPIFY_API_KEY/SECRET, the keyring and the operator token to
`cf deploy --secrets-file /dev/stdin`, so nothing is written to disk or printed,
and the code and secrets go out as one version.

## Install the canary

`https://localhost/callback` must be an allowed redirect URL (as for
`scripts/rehearsal`).

```bash
npm run staging -- install-url <shop>                 # open it, approve
npm run staging -- install '<the https://localhost/callback?… URL>'
npm run staging -- describe <shop>                    # state: ok, with keyring and credentials
```

## Rotate the client secret

```bash
npm run staging -- start api-secret <shop> 1          # one stage of 1 shop, then the full pass
```

1. In the Dev Dashboard, generate a new secret and keep the old one active. In
   `.env`, set `SHOPIFY_API_SECRET=<new>`, then `npm run staging -- deploy` (one deploy).
2. `npm run staging -- event <id> api-secret-deployed`. Check with `npm run staging -- status <id>`
   until it waits for `approve-after-1`, then send that event.
3. When it waits for `api-secret-revoked`: revoke the old secret in the Dev
   Dashboard, then send `api-secret-revoked`.
4. `status` shows `complete` with the stragglers. If it is waiting on
   `ack-stragglers`, read the output first.

A failed instance keeps its lock: `npm run staging -- unlock api-secret`.

## Rotate the keyring

The staging keyring lives in `.rehearsal/staging.json`, and `cloudflare.config.ts` sets
`KEYRING_RETENTION` to 2 minutes, so this needs no Dev Dashboard step.

```bash
npm run staging -- start keyring <shop>
npm run staging -- keyring-add                        # new,old in one deploy
npm run staging -- event <id> keyring-deployed
# after the retention, when status shows it waiting:
npm run staging -- event <id> approve-drop
npm run staging -- keyring-drop                       # keep only the new key
npm run staging -- event <id> keyring-dropped
```
