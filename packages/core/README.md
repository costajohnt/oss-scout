# @oss-scout/core

Find open source issues personalized to your contribution history. CLI and TypeScript library.

```bash
npx @oss-scout/core setup       # preferences
npx @oss-scout/core bootstrap   # import your stars and PR history
npx @oss-scout/core search      # find and vet issues
```

Needs Node.js 20+ and a GitHub token (`gh auth login`, or `GITHUB_TOKEN`).

```typescript
import { createScout } from "@oss-scout/core";

const scout = await createScout({ githubToken: process.env.GITHUB_TOKEN });
const { candidates } = await scout.search({ maxResults: 10 });
```

Search strategies, configuration, persistence modes and the full CLI reference are in the [project README](https://github.com/costajohnt/oss-scout#readme). For editors and agents there is an MCP server, [@oss-scout/mcp](https://www.npmjs.com/package/@oss-scout/mcp).

MIT
