import sitemap from "@astrojs/sitemap";
import { defineConfig } from "astro/config";

// Keep in step with the `updated` prop of each article page.
const lastmodByPath = {
  "/best-mcp-tools-for-databases/": "2026-12-24",
  "/database-mcp-server/": "2026-12-24",
  "/whats-new/": "2026-12-03",
  "/multiple-database-connections/": "2026-12-03",
  "/connect-claude-to-database/": "2026-12-11",
  "/mysql-mcp-server/": "2026-12-24",
  "/mongodb-mcp-server/": "2026-12-24",
  "/postgresql-mcp-server/": "2026-12-24",
  "/sqlite-mcp-server/": "2026-12-11",
  "/redshift-mcp-server/": "2026-12-11",
};

export default defineConfig({
  site: "https://dbmcp.mdadul.dev",
  integrations: [
    sitemap({
      serialize(item) {
        const lastmod = lastmodByPath[new URL(item.url).pathname];
        return lastmod ? { ...item, lastmod: new Date(`${lastmod}T00:00:00Z`) } : item;
      },
    }),
  ],
});
