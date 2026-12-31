# ffs-blog-sync

Syncs the **GoHighLevel blog of the Freeze Frame Solutions sub-account** into the (private)
[`freezeframesolutions-site`](https://github.com/Freeze-Frame-Security/freezeframesolutions-site) repo as
committed Markdown, so posts written in GHL's blog editor render as native
**freezeframesolutions.com/blog/** pages in the site's own design.

```
GHL blog editor ──(hourly Action here)──▶ site/src/content/blog/<slug>.md + site/public/blog/media/* ──▶ push to main ──▶ Workers Builds ──▶ freezeframesolutions.com/blog/*
```

This repo is **public** so its Actions minutes are free (the same choice as BAC's
[`bactrans-blog-sync`](https://github.com/Freeze-Frame-Security/bactrans-blog-sync), which this is adapted from).
It holds nothing sensitive: credentials live only in repo secrets, which forks and pull requests never see.

## Writing posts

- Write, edit and publish in GHL: **Sites > Blogs > Freeze Frame Solutions blog** in the FFS sub-account.
  Only **Published** posts sync. Drafts and scheduled posts stay in GHL until they publish.
- A post goes live at the next hourly run (minute :23), or right away with **Actions > Sync GHL blog >
  Run workflow** here.
- Fields the site uses: title, URL slug, description (the summary under the title and in search results;
  if empty, the first sentences of the post), publish date, author name, tags (the first tag shows on the
  blog index; if there are none, the categories are used).
- The site shows text, headings (h2 to h4; an h1 in the body becomes h2), bold, italic, links, lists,
  quotes, inline code and code blocks, and images. It drops anything else: colors, fonts and sizes,
  "Custom HTML/CSS/JAVASCRIPT" blocks, embedded videos and iframes, tables (their text stays).
- Images are copied into the site (`/blog/media/`), because the site only loads images from itself.
  JPEG, PNG, GIF, WebP and AVIF up to 10 MB, from public https hosts (not IP addresses or local names,
  also after redirects); SVG is refused. The GHL cover image is not shown on the site.
- More editors: add them as GHL users in the FFS sub-account with access to Sites/Blogs.
- Edit synced posts in GHL, not in the site repo: a later GHL edit overwrites the file.

## How it works

`scripts/sync-ghl-blog.mjs` (plain `fetch`, no browser):

1. Lists published posts: `GET /blogs/posts/all?status=PUBLISHED` (limit 50 a page).
2. Reads each new or changed post: `GET /blogs/posts/post/{id}` returns the body (`rawHTML`). A post whose
   GHL `updatedAt` matches the file already on the site is not read again (`--full` rebuilds everything).
3. Cleans the HTML down to an allow-list (same rules as BAC's sanitizer), downloads its images, converts it
   to Markdown with turndown, escapes `&` and `<` in text, then parses the result with the same Markdown
   parser Astro uses and refuses the post if it holds any raw HTML, a non-local image or an unsafe link.
   Astro renders raw HTML in Markdown as live HTML, so this check is what keeps a script out of the site.
4. Writes `src/content/blog/<slug>.md` with `source: "ghl"` and `ghlId` in its frontmatter.
5. Prunes: removes synced posts (`source: "ghl"`) that GHL no longer lists, and the sync's own
   hash-named images in `public/blog/media/` that no post uses. Posts written in the site repo itself are never touched. A post
   published in GHL with the same slug as a site-authored post replaces it (the run logs a notice).

Safety rules: a post that fails (API error, image error, unsafe content) is skipped and its live copy
stays; any skipped post turns the prune off for that run; a listing with no `blogs` array, an error status,
or a listing that does not advance fails the run; zero published posts while synced posts exist refuses
to prune and fails the run; a run that would delete more than 3 synced posts refuses and fails (after
unpublishing several posts on purpose, use **Run workflow** once with a higher `prune_max`). Text from
GHL is kept on one line in the log, and image URLs are logged without their query string.

## Setup (one time)

In **this repo > Settings > Secrets and variables > Actions**:

- **Secrets**
  - `GHL_PIT`: Private Integration Token of the FFS sub-account with **only** `blogs/posts.readonly`.
    1Password: Automation - FFS, item "FFS GHL blog sync PIT".
  - `SITE_DEPLOY_KEY`: private half of an SSH deploy key whose public half is on
    **freezeframesolutions-site > Settings > Deploy keys** ("ffs-blog-sync", write access).
- **Variables**
  - `GHL_BLOG_ID`: the GHL blog id.
  - `SYNC_ENABLED`: `true` turns the hourly job on. Anything else is the off switch.
  - `GHL_LOCATION_ID` (optional): defaults to `FZN43htIkQK8BldeF2s3`.

## Rollback

- Stop syncing: set `SYNC_ENABLED` to `false`. What is already on the site stays.
- Undo a bad sync: `git revert` the `chore(blog): sync from GHL` commit in the site repo (Workers Builds
  redeploys), then fix or unpublish the post in GHL, or the next run writes it again.
- Remove entirely: delete the deploy key from the site repo, delete the GHL Private Integration, archive
  this repo.

## Run locally

```bash
pnpm install --frozen-lockfile
GHL_PIT=<token> GHL_BLOG_ID=<id> SITE_DIR=../freezeframesolutions-site node scripts/sync-ghl-blog.mjs --dry-run
```

## Tests

```bash
pnpm install --frozen-lockfile
pnpm test   # offline: fetch is stubbed, no token or network needed
```

CI (`.github/workflows/ci.yml`) runs them on every pull request and push to `main`.
`keepalive.yml` commits a heartbeat monthly: GitHub turns off scheduled workflows after 60 days without
activity, and `sync.yml` never pushes to this repo.
