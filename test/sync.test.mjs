// Offline tests for scripts/sync-ghl-blog.mjs. Each test runs the real script in a child process
// with fetch stubbed (test/helpers/stub-fetch.mjs) and a throwaway site folder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { runSync, ghlConfig, post, splitPost, words, FAKE_PIT, BLOG_ID } from './helpers/harness.mjs';

const IMG = 'https://images.leadconnectorhq.com/image/f_webp/q_80/r_1200/u_https://storage.googleapis.com/x/blog-1.png';

/** Every node of a Markdown tree. */
const nodes = (md) => {
  const out = [];
  const walk = (n) => { out.push(n); for (const c of n.children || []) walk(c); };
  walk(fromMarkdown(md));
  return out;
};

const sitePost = `---\ntitle: "Written on the site"\ndescription: "d"\npubDate: 2026-11-01\n---\n\nBody.\n`;

test('exits 1 without GHL_PIT or GHL_BLOG_ID and makes no network call', async () => {
  for (const drop of ['GHL_PIT', 'GHL_BLOG_ID']) {
    const r = await runSync({ env: { [drop]: undefined } });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /are required/);
    assert.equal(r.calls.length, 0);
  }
});

test('lists PUBLISHED posts with the PIT as a Bearer header only, then reads each post', async () => {
  const r = await runSync({ config: ghlConfig([post('first-post')]) });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const list = new URL(r.calls[0].url);
  assert.equal(list.pathname, '/blogs/posts/all');
  assert.equal(list.searchParams.get('status'), 'PUBLISHED');
  assert.equal(list.searchParams.get('limit'), '50');
  assert.equal(list.searchParams.get('locationId'), 'FZN43htIkQK8BldeF2s3');
  assert.equal(list.searchParams.get('blogId'), BLOG_ID);
  assert.equal(r.calls[0].headers.Authorization, `Bearer ${FAKE_PIT}`);
  assert.equal(r.calls[0].headers.Version, '2021-07-28');
  assert.match(r.calls[0].headers['User-Agent'], /^Mozilla\/5\.0/);
  assert.ok(r.calls.some((c) => new URL(c.url).pathname === '/blogs/posts/post/id-first-post'));
  for (const c of r.calls) assert.ok(!c.url.includes(FAKE_PIT), `token leaked into ${c.url}`);
});

