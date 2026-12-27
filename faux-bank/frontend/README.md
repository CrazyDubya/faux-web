# FauxBank Console

The web console for FauxBank, built with React, Vite and Tailwind. See [the guide](../docs/GUI_SHOWCASE.md) for what it does.

```bash
npm ci
npm run dev      # needs the bank API running on port 8787
npm run build
npm run lint
```

- `src/api/client.ts` calls the API and holds the agent token. Any change it makes reloads the data on screen.
- `src/hooks/useQuery.ts` loads and pages through API data.
- `src/pages` has one file per page, and `src/components/ui` the shared parts.

In production, serve the built files from the same origin as the API, which is where the console sends `/v1` and `/health` requests.
