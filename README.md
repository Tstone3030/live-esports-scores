# Live Esports Scores

Static site (GitHub Pages) showing live Dota 2 and CS2 scores from GRID, plus a Multi-Stream page (`site/multistream.html`) that plays Twitch, Kick and YouTube streams side by side using each platform's own embedded player.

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

## Notes

- Endpoints and field names in `site/queries.js` were checked against GRID's Central Data and Series State schema docs and introspection through the proxy.
- The site looks up the Dota 2 and CS2 title IDs from Central Data. If your key's tier doesn't include a title, the page says so.
- Check your GRID tier's usage terms, rate limits and any live-data delay before making the site public. Polling defaults to 30s (`site/config.js`).
- Redeploy the Worker (`npx wrangler deploy` from `worker/`) after changing anything in `worker/`.