test('writes Markdown with the frontmatter the site schema reads', async () => {
  const r = await runSync({ config: ghlConfig([post('first-post')]) });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const { fm, body } = splitPost(r.posts['first-post.md']);
  assert.deepEqual(fm, {
    title: 'Title of first-post',
    description: 'A description.',
    pubDate: '2026-12-01T18:00:00.000Z',
    author: 'Orion Grimm',
    tags: ['UniFi', 'Cameras'],
    source: 'ghl',
    ghlId: 'id-first-post',
    ghlUpdatedAt: '2026-12-02T11:00:00.000Z',
    ghlSyncVersion: 1,
  });
  assert.match(body, /^## Heading\n\nword0 word1/);
});

test('falls back for description, author and tags; quotes survive the YAML round trip', async () => {
  const p = post('fallbacks', {
    title: 'He said "hi": a test \\ with: colons',
    description: '',
    author: null,
    tags: [],
    categories: [{ _id: 'c', label: 'Project Notes' }],
    rawHTML: `<p>${words(60)}</p>`,
  });
  const r = await runSync({ config: ghlConfig([p]) });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const { fm } = splitPost(r.posts['fallbacks.md']);
  assert.equal(fm.title, 'He said "hi": a test \\ with: colons');
  assert.equal(fm.author, 'Orion Grimm');
  assert.deepEqual(fm.tags, ['Project Notes']);
  assert.ok(fm.description.length <= 163 && fm.description.endsWith('...'), fm.description);
});

test('GHL editor markup: styles stripped, h1 demoted, custom-code block dropped, image stored on the site', async () => {
  const rawHTML = '<p data-indent="0" style="line-height: 2;"><strong><span style="color: rgb(1,2,3);">Lead line</span></strong></p>'
    + '<h1 id="x" data-toc-id="x" style="line-height: 2;"><span style="font-size: 36px;">Big title</span></h1>'
    + '<div id="e" data-code-embed-container="" data-content="&lt;img src=&quot;https://evil.example/x.png&quot;&gt;" placeholdertext="Custom HTML/CSS/JAVASCRIPT"><div data-code-embed-placeholder="1" class="border-2">Custom HTML/CSS/JAVASCRIPT</div></div>'
    + '<h2 data-indent="0"><span style="font-size: 24px;">Section</span></h2>'
    + `<img data-indent="0" src="${IMG}" alt="Beer flight [on] a table" title="t" data-popup="false" class="blog-image">`
    + '<ol><li data-indent="0"><p><strong><span>Step one:</span></strong><span> do it</span></p></li><li><p>Step two</p></li></ol>'
    + '<p>Some <em>emphasis</em> and <code>&lt;b&gt;code&lt;/b&gt;</code>.</p>';
  const r = await runSync({ config: ghlConfig([post('editor', { rawHTML })], { images: { [IMG]: { kind: 'webp', seed: 'a' } } }) });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const { body } = splitPost(r.posts['editor.md']);
  assert.doesNotMatch(body, /style=|span|Custom HTML/);
  assert.match(body, /\*\*Lead line\*\*/);
  assert.match(body, /^## Big title$/m);
  assert.match(body, /^## Section$/m);
  assert.match(body, /^1\. {2}\*\*Step one:\*\* do it$/m);
  assert.match(body, /`<b>code<\/b>`/);
  assert.equal(r.media.length, 1);
  assert.match(r.media[0], /^[a-f0-9]{20}\.webp$/);
  assert.ok(body.includes(`![Beer flight on a table](/blog/media/${r.media[0]})`), body);
  assert.match(r.stdout, /dropped a GHL custom-code block/);
  assert.ok(!r.calls.some((c) => c.url.includes('evil.example')));
});

test('hostile content never becomes raw HTML or a script link in the Markdown', async () => {
  const rawHTML = '<p>Text &lt;script&gt;alert(1)&lt;/script&gt; &amp;copy; &lt;img src=x onerror=alert(1)&gt;</p>'
    + '<p><a href="javascript:alert(1)">js link</a> <a href="https://ok.example/a(b)c">ok</a> '
    + '<a href=" jav&#x09;ascript:alert(1)">tab</a> <a href="//evil.example">proto-rel</a></p>'
    + '<script>alert(2)</script><iframe src="https://evil.example"></iframe><style>p{}</style>'
    + '<p onclick="alert(3)">click</p><svg><script>alert(4)</script></svg><p>after</p>';
  const r = await runSync({ config: ghlConfig([post('hostile', { rawHTML })]) });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const { body } = splitPost(r.posts['hostile.md']);
  const tree = nodes(body);
  assert.equal(tree.filter((n) => n.type === 'html').length, 0, body);
  const urls = tree.filter((n) => n.type === 'link').map((n) => n.url);
  assert.deepEqual(urls, ['https://ok.example/a(b)c'], 'one intact link; parentheses did not end it early');
  const text = tree.filter((n) => n.type === 'text').map((n) => n.value).join(' ');
  assert.match(text, /<script>alert\(1\)<\/script>/, 'the text shows the literal characters');
  assert.match(text, /&copy;/, 'an entity typed as text stays text');
  assert.doesNotMatch(body, /alert\(2\)|alert\(3\)|alert\(4\)|onclick|iframe/);
  assert.match(body, /after/);
});

test('an image that fails (404, SVG, not an image, too big, http) skips the post and keeps the live copy', async () => {
  for (const [kind, src, spec] of [
    ['404', 'https://cdn.example/a.png', { status: 404 }],
    ['svg', 'https://cdn.example/b.svg', { kind: 'svg' }],
    ['text', 'https://cdn.example/c.png', { kind: 'text' }],
    ['big', 'https://cdn.example/d.png', { kind: 'big' }],
  ]) {
    const p = post('with-image', { rawHTML: `<p>${words(10)}</p><img src="${src}" alt="a">`, updatedAt: '2026-12-09T00:00:00.000Z' });
    const live = `---\nsource: "ghl"\nghlId: "id-with-image"\ntitle: "old"\n---\n\nOld body.\n`;
    const r = await runSync({
      config: ghlConfig([p], { images: { [src]: spec } }),
      existing: { 'src/content/blog/with-image.md': live },
    });
    assert.equal(r.code, 0, `${kind}: ${r.stdout}${r.stderr}`);
    assert.equal(r.posts['with-image.md'], live, kind);
    assert.equal(r.media.length, 0, kind);
    assert.match(r.stdout, /with-image: not synced this run/, kind);
  }
  // A plain http image is dropped from the post (with a warning), not fetched.
  const p = post('http-image', { rawHTML: `<p>${words(10)}</p><img src="http://cdn.example/e.png" alt="a">` });
  const r = await runSync({ config: ghlConfig([p]) });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.posts['http-image.md'], /!\[/);
  assert.match(r.stdout, /dropped an image that is not an https URL/);
});

test('prune: removes synced posts GHL no longer lists, never site-authored ones', async () => {
  const gone = `---\nsource: "ghl"\nghlId: "id-gone"\ntitle: "gone"\n---\n\nx\n`;
  const r = await runSync({
    config: ghlConfig([post('kept')]),
    existing: { 'src/content/blog/gone.md': gone, 'src/content/blog/site-post.md': sitePost },
  });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(Object.keys(r.posts), ['kept.md', 'site-post.md']);
});

test('prune is refused when GHL lists nothing but synced posts exist, and skipped after any failure', async () => {
  const synced = `---\nsource: "ghl"\nghlId: "id-a"\ntitle: "a"\n---\n\nx\n`;
  const empty = await runSync({ config: { listPages: [[]] }, existing: { 'src/content/blog/a.md': synced } });
  assert.equal(empty.code, 1);
  assert.match(empty.stdout, /Refusing to prune/);
  assert.ok(empty.posts['a.md']);

  // An empty blog with nothing synced yet is fine.
  const fresh = await runSync({ config: { listPages: [[]] }, existing: { 'src/content/blog/site-post.md': sitePost } });
  assert.equal(fresh.code, 0, fresh.stdout);

  // One post fails to read: the other synced post that is no longer listed stays.
  const cfg = ghlConfig([post('ok')]);
  cfg.listPages[0].push({ _id: 'id-broken', urlSlug: 'broken', status: 'PUBLISHED', updatedAt: 'u' });
  const failed = await runSync({ config: cfg, existing: { 'src/content/blog/a.md': synced } });
  assert.equal(failed.code, 0, failed.stdout);
  assert.ok(failed.posts['a.md'], 'not pruned after a failed post');
  assert.match(failed.stdout, /Prune skipped/);
});

test('a listing without a blogs array, an error status, or a non-advancing listing fails the run', async () => {
  const synced = `---\nsource: "ghl"\nghlId: "id-a"\ntitle: "a"\n---\n\nx\n`;
  for (const config of [{ listBody: '{"message":"Unauthorized"}' }, { listStatus: 401 },
    { listRepeat: true, listPages: [Array.from({ length: 50 }, (_, i) => ({ _id: `p${i}`, urlSlug: `p${i}` }))] }]) {
    const r = await runSync({ config, existing: { 'src/content/blog/a.md': synced } });
    assert.equal(r.code, 1, JSON.stringify(config));
    assert.ok(r.posts['a.md']);
  }
});

test('an unchanged post is not read again; --full and a changed updatedAt rebuild it', async () => {
  const p = post('steady');
  const first = await runSync({ config: ghlConfig([p]) });
  const existing = { 'src/content/blog/steady.md': first.posts['steady.md'] };
  const again = await runSync({ config: ghlConfig([p]), existing });
  assert.equal(again.calls.filter((c) => c.url.includes('/blogs/posts/post/')).length, 0);
  assert.equal(again.posts['steady.md'], first.posts['steady.md']);
  const full = await runSync({ config: ghlConfig([p]), existing, args: ['--full'] });
  assert.equal(full.calls.filter((c) => c.url.includes('/blogs/posts/post/')).length, 1);
  const edited = await runSync({ config: ghlConfig([{ ...p, updatedAt: '2026-12-10T00:00:00.000Z', title: 'New title' }]), existing });
  assert.equal(splitPost(edited.posts['steady.md']).fm.title, 'New title');
});

test('GHL replaces a site-authored file with the same slug and says so', async () => {
  const r = await runSync({ config: ghlConfig([post('site-post')]), existing: { 'src/content/blog/site-post.md': sitePost } });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /::notice::site-post: GHL publishes this slug/);
  assert.equal(splitPost(r.posts['site-post.md']).fm.source, 'ghl');
});

test('unsafe or reserved slugs and non-published posts are skipped', async () => {
  const cfg = ghlConfig([post('fine')]);
  cfg.listPages[0].push({ _id: 'x1', urlSlug: '../escape', status: 'PUBLISHED' },
    { _id: 'x2', urlSlug: 'media', status: 'PUBLISHED' }, { _id: 'x3', urlSlug: 'draft-one', status: 'DRAFT' });
  const r = await runSync({ config: cfg });
  assert.equal(r.code, 0, r.stdout);
  assert.deepEqual(Object.keys(r.posts), ['fine.md']);
  assert.match(r.stdout, /unsafe urlSlug/);
  assert.match(r.stdout, /reserved/);
  assert.match(r.stdout, /status DRAFT/);
});

test('unused media is removed after a clean run only', async () => {
  const p = post('pic', { rawHTML: `<p>${words(10)}</p><img src="${IMG}" alt="a">` });
  const config = ghlConfig([p], { images: { [IMG]: { kind: 'png', seed: 'b' } } });
  const stray = 'public/blog/media/0123456789abcdef0123.png';
  const clean = await runSync({ config, existing: { [stray]: 'old' } });
  assert.equal(clean.code, 0, clean.stdout);
  assert.equal(clean.media.length, 1);
  assert.notEqual(clean.media[0], '0123456789abcdef0123.png');

  config.listPages[0].push({ _id: 'id-broken', urlSlug: 'broken', status: 'PUBLISHED' });
  const failed = await runSync({ config, existing: { [stray]: 'old' } });
  assert.ok(failed.media.includes('0123456789abcdef0123.png'));
});

test('--dry-run writes and deletes nothing', async () => {
  const gone = `---\nsource: "ghl"\nghlId: "id-gone"\ntitle: "gone"\n---\n\nx\n`;
  const p = post('pic', { rawHTML: `<p>${words(10)}</p><img src="${IMG}" alt="a">` });
  const r = await runSync({
    config: ghlConfig([p], { images: { [IMG]: { kind: 'png' } } }),
    existing: { 'src/content/blog/gone.md': gone },
    args: ['--dry-run'],
  });
  assert.equal(r.code, 0, r.stdout);
  assert.deepEqual(Object.keys(r.posts), ['gone.md']);
  assert.equal(r.media.length, 0);
  assert.match(r.stdout, /would write pic\.md/);
  assert.match(r.stdout, /would remove gone\.md/);
});

test('a derived description keeps a space between paragraphs', async () => {
  const r = await runSync({ config: ghlConfig([post('desc', { description: '', rawHTML: '<p>First part.</p><p>Second<br>part.</p><ul><li>one</li><li>two</li></ul>' })]) });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(splitPost(r.posts['desc.md']).fm.description, 'First part. Second part. one two');
});

test('figure with figcaption becomes a Markdown image and a caption line, no raw HTML', async () => {
  const rawHTML = `<p>${words(5)}</p><figure><img src="${IMG}" alt="photo"><figcaption>The caption</figcaption></figure>`;
  const r = await runSync({ config: ghlConfig([post('fig', { rawHTML })], { images: { [IMG]: { kind: 'jpg' } } }) });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const { body } = splitPost(r.posts['fig.md']);
  assert.doesNotMatch(body, /<figure|<figcaption/i);
  assert.match(body, /!\[photo\]\(\/blog\/media\/[a-f0-9]{20}\.jpg\)\s+The caption/);
  assert.equal(nodes(body).filter((n) => n.type === 'html').length, 0);
});
