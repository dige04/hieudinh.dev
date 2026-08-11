import { execFileSync } from "node:child_process";

import mdx from "@astrojs/mdx";
import { unified } from "@astrojs/markdown-remark";
import { defineConfig } from "astro/config";

import { contentComponentRegistry } from "./src/components/content/registry.ts";
import { interactiveFencePlugin } from "./src/components/content/interactive-fence.mjs";

function gitCommitSha() {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim() || "unknown";
  } catch {
    return "unknown";
  }
}

const releaseSha = [
  process.env.PUBLIC_COMMIT_SHA,
  process.env.COMMIT_SHA,
  process.env.WORKERS_CI_COMMIT_SHA,
  process.env.GITHUB_SHA,
  process.env.CF_PAGES_COMMIT_SHA,
].find((value) => value?.trim())?.trim() || gitCommitSha();

export default defineConfig({
  site: "https://hieudinh.dev",
  output: "static",
  build: {
    inlineStylesheets: "never",
  },
  markdown: {
    processor: unified({
      remarkPlugins: [[interactiveFencePlugin, { registry: contentComponentRegistry }]],
    }),
  },
  integrations: [mdx()],
  vite: {
    define: {
      "import.meta.env.PUBLIC_COMMIT_SHA": JSON.stringify(releaseSha),
    },
  },
});
