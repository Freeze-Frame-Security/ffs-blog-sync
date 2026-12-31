# ffs-blog-sync: context for AI agents

Node script run hourly by GitHub Actions. It copies published posts from the FFS GoHighLevel blog into the private `freezeframesolutions-site` repo as Markdown, which then renders at freezeframesolutions.com/blog/. This repo is PUBLIC. Details: `README.md`.

## Check a change
- `pnpm install --frozen-lockfile --ignore-scripts`
- `node --check scripts/sync-ghl-blog.mjs`
- `pnpm test` (`node --test test/*.test.mjs`).

## Ship
- Push to `main` is the whole release: `.github/workflows/sync.yml` runs the new code at :23 each hour, or on demand via Actions > Run workflow.
- The job commits to the SITE repo's `main` (`src/content/blog`, `public/blog/media`), which triggers its deploy. A bad change here can publish bad content live within the hour.
- `SYNC_ENABLED` (repo variable) is the off switch. Anything but `true` stops the job.

## Watch out
- Public repo: nothing sensitive in code, logs, fixtures or commits. Secrets are the repo secrets `GHL_PIT` and `SITE_DEPLOY_KEY` only.
- The sanitizer is what keeps raw HTML and scripts out of the site, because Astro renders raw HTML in Markdown live. Do not loosen the allow-list, the image checks (public https hosts, no SVG, 10 MB) or the post-conversion Markdown parse.
- Prune safety: a skipped post turns pruning off for the run, and a run deleting more than `prune_max` (default 3) fails. Keep those guards.
- Synced posts carry `source: "ghl"` and `ghlId`. Never edit synced files in the site repo (the next run overwrites them).
- Posts written in the site repo are never pruned, but a GHL post with the same slug **replaces** them and the sync owns the file from then on (the run logs a notice). Check slugs before publishing in GHL.
- Leave `keepalive.yml` alone: its monthly commit stops GitHub disabling the schedule.

## Routing
- FFS work: use the FFS seats.
- The provider that wrote a change never reviews it: `council.py review`, then `council.py check`, both with `--base origin/main`, must pass before a merge or deploy (global rules, "Model routing"). Use `--security`.
