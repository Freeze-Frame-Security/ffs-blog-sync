/**
 * sync-ghl-blog.mjs: pull the GoHighLevel Freeze Frame Solutions blog into the
 * freezeframesolutions-site repo as committed Markdown (src/content/blog/<slug>.md), so posts render
 * as native freezeframesolutions.com/blog/* pages in the site's own design.
 *
 * GHL is the editor and the source of truth for the posts it publishes. Posts written straight into
 * the site repo (no `source: "ghl"` in their frontmatter) share the folder and are never touched.
 *
 * Adapted from Freeze-Frame-Security/bactrans-blog-sync (BAC). What differs:
 *   - bodies come from the single-post API (GET /blogs/posts/post/{id}), which now returns rawHTML,
 *     so there is no rendered-page scrape and no Squarespace fallback;
 *   - output is Markdown with YAML frontmatter, the format the FFS site's blog collection reads;
 *   - images are downloaded into public/blog/media/, because the site CSP is img-src 'self'.
 *
 * Env:
 *   GHL_PIT          (required) FFS location Private Integration Token, scope blogs/posts.readonly
 *   GHL_BLOG_ID      (required) the GHL blog id
 *   GHL_LOCATION_ID  default FZN43htIkQK8BldeF2s3 (the FFS sub-account)
 *   SITE_DIR         the checked-out site repo (default: the current directory)
 * Flags:
 *   --dry-run   fetch and convert everything, write and delete nothing
 *   --full      rebuild every post even when GHL reports it unchanged
 */
import { writeFile, mkdir, readdir, readFile, rm, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { parse } from 'node-html-parser';
import TurndownService from 'turndown';
import { parse as parseYaml } from 'yaml';
import { fromMarkdown } from 'mdast-util-from-markdown';

// Bump when the conversion changes: every synced post is then rebuilt on the next run.
const SYNC_VERSION = 1;

const env = (k, d = '') => (process.env[k] || '').trim() || d;
const PIT = env('GHL_PIT');
const BLOG_ID = env('GHL_BLOG_ID');
const LOCATION_ID = env('GHL_LOCATION_ID', 'FZN43htIkQK8BldeF2s3');
const SITE_DIR = path.resolve(env('SITE_DIR', process.cwd()));
const POSTS_DIR = path.join(SITE_DIR, 'src', 'content', 'blog');
const MEDIA_DIR = path.join(SITE_DIR, 'public', 'blog', 'media');
const MEDIA_URL = '/blog/media/';
const MEDIA_REF = /\/blog\/media\/([a-f0-9]{20}\.(?:jpg|png|gif|webp|avif))/g;

const API = 'https://services.leadconnectorhq.com';
const API_VERSION = '2021-07-28';
// Browser-ish UA: Cloudflare in front of the GHL API 1010-blocks default runtime UAs.
const UA = 'Mozilla/5.0 (compatible; FFSBlogSync/1.0; +https://freezeframesolutions.com)';
const DEFAULT_AUTHOR = 'Orion Grimm';
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
// Hard stop for the listing loop: 200 pages = 10,000 posts, far beyond this blog.
const MAX_LIST_PAGES = 200;
// /blog/media/ holds the synced images, so no post may take that slug.
const RESERVED_SLUGS = new Set(['media']);
// Files the sync names itself (sha256 prefix): the only ones the media prune may delete.
const SYNC_MEDIA_FILE = /^[a-f0-9]{20}\.(?:jpg|png|gif|webp|avif)$/;
const MAX_REDIRECTS = 5;
// A listing that is short but looks fine would read as "these posts were unpublished". Deleting
// more than this many posts in one run fails instead; raise it for one run with PRUNE_MAX.
const PRUNE_MAX = Number.parseInt(process.env.PRUNE_MAX || '3', 10);

const DRY_RUN = process.argv.includes('--dry-run');
const FULL = process.argv.includes('--full');

if (!PIT || !BLOG_ID) {
  console.error('FATAL: GHL_PIT (FFS location PIT, blogs/posts.readonly) and GHL_BLOG_ID are required.');
  process.exit(1);
}

// ---------------------------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------------------------

/** Text from GHL on one log line: no CR/LF (a new line could start a forged ::command::). */
const oneLine = (v) => String(v).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');

/** An image URL for the public log: origin and path only (a query may carry a signature). */
function redact(u) {
  try {
    const x = new URL(u);
    return `${x.origin}${x.pathname}`.slice(0, 120) + (x.search ? '?...' : '');
  } catch { return '(invalid URL)'; }
}

async function get(url, headers = {}, timeoutMs = 20_000) {
  // Node's fetch has no default timeout; without one a stalled upstream holds the Action open.
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, ...headers },
    signal: AbortSignal.timeout(timeoutMs),
    redirect: 'follow',
  });
  if (!res.ok) throw new Error(`GET ${url} -> ${res.status} ${res.statusText}`);
  return res;
}

