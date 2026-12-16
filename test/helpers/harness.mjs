// Test harness: runs the real scripts/sync-ghl-blog.mjs in a child process with fetch stubbed
// (see stub-fetch.mjs), against a throwaway SITE_DIR. No network, no real credentials.
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readdir, readFile, rm } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse as parseYaml } from 'yaml';

const here = path.dirname(fileURLToPath(import.meta.url));
export const SCRIPT = path.resolve(here, '..', '..', 'scripts', 'sync-ghl-blog.mjs');
const STUB = pathToFileURL(path.join(here, 'stub-fetch.mjs')).href;

/** A fake token. The stub never checks it; the tests only check where it is sent. */
export const FAKE_PIT = 'test-pit-not-a-real-token';
export const BLOG_ID = 'blog-test-1';

/** Filler text with `n` words. */
export const words = (n, w = 'word') => Array.from({ length: n }, (_, i) => `${w}${i}`).join(' ');

/** A GHL post as GET /blogs/posts/post/{id} returns it. */
export const post = (slug, extra = {}) => ({
  _id: `id-${slug}`,
  urlSlug: slug,
  title: `Title of ${slug}`,
  description: 'A description.',
  status: 'PUBLISHED',
  rawHTML: `<h2>Heading</h2><p>${words(40)}</p>`,
  publishedAt: '2026-12-01T18:00:00.000Z',
  updatedAt: '2026-12-02T11:00:00.000Z',
  author: { _id: 'a1', name: 'Orion Grimm' },
  tags: ['UniFi', 'Cameras'],
  categories: [],
  ...extra,
});

/** Listing + single-post answers for a set of posts. */
export function ghlConfig(posts, more = {}) {
  return {
    listPages: [posts.map((p) => ({ _id: p._id, urlSlug: p.urlSlug, title: p.title, status: 'PUBLISHED', updatedAt: p.updatedAt, publishedAt: p.publishedAt }))],
    posts: Object.fromEntries(posts.map((p) => [p._id, { blogPost: p }])),
    ...more,
  };
}

/** Split a written post into its parsed frontmatter and Markdown body. */
export function splitPost(text) {
  const m = text.match(/^---\n([\s\S]*?)\n---\n\n?([\s\S]*)$/);
  if (!m) throw new Error(`no frontmatter in:\n${text.slice(0, 200)}`);
  return { fm: parseYaml(m[1]), body: m[2] };
}

/**
 * Run the sync once.
 *   config    stub config (see stub-fetch.mjs)
 *   existing  { "<path under SITE_DIR>": string } pre-seeded files
 *   args      extra CLI args (e.g. ['--dry-run'])
 *   env       env overrides; set a key to undefined to drop it
 */
export async function runSync({ config = {}, existing = {}, args = [], env = {}, timeoutMs = 20_000 } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'ffs-blog-sync-test-'));
  const site = path.join(dir, 'site');
  const postsDir = path.join(site, 'src', 'content', 'blog');
  const mediaDir = path.join(site, 'public', 'blog', 'media');
  await mkdir(postsDir, { recursive: true });
  for (const [f, v] of Object.entries(existing)) {
    await mkdir(path.dirname(path.join(site, f)), { recursive: true });
    await writeFile(path.join(site, f), v);
  }
  const cfgFile = path.join(dir, 'stub.json');
  const logFile = path.join(dir, 'calls.jsonl');
  await writeFile(cfgFile, JSON.stringify(config));

  // Start from a clean env: never inherit a real GHL_PIT from the caller.
  const childEnv = {
    PATH: process.env.PATH,
    SYSTEMROOT: process.env.SYSTEMROOT,
    GHL_PIT: FAKE_PIT,
    GHL_BLOG_ID: BLOG_ID,
    SITE_DIR: site,
    STUB_CONFIG: cfgFile,
    STUB_LOG: logFile,
    ...env,
  };
  for (const [k, v] of Object.entries(childEnv)) if (v === undefined) delete childEnv[k];

  const result = await new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', STUB, SCRIPT, ...args], { cwd: dir, env: childEnv });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr, timedOut }); });
  });

  const posts = {};
  for (const f of (await readdir(postsDir)).sort()) posts[f] = await readFile(path.join(postsDir, f), 'utf-8');
  const media = existsSync(mediaDir) ? (await readdir(mediaDir)).sort() : [];
  const calls = existsSync(logFile)
    ? readFileSync(logFile, 'utf-8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : [];
  await rm(dir, { recursive: true, force: true });
  return { ...result, posts, media, calls };
}
