# Live Esports Scores

Static site (GitHub Pages) showing live Dota 2 and CS2 scores from GRID.

```
site/    static frontend, deployed by .github/workflows/pages.yml
worker/  Cloudflare Worker proxy that holds the GRID API key
```

The browser never sees the key: the site calls the Worker, which adds `x-api-key`
and forwards read-only GraphQL queries to GRID, with a 5s edge cache.

## Setup

1. Deploy the proxy:
   ```bash
   cd worker
   npx wrangler secret put GRID_API_KEY
   npx wrangler deploy
   ```
   Then set `ALLOWED_ORIGIN` in `wrangler.toml` to your Pages origin.
2. Put the Worker URL in `site/config.js`.
3. Repo Settings → Pages → Source: **GitHub Actions**. Push to `main` to deploy.

## Needs verification

- Series State endpoint `https://api-op.grid.gg/live-data-feed/series-state/graphql` and the `x-api-key` header come from GRID's help center.
- The Central Data endpoint, and all field names in `site/queries.js`, are **unverified** (GRID docs weren't reachable when this was scaffolded). Use `site/explorer.html` (introspection through the proxy) and fix the queries.
- Confirm your GRID key's tier includes live Dota 2 / CS2 data; open-access live data may be delayed.