// The token goes in a header only, never in a URL: URLs end up in public Actions logs.
const ghl = async (url) => (await get(url, {
  Authorization: `Bearer ${PIT}`, Version: API_VERSION, Accept: 'application/json',
})).json();

/** List PUBLISHED posts (metadata only). The API returns 0 unless status is passed; limit <= 50. */
async function listPublishedPosts() {
  const out = [];
  const seen = new Set();
  for (let page = 0, offset = 0; ; page++, offset += 50) {
    // A full page that brings nothing new means the API is not advancing. Throw rather than
    // break: a partial listing would make the prune delete live posts.
    if (page >= MAX_LIST_PAGES) throw new Error(`GHL listing did not end after ${MAX_LIST_PAGES} pages.`);
    const data = await ghl(`${API}/blogs/posts/all?locationId=${encodeURIComponent(LOCATION_ID)}`
      + `&blogId=${encodeURIComponent(BLOG_ID)}&limit=50&offset=${offset}&status=PUBLISHED`);
    // A 200 without a `blogs` array is an error body, not an empty blog.
    if (!Array.isArray(data?.blogs)) throw new Error('GHL listing has no "blogs" array.');
    const fresh = data.blogs.filter((b) => {
      const key = b?._id ?? JSON.stringify(b);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    if (data.blogs.length && !fresh.length) {
      throw new Error(`GHL listing repeated at offset ${offset} (no new posts on a full page).`);
    }
    out.push(...fresh);
    if (data.blogs.length < 50) break;
  }
  return out;
}

async function getPost(id) {
  const data = await ghl(`${API}/blogs/posts/post/${encodeURIComponent(id)}`
    + `?locationId=${encodeURIComponent(LOCATION_ID)}`);
  const p = data?.blogPost;
  if (!p || typeof p !== 'object' || typeof p.rawHTML !== 'string') throw new Error('response has no blogPost.rawHTML');
  return p;
}

// ---------------------------------------------------------------------------------------------
// Sanitize (the allow-list and URL rules are BAC's, which were reviewed and tested)
// ---------------------------------------------------------------------------------------------

const KEEP_TAGS = new Set(['h1', 'h2', 'h3', 'h4', 'p', 'ul', 'ol', 'li', 'a', 'img', 'strong', 'em',
  'b', 'i', 'blockquote', 'figure', 'figcaption', 'br', 'hr', 'code', 'pre']);
const KEEP_ATTRS = { a: ['href'], img: ['src', 'alt'] };
// Dropped together with everything inside them: their content is code, styling or a hidden
// document, never article text.
const DROP_TAGS = new Set(['script', 'style', 'template', 'svg', 'math', 'iframe', 'object',
  'noscript', 'noembed', 'noframes', 'textarea', 'title', 'xmp', 'plaintext']);

/**
 * Is a link or image URL safe to publish? Same-site /paths, https URLs, mailto:/tel: and #anchors
 * pass. Links (allowHttp) may also be plain http://. Everything else fails: javascript:, data:,
 * vbscript:, protocol-relative //host or /\host, and any value with whitespace, control characters
 * or backslashes. Takes the DECODED value.
 */
function isSafeUrl(url, { allowHttp = false } = {}) {
  let u = (url || '').trim();
  if (allowHttp) u = u.replace(/^http:\/\//i, 'https://');
  if (!u || /[\s\u0000-\u001f\u007f\\]/.test(u)) return false;
  return /^\/(?![/\\])/.test(u) || /^https:\/\/[^/\\]/i.test(u)
    || /^(mailto|tel):./i.test(u) || /^#[\w-]*$/.test(u);
}

/** Strip GHL editor markup down to a safe, semantic subset. Returns the parsed root. */
function sanitize(html, issues) {
  const root = parse(html || '', { lowerCaseTagName: true, comment: false,
    blockTextElements: { script: true, noscript: true, style: true } });
  const walk = (node) => {
    for (const child of [...node.childNodes]) {
      if (child.nodeType === 3) {
        // A "<" left in text never opened a tag the parser recognised; keep it as text.
        child.rawText = child.rawText.replace(/</g, '&lt;');
        continue;
      }
      if (child.nodeType !== 1) continue; // comments are dropped by the parser
      const tag = (child.rawTagName || '').toLowerCase();
      if (DROP_TAGS.has(tag)) { child.remove(); continue; }
      // GHL's "Custom HTML/CSS/JAVASCRIPT" block: the code sits in data-content and the element
      // only holds a placeholder label. The site does not run custom code, so the block goes.
      if (child.hasAttribute('data-code-embed-container') || child.hasAttribute('data-code-embed-placeholder')) {
        issues.push('dropped a GHL custom-code block (the site does not run custom code)');
        child.remove();
        continue;
      }
      walk(child);
      if (tag === 'img') {
        const src = (child.getAttribute('data-src') || child.getAttribute('src') || '').trim();
        const alt = child.getAttribute('alt') || '';
        for (const a of Object.keys(child.attributes)) child.removeAttribute(a);
        if (!/^https:\/\//i.test(src) || !isSafeUrl(src)) {
          issues.push(`dropped an image that is not an https URL: ${redact(src)}`);
          child.remove();
          continue;
        }
        // getAttribute() decodes and setAttribute() writes raw, so escape "&" again.
        child.setAttribute('src', src.replace(/&/g, '&amp;'));
        child.setAttribute('alt', alt.replace(/&/g, '&amp;').replace(/"/g, '&quot;'));
      } else if (KEEP_TAGS.has(tag)) {
        const allowed = KEEP_ATTRS[tag] || [];
        for (const a of Object.keys(child.attributes)) if (!allowed.includes(a)) child.removeAttribute(a);
        if (tag === 'a') {
          const href = child.getAttribute('href'); // the first href, the one browsers follow
          if (href !== undefined && !isSafeUrl(href, { allowHttp: true })) {
            child.removeAttribute('href'); // the link text stays, as plain text
          } else if (href !== undefined) {
            // Rebuild the tag from the parsed attribute, so a second href is not copied through.
            child.setAttribute('href', child.rawAttributes.href);
          }
        }
      } else {
        child.replaceWith(...child.childNodes); // unwrap unknown tags, keep their children
      }
    }
  };
  walk(root);
  return root;
}

// ---------------------------------------------------------------------------------------------
// Images: downloaded into the site, because the site CSP allows only same-origin images
// ---------------------------------------------------------------------------------------------

function sniffImage(b) {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg';
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (b.length >= 6 && /^GIF8[79]a$/.test(b.subarray(0, 6).toString('latin1'))) return 'gif';
  if (b.length >= 12 && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  if (b.length >= 12 && b.subarray(4, 8).toString('latin1') === 'ftyp' && /^avi[fs]$/.test(b.subarray(8, 12).toString('latin1'))) return 'avif';
  return null;
}

async function readCapped(res, max) {
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > max) { await reader.cancel(); throw new Error(`image larger than ${max} bytes`); }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c)));
}

const exists = (p) => stat(p).then(() => true, () => false);

/**
 * Image hosts must be public names over https: no IP literals, no single-label or local names,
 * no credentials in the URL. Checked on the first URL and on every redirect, so a post cannot
 * point the runner at an internal address. (A public name that resolves to a private address is
 * not caught; the runner is GitHub's, throwaway, and keeps a response only if it is an image.)
 */
function checkImageUrl(u) {
  let x;
  try { x = new URL(u); } catch { throw new Error('image URL does not parse'); }
  // A trailing dot ("nas.local.") is the same host; drop it so the name checks below see it.
  const host = x.hostname.toLowerCase().replace(/\.+$/, '');
  if (x.protocol !== 'https:') throw new Error(`image URL is not https: ${redact(u)}`);
  if (x.username || x.password) throw new Error(`image URL carries credentials: ${redact(u)}`);
  if (!host.includes('.') || host.startsWith('[') || /^[\d.]+$/.test(host)
    || /(^|\.)(localhost|local|internal|lan|home\.arpa|localdomain)$/.test(host)) {
    throw new Error(`image host is not a public name: ${redact(u)}`);
  }
  return x.toString();
}

/** GET an image, following up to MAX_REDIRECTS redirects, each checked by checkImageUrl. */
async function fetchImage(src) {
  let url = checkImageUrl(src);
  for (let hop = 0; ; hop++) {
    const res = await fetch(url, {
      headers: { 'User-Agent': UA },
      signal: AbortSignal.timeout(30_000),
      redirect: 'manual',
    });
    if (res.status >= 300 && res.status < 400) {
      const to = res.headers.get('location');
      if (!to || hop >= MAX_REDIRECTS) throw new Error(`image redirects too often or nowhere: ${redact(src)}`);
      url = checkImageUrl(new URL(to, url).toString());
      continue;
    }
    if (!res.ok) throw new Error(`image ${redact(src)} -> ${res.status}`);
    return res;
  }
}

/** Download one image; returns its site path. Any failure throws, and the post is skipped. */
async function localizeImage(src, cache) {
  if (cache.has(src)) return cache.get(src);
  const res = await fetchImage(src);
  const declared = Number(res.headers.get('content-length') || 0);
  if (declared > MAX_IMAGE_BYTES) throw new Error(`image larger than ${MAX_IMAGE_BYTES} bytes: ${redact(src)}`);
  const buf = await readCapped(res, MAX_IMAGE_BYTES);
  const ext = sniffImage(buf);
  if (!ext) throw new Error(`not a JPEG, PNG, GIF, WebP or AVIF image: ${redact(src)}`);
  const name = `${createHash('sha256').update(buf).digest('hex').slice(0, 20)}.${ext}`;
  const file = path.join(MEDIA_DIR, name);
  if (!DRY_RUN && !(await exists(file))) {
    await mkdir(MEDIA_DIR, { recursive: true });
    await writeFile(file, buf);
  }
  const url = MEDIA_URL + name;
  cache.set(src, url);
  return url;
}

// ---------------------------------------------------------------------------------------------
// HTML -> Markdown
// ---------------------------------------------------------------------------------------------

// Characters that would end or break a Markdown link destination.
const encodeDest = (u) => u.replace(/[()<>\s]/g, (c) => encodeURIComponent(c));
// Astro's Markdown passes raw HTML through, so text must never contain a live "<" or entity.
const escapeText = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');

const td = new TurndownService({ headingStyle: 'atx', hr: '---', bulletListMarker: '-',
  codeBlockStyle: 'fenced', emDelimiter: '_', strongDelimiter: '**' });
const baseEscape = td.escape.bind(td);
td.escape = (s) => baseEscape(escapeText(s));
// The page title is the only h1, so body headings start at h2.
td.addRule('heading', {
  filter: ['h1', 'h2', 'h3', 'h4'],
  replacement: (content, node) => {
    const level = Math.max(2, Number(node.nodeName.charAt(1)));
    const text = content.replace(/\s+/g, ' ').trim();
    return text ? `\n\n${'#'.repeat(level)} ${text}\n\n` : '';
  },
});
td.addRule('link', {
  filter: (node) => node.nodeName === 'A',
  replacement: (content, node) => {
    const href = node.getAttribute('href');
    if (!content.trim()) return '';
    return href ? `[${content}](${encodeDest(href)})` : content;
  },
});
td.addRule('image', {
  filter: 'img',
  replacement: (_content, node) => {
    const src = node.getAttribute('src') || '';
    const alt = escapeText((node.getAttribute('alt') || '').replace(/[[\]\\]/g, ' ')).replace(/\s+/g, ' ').trim();
    return src ? `![${alt}](${encodeDest(src)})` : '';
  },
});

/** Problems that make a converted post unsafe to publish (an empty list means it is fine). */
function checkMarkdown(md) {
  const problems = [];
  const walk = (n) => {
    if (n.type === 'html') problems.push(`raw HTML in the converted post: ${n.value.slice(0, 60)}`);
    if (n.type === 'image' && !n.url.startsWith(MEDIA_URL)) problems.push(`image not stored on the site: ${n.url}`);
    if ((n.type === 'link' || n.type === 'definition') && !isSafeUrl(n.url, { allowHttp: true })) {
      problems.push(`unsafe link: ${n.url}`);
    }
    for (const c of n.children || []) walk(c);
  };
  walk(fromMarkdown(md));
  return problems;
}

// ---------------------------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------------------------

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

/** Frontmatter of a post file, or throws. */
async function readFrontmatter(file) {
  const m = (await readFile(file, 'utf-8')).match(FRONTMATTER);
  if (!m) throw new Error('no frontmatter');
  const fm = parseYaml(m[1]);
  if (!fm || typeof fm !== 'object') throw new Error('frontmatter is not a mapping');
  return fm;
}

/** Why the prune must leave this file alone, or null if this sync wrote it. */
async function whyNotSyncOwned(file) {
  let fm;
  try { fm = await readFrontmatter(file); } catch (e) { return `could not read its frontmatter: ${e.message}`; }
  if (fm.source !== 'ghl') return fm.source === undefined ? 'no source: "ghl"' : `source is ${JSON.stringify(fm.source)}`;
  return typeof fm.ghlId === 'string' && fm.ghlId ? null : 'source is "ghl" but it has no ghlId';
}

/** JSON strings are valid YAML double-quoted scalars, so every value is written JSON-quoted. */
function renderFrontmatter(fm) {
  const block = Object.entries(fm).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join('\n');
  const back = parseYaml(block);
  if (JSON.stringify(back) !== JSON.stringify(fm)) throw new Error('frontmatter did not round-trip through YAML');
  return `---\n${block}\n---\n`;
}

// Block ends and line breaks become spaces, so "<p>a</p><p>b</p>" reads "a b", not "ab".
const textOf = (html) => parse((html || '').replace(/<\/(?:p|h[1-6]|li|blockquote|figcaption|pre)>|<br\s*\/?>/gi, '$& '))
  .text.replace(/\s+/g, ' ').trim();

function describe(post, bodyText) {
  const own = (post.description || '').replace(/\s+/g, ' ').trim();
  if (own) return own.slice(0, 300);
  if (!bodyText) return String(post.title || '').trim();
  if (bodyText.length <= 160) return bodyText;
  const cut = bodyText.slice(0, 160);
  return `${cut.slice(0, cut.lastIndexOf(' ') > 80 ? cut.lastIndexOf(' ') : 160).replace(/[\s,.;:]+$/, '')}...`;
}

function tagsOf(post) {
  const raw = Array.isArray(post.tags) && post.tags.length
    ? post.tags
    : (Array.isArray(post.categories) ? post.categories.map((c) => (c && typeof c === 'object' ? c.label : c)) : []);
  return [...new Set(raw.filter((t) => typeof t === 'string').map((t) => t.trim()).filter(Boolean))];
}

const mediaRefs = (text) => [...text.matchAll(MEDIA_REF)].map((m) => m[1]);

/** Convert one GHL post to the Markdown file the site reads. Throws when it must not publish. */
async function buildPost(meta, post, imageCache) {
  if (post.status && post.status !== 'PUBLISHED') throw new Error(`status is ${post.status}, not PUBLISHED`);
  if (post.urlSlug !== meta.urlSlug) throw new Error(`slug changed between listing and read (${post.urlSlug})`);
  const pubDate = new Date(post.publishedAt || meta.publishedAt || '');
  if (isNaN(pubDate)) throw new Error('no valid publishedAt');

  const issues = [];
  const root = sanitize(post.rawHTML, issues);
  for (const img of root.querySelectorAll('img')) {
    img.setAttribute('src', await localizeImage(img.getAttribute('src'), imageCache));
  }
  const html = root.toString();
  const bodyText = textOf(html);
  // A photo post with no text is fine; a body with neither text nor an image is a broken read.
  if (!bodyText && !root.querySelector('img')) throw new Error('the post body is empty');
  const md = td.turndown(html).replace(/\n{3,}/g, '\n\n').trim();
  const problems = checkMarkdown(md);
  if (problems.length) throw new Error(problems.join('; '));

  const fm = {
    title: (post.title || meta.title || '').trim(),
    description: describe(post, bodyText),
    pubDate: pubDate.toISOString(),
    author: (post.author && typeof post.author === 'object' && post.author.name || '').trim() || DEFAULT_AUTHOR,
    tags: tagsOf(post),
    source: 'ghl',
    ghlId: meta._id,
    ghlUpdatedAt: meta.updatedAt || post.updatedAt || '',
    ghlSyncVersion: SYNC_VERSION,
  };
  if (!fm.title) throw new Error('the post has no title');
  return { text: `${renderFrontmatter(fm)}\n${md}\n`, issues };
}

/** True when the file on disk already matches this GHL revision and its images are present. */
async function isUnchanged(file, meta) {
  if (FULL || !meta.updatedAt) return false;
  try {
    const text = await readFile(file, 'utf-8');
    const fm = parseYaml(text.match(FRONTMATTER)[1]);
    if (fm.source !== 'ghl' || fm.ghlId !== meta._id || fm.ghlUpdatedAt !== meta.updatedAt
      || fm.ghlSyncVersion !== SYNC_VERSION) return false;
    for (const name of mediaRefs(text)) if (!(await exists(path.join(MEDIA_DIR, name)))) return false;
    return true;
  } catch { return false; }
}

// ---------------------------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------------------------

async function main() {
  const metas = await listPublishedPosts();
  console.log(`GHL: ${metas.length} published post(s).${DRY_RUN ? ' (dry run)' : ''}`);
  if (!DRY_RUN) await mkdir(POSTS_DIR, { recursive: true });

  const keptSlugs = new Set();
  const imageCache = new Map();
  let skipped = 0;
  let written = 0;

  for (const meta of metas) {
    const slug = meta?.urlSlug;
    const label = slug || meta?._id || '(no id)';
    try {
      if (meta?.status && meta.status !== 'PUBLISHED') throw new Error(`listed with status ${meta.status}`);
      if (typeof meta?._id !== 'string' || !meta._id) throw new Error('no post id');
      if (typeof slug !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(slug)) throw new Error(`unsafe urlSlug ${JSON.stringify(slug)}`);
      if (RESERVED_SLUGS.has(slug)) throw new Error(`the slug "${slug}" is reserved for the site`);
      if (keptSlugs.has(slug)) throw new Error('two published posts share this slug');
      const file = path.join(POSTS_DIR, `${slug}.md`);

      if (await isUnchanged(file, meta)) { keptSlugs.add(slug); continue; }

      const { text, issues } = await buildPost(meta, await getPost(meta._id), imageCache);
      for (const i of issues) console.log(`::warning::${slug}: ${oneLine(i)}`);
      // GHL is the source of truth: its post replaces a site-authored file with the same slug,
      // which then belongs to the sync. Say so, since it changes who owns the file.
      if (await exists(file)) {
        const why = await whyNotSyncOwned(file);
        if (why) console.log(`::notice::${slug}: GHL publishes this slug, so its copy replaces a file the sync did not write (${oneLine(why)}).`);
      }
      keptSlugs.add(slug);
      const current = await readFile(file, 'utf-8').catch(() => null);
      if (current === text) continue;
      if (DRY_RUN) console.log(`  [dry-run] would write ${slug}.md`);
      else { await writeFile(file, text, 'utf-8'); console.log(`  wrote ${slug}.md`); }
      written++;
    } catch (e) {
      skipped++;
      console.log(`::warning::${oneLine(label)}: not synced this run, the copy on the site (if any) stays: ${oneLine(e.message)}`);
    }
  }

  // Prune. Deletions go live, so they run ONLY from a listing we trust completely: never when a
  // post failed this run (its absence proves nothing), never when GHL lists nothing while synced
  // posts exist (a revoked token or an error body must not read as "delete everything").
  const files = (await readdir(POSTS_DIR).catch(() => [])).filter((f) => f.endsWith('.md'));
  const stale = [];
  for (const f of files) {
    if (keptSlugs.has(f.slice(0, -3))) continue;
    if (!(await whyNotSyncOwned(path.join(POSTS_DIR, f)))) stale.push(f);
  }
  let pruneOk = true;
  if (!metas.length && stale.length) {
    console.log(`::error::Refusing to prune: GHL lists 0 published posts, which would delete all ${stale.length} synced post(s).`);
    process.exitCode = 1;
    pruneOk = false;
  } else if (skipped) {
    console.log(`::warning::Prune skipped: ${skipped} post(s) failed this run. ${stale.length} candidate(s) stay until a clean run.`);
    pruneOk = false;
  } else if (stale.length && !(stale.length <= PRUNE_MAX)) {
    console.log(`::error::Refusing to prune: this run would delete ${stale.length} synced posts (limit ${PRUNE_MAX}): ${stale.join(', ')}. `
      + 'If they really were unpublished in GHL, run the workflow once with a higher prune_max.');
    process.exitCode = 1;
    pruneOk = false;
  } else {
    for (const f of stale) {
      if (DRY_RUN) console.log(`  [dry-run] would remove ${f} (no longer published in GHL)`);
      else { await rm(path.join(POSTS_DIR, f)); console.log(`  removed ${f} (no longer published in GHL)`); }
    }
  }

  // public/blog/media/ belongs to the sync: after a clean run, drop images no post references.
  if (pruneOk) {
    const used = new Set();
    for (const f of (await readdir(POSTS_DIR).catch(() => [])).filter((x) => x.endsWith('.md'))) {
      if (DRY_RUN && stale.includes(f)) continue;
      for (const name of mediaRefs(await readFile(path.join(POSTS_DIR, f), 'utf-8'))) used.add(name);
    }
    for (const name of imageCache.values()) used.add(name.slice(MEDIA_URL.length));
    for (const name of await readdir(MEDIA_DIR).catch(() => [])) {
      if (used.has(name) || !SYNC_MEDIA_FILE.test(name)) continue;
      if (DRY_RUN) console.log(`  [dry-run] would remove media ${name}`);
      else { await rm(path.join(MEDIA_DIR, name)); console.log(`  removed unused media ${name}`); }
    }
  }

  console.log(`Done. ${keptSlugs.size} post(s) in sync, ${written} changed, ${skipped} skipped.`);
}

main().catch((e) => { console.error(`Sync failed: ${oneLine(e.message)}`); process.exit(1); });
