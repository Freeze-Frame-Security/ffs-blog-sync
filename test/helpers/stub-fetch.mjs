// Preload (`node --import`) that replaces global fetch, so the real sync script runs fully offline.
//
//   STUB_CONFIG  path to a JSON file:
//     {
//       "listPages": [[{ _id, urlSlug, updatedAt?, status? }], ...],  // page N answers offset N*50
//       "listRepeat": false,   // true: every offset gets listPages[0] (an API that ignores offset)
//       "listStatus": 200,
//       "listBody": null,      // a raw body to answer the listing with instead
//       "posts":  { "<id>": { "status"?: 200, "blogPost": {...} } },   // GET /blogs/posts/post/<id>
//       "images": { "<url>": { "status"?: 200, "kind": "png|jpg|webp|gif|svg|text|big", "seed"?: "x",
//                               "redirect"?: "<url>" } }   // redirect: answer 302 to that URL
//     }
//   STUB_LOG     path; every call is appended as one JSON line { url, headers }.
//
// Any other URL throws, so a test can never reach the network by accident.
import { readFileSync, appendFileSync } from 'node:fs';

const cfg = JSON.parse(readFileSync(process.env.STUB_CONFIG, 'utf-8'));
const logFile = process.env.STUB_LOG;

const respond = (status, body, headers = {}) =>
  new Response(body, { status, statusText: status === 200 ? 'OK' : `Status ${status}`, headers });

const MAGIC = {
  png: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  jpg: [0xff, 0xd8, 0xff, 0xe0],
  gif: [...Buffer.from('GIF89a')],
  webp: [...Buffer.from('RIFF'), 0, 0, 0, 0, ...Buffer.from('WEBP')],
  svg: [...Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')],
  text: [...Buffer.from('hello, not an image')],
};

function imageBody(spec) {
  if (spec.kind === 'big') return Buffer.concat([Buffer.from(MAGIC.png), Buffer.alloc(11 * 1024 * 1024)]);
  return Buffer.concat([Buffer.from(MAGIC[spec.kind]), Buffer.from(`payload-${spec.seed || ''}`)]);
}

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(String(input));
  if (logFile) appendFileSync(logFile, JSON.stringify({ url: url.toString(), headers: init.headers || {} }) + '\n');

  if (url.host === 'services.leadconnectorhq.com' && url.pathname === '/blogs/posts/all') {
    if (cfg.listStatus && cfg.listStatus !== 200) return respond(cfg.listStatus, '{"message":"stub error"}');
    if (cfg.listBody !== undefined && cfg.listBody !== null) return respond(200, cfg.listBody);
    const pages = cfg.listPages || [];
    const offset = Number(url.searchParams.get('offset') || 0);
    const page = cfg.listRepeat ? (pages[0] || []) : (pages[Math.floor(offset / 50)] || []);
    return respond(200, JSON.stringify({ blogs: page, count: page.length }));
  }

  if (url.host === 'services.leadconnectorhq.com' && url.pathname.startsWith('/blogs/posts/post/')) {
    const hit = (cfg.posts || {})[decodeURIComponent(url.pathname.slice('/blogs/posts/post/'.length))];
    if (!hit) return respond(404, '{"message":"not found"}');
    return respond(hit.status || 200, JSON.stringify({ blogPost: hit.blogPost }));
  }

  const img = (cfg.images || {})[url.toString()];
  if (img) {
    if (img.redirect) return respond(img.status || 302, null, { location: img.redirect });
    if (img.status && img.status !== 200) return respond(img.status, 'no');
    return respond(200, imageBody(img));
  }

  throw new Error(`stub-fetch: unexpected network call to ${url}`);
};
