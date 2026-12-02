// JSON API for small clients that cannot read OPDS or EPUB, such as the Xteink X4 Pro
// "Mini Apps" (Lua, API 2.9: HTTPS + JSON, ~1 MB of heap). Same auth and switches as
// the catalog; every response is a compact JSON object, articles come as plain text.
//
//   /api/list?kind=unread|all|starred|category|feed|tag&id=<id>&page=N&n=M   article list (tag: id is the tag name)
//   /api/categories                                                      categories with unread counts and feed_ids
//   /api/feeds                                                           subscriptions with unread counts
//   /api/article/<id>?max=<chars>&mark=1&images=1&links=1                one article as text (images, links: see below)
//   /api/mark/<id>?read=0|1                                              mark read / unread
//   /api/star/<id>?on=0|1&feed=<feed_id>                                 star / unstar
//   /api/tags                                                            tag names, and whether they can be edited
//   /api/tag/<id>?tags=a,b                                               replace an article's tags (needs user + password)
//   /api/read?url=<page>&max=<chars>&images=1&links=1&linklist=1         any web page as text, through the full-text chain
//                                                                        (linklist=1: a short or empty text also gives the page's links;
//                                                                         linklist=always: the links whatever the text)
//   /api/feed?url=<feed>&n=M                                             a feed's newest items (no CommaFeed needed)
//   /api/feed?url=<feed>&id=<item id>&max=<chars>&images=1&links=1       one item of that feed as text
//   /api                                                                 title, accounts [{id, label}], switches
// Every call takes ?acct=<id> to use another CommaFeed account (default: the first).
// Lists, categories and feeds also carry "accounts", so a client stays current without asking /api.
import { CommaFeedError, normalizeRestEntry } from './commafeed.js';
import { decodeEntities } from './html.js';
import { extractFullText } from './sanitizers.js';
import { parseFeed } from './feed.js';
import { collectImages, deviceImage, sniffSize } from './images.js';

const LIST_DEFAULT = 20;
const LIST_MAX = 40;
const EXCERPT_CHARS = 400;   // enough for a preview on the device; 12 items stay a few KB
const TEXT_DEFAULT = 20000;
const TEXT_MAX = 60000;
const FEED_EXCERPT_CHARS = 300;
const FEED_MAX_BYTES = 8 * 1024 * 1024;
const FEED_ACCEPT = 'application/rss+xml, application/atom+xml, application/xml;q=0.9, text/xml;q=0.9, */*;q=0.5';
const TINY_IMAGE = 80;          // px; images no larger than this in both directions are left out
const MAX_LINKS = 100;          // links kept per article (links=1)
const LINKLIST_MAX = 150;       // links of a page (linklist=1)
const LINKLIST_SHORT = 1500;    // chars: a text shorter than this (a home page, a list) also gets the page's links
const PAGE_MAX_BYTES = 3 * 1024 * 1024;
const PAGE_TIMEOUT_MS = 15000;

/**
 * HTML -> plain text with light markers a small renderer can style: paragraphs are separated
 * by a blank line, headings start with "# ", block quotes with "> ", list items with "• ".
 */
export function htmlToText(html, max = TEXT_DEFAULT) {
  let t = String(html || '')
    .replace(/<(script|style|svg|iframe|noscript|template)[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<h[1-6]\b[^>]*>/gi, '\n\n# ')
    .replace(/<blockquote\b[^>]*>/gi, '\n\n> ')
    .replace(/<hr\b[^>]*>/gi, '\n\n* * *\n\n')
    .replace(/<\/(p|div|li|h[1-6]|blockquote|pre|tr|figure|figcaption|dd|dt|section|article|header|footer|table)\s*>/gi, '\n\n')
    .replace(/<(li)\b[^>]*>/gi, '\n• ')
    .replace(/<[^>]+>/g, '');
  t = decodeEntities(t)
    .replace(/ /g, ' ')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (t.length > max) {
    const cut = t.slice(0, max);
    const sp = cut.lastIndexOf(' ');
    t = (sp > max * 0.8 ? cut.slice(0, sp) : cut) + '…';
  }
  return t;
}

function excerpt(html, max = EXCERPT_CHARS) {
  const t = htmlToText(html, 4000).replace(/(^|\n)[#>•] /g, ' ').replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const sp = cut.lastIndexOf(' ');
  return (sp > max * 0.6 ? cut.slice(0, sp) : cut) + '…';
}

/** "2026-10-24 08:15" in UTC; small clients render it as-is. */
function stamp(d) {
  if (!(d instanceof Date) || Number.isNaN(d.getTime())) return '';
  return d.toISOString().slice(0, 16).replace('T', ' ');
}

export function listItem(e) {
  return {
    id: e.id,
    title: e.title || '(untitled)',
    feed: e.feedName || e.author || '',
    date: stamp(e.date),
    read: !!e.read,
    starred: !!e.starred,
    feed_id: e.feedId || '',
    // the tags as one comma-separated string: the Xteink reader's JSON decoder mangles a list
    // of strings inside a list item (and, it seems, what follows it), so no array is sent
    tag_line: (e.tags || []).join(', '),
    excerpt: excerpt(e.content),
  };
}

// the accounts of this Worker as the API shows them
function accountList(accounts) {
  return (accounts || []).map((a) => ({ id: String(a.n), label: a.label }));
}

// ?links=1: each http(s) link's text is followed by "[[url:N]]", described in links[] ({t, u}, N
// 1-based); in-page anchors, mailto:, javascript: and links without text (an image only) are left
// as plain text, and at most MAX_LINKS are kept. Without the flag the text has no markers, so
// apps that do not know them never see them.
// a link around blocks (a card: heading and text) gets its mark after its last text, not after them
const BLOCK_CLOSE = /((?:\s*<\/(?:p|div|li|h[1-6]|blockquote|pre|tr|figure|figcaption|dd|dt|section|article|header|footer|table)\s*>)+\s*)$/i;

function markLinks(html, pageUrl, links) {
  // what htmlToText drops anyway goes first, so its links neither count nor swallow a real one
  html = html.replace(/<(script|style|svg|iframe|noscript|template)[\s\S]*?<\/\1\s*>/gi, ' ').replace(/<!--[\s\S]*?-->/g, ' ');
  return html.replace(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi, (all, attrs, inner) => {
    if (links.length >= MAX_LINKS) return inner;
    const m = /(?:^|\s)href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
    const href = m ? decodeEntities(m[1] ?? m[2] ?? m[3] ?? '').trim() : '';
    if (!href || href.startsWith('#')) return inner;
    let u;
    try { u = new URL(href, pageUrl || undefined); } catch { return inner; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return inner;
    const t = htmlToText(inner, 300).replace(/\s+/g, ' ').replace(/(^|\s)[#>•] /g, ' ').trim();
    if (!t) return inner;
    links.push({ t, u: u.href });
    const mark = `[[url:${links.length}]]`;
    const tail = BLOCK_CLOSE.exec(inner);
    return tail ? inner.slice(0, tail.index) + mark + tail[1] : inner + mark;
  });
}

// ?linklist=1: the links of a page's own HTML as a list [{t, u}], for pages the full-text services
// cut down to little or nothing (home pages, lists): links to the page's own site first (www.
// counts as the same), then the others; each address once; in-page anchors, mailto:, javascript:,
// links without text (an image only), links in scripts and comments, and the page itself left out.
export function linkList(html, pageUrl, max = LINKLIST_MAX) {
  html = String(html || '').replace(/<(script|style|svg|iframe|noscript|template)[\s\S]*?<\/\1\s*>/gi, ' ').replace(/<!--[\s\S]*?-->/g, ' ');
  const bare = (h) => h.toLowerCase().replace(/^www\./, '');
  const noHash = (u) => u.split('#')[0];
  let base;
  try { base = new URL(pageUrl); } catch { return []; }
  const own = [], other = [], seen = new Set([noHash(base.href)]);
  const re = /<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi;
  let m;
  while ((m = re.exec(html)) && own.length + other.length < max * 4) {
    const h = /(?:^|\s)href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(m[1]);
    const href = h ? decodeEntities(h[1] ?? h[2] ?? h[3] ?? '').trim() : '';
    if (!href || href.startsWith('#')) continue;
    let u;
    try { u = new URL(href, base); } catch { continue; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') continue;
    const key = noHash(u.href);
    if (seen.has(key)) continue;
    const t = htmlToText(m[2], 200).replace(/\s+/g, ' ').replace(/(^|\s)[#>•] /g, ' ').trim();
    if (!t) continue;
    seen.add(key);
    (bare(u.hostname) === bare(base.hostname) ? own : other).push({ t, u: key });
  }
  return own.concat(other).slice(0, max);
}

// the page itself, fetched for its links; null when it cannot be had
async function pageLinks(target) {
  try {
    const res = await fetch(target, {
      headers: { accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5', 'user-agent': 'Mozilla/5.0 (commafeed-opds page links)' },
      redirect: 'follow',
      signal: AbortSignal.timeout(PAGE_TIMEOUT_MS),
      cf: { cacheTtl: 600, cacheEverything: true },
    });
    if (!res.ok) return null;
    if (Number(res.headers.get('content-length') || 0) > PAGE_MAX_BYTES) return null;
    const body = (await res.text()).slice(0, PAGE_MAX_BYTES);
    const list = linkList(body, res.url || target);
    return list.length ? list : null;
  } catch (err) {
    console.log(`page links failed for ${target}: ${err && err.message}`);
    return null;
  }
}

// ?images=1: each image becomes a "[[img:N]]" paragraph in the text, described in images[]
// ({n, w, h, src}): src is a resizer URL the device fetches itself (the resizer refuses
// Workers), which returns a greyscale JPEG of exactly w x h (see images.js).
async function textImagesLinks(html, pageUrl, max, want, ctx) {
  const links = want.links ? [] : null;
  if (links) html = markLinks(String(html || ''), pageUrl, links);
  const done = (r) => {
    if (!links) return r;
    // a marker cut at the end of the text goes, and so do the links whose marker went with it
    r.text = r.text.replace(/\[\[[a-z]*:?\d*\]?(…?)$/, '$1');
    while (links.length && !r.text.includes(`[[url:${links.length}]]`)) links.pop();
    return { ...r, links };
  };
  if (!want.images) return done({ text: htmlToText(html, max) });
  const found = collectImages(html, pageUrl);
  let marked = '';
  let last = 0;
  for (const im of found) { marked += html.slice(last, im.start) + `<p>[[img:${im.n}]]</p>`; last = im.end; }
  marked += html.slice(last);
  let text = htmlToText(marked, max).replace(/\[\[img:\d*\]?$/, '');
  const present = found.filter((im) => text.includes(`[[img:${im.n}]]`));
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const sizes = await Promise.all(present.map((im) => sniffSize(im.src, { cache, waitUntil: (p) => ctx.waitUntil(p) })));
  const images = [];
  present.forEach((im, i) => {
    const size = sizes[i];
    // icons and emoji (WordPress serves them as 72x72 images) are left out
    if (size && size.w <= TINY_IMAGE && size.h <= TINY_IMAGE) {
      text = text.replace(`[[img:${im.n}]]`, '').replace(/\n{3,}/g, '\n\n');
      return;
    }
    const d = deviceImage(im.src, size);
    images.push({ n: im.n, w: d.w, h: d.h, src: d.url, ...(im.alt ? { alt: im.alt } : {}) });
  });
  return done({ text, images });
}

// the text options a request asks for
function want(url) {
  return { images: url.searchParams.get('images') === '1', links: url.searchParams.get('links') === '1' };
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function clampInt(v, def, lo, hi) {
  const n = parseInt(v || '', 10);
  if (!Number.isFinite(n)) return def;
  return Math.max(lo, Math.min(hi, n));
}

/**
 * Serve one /api request. Returns null when the path is not an API path.
 * @param {{path:string, url:URL, cf:object, c:object, env:object, ctx:object, request:Request}} a
 */
// Every JSON answer carries server_ms: the time the Worker spent on it (mostly waiting for
// CommaFeed), so a client can tell a slow server from a slow connection.
export async function handleApi(args) {
  const t0 = Date.now();
  const res = await handleApiInner(args);
  if (!res) return res;
  const ms = Date.now() - t0;
  res.headers.set('Server-Timing', `app;dur=${ms}`);
  if (!(res.headers.get('content-type') || '').includes('application/json')) return res;
  const body = await res.text();
  if (!body.startsWith('{')) return new Response(body, res);
  const out = body === '{}' ? `{"server_ms":${ms}}` : `{"server_ms":${ms},${body.slice(1)}`;
  return new Response(out, { status: res.status, headers: res.headers });
}

async function handleApiInner({ path, url, cf, c, env, ctx, request, accounts, acct }) {
  if (path !== '/api' && !path.startsWith('/api/')) return null;
  let m;

  if (path === '/api' || path === '/api/') {
    return json({
      title: c.title,
      // CommaFeed accounts of this Worker; pass ?acct=<id> on every call (default: the first)
      accounts: accountList(accounts),
      account: acct ? String(acct.n) : '1',
      // false on a Worker set up only for full text (no CommaFeed account): clients hide CommaFeed
      commafeed: !!(acct && acct.baseUrl && (acct.apiKey || (acct.username && acct.password))),
      full_text: c.fullText,
      kinds: ['unread', 'starred', 'all', 'category', 'feed', 'tag'],
      tag_edit: !!cf.canEditTags,
      page_size: Math.min(c.pageSize, LIST_DEFAULT),
    });
  }

  if (path === '/api/list') {
    const kind = (url.searchParams.get('kind') || 'unread').toLowerCase();
    const id = url.searchParams.get('id') || '';
    const page = clampInt(url.searchParams.get('page'), 1, 1, 10000);
    const n = clampInt(url.searchParams.get('n'), Math.min(c.pageSize, LIST_DEFAULT), 1, LIST_MAX);
    const readAll = url.searchParams.get('read') === 'all';
    const keywords = (url.searchParams.get('q') || '').trim() || undefined;
    let listing;
    if (kind === 'unread') listing = { kind: 'category', id: 'all', readType: 'unread', title: 'Unread' };
    else if (kind === 'all') listing = { kind: 'category', id: 'all', readType: 'all', title: 'All' };
    else if (kind === 'starred') listing = { kind: 'category', id: 'starred', readType: 'all', title: 'Starred' };
    else if (kind === 'category' && /^\d+$/.test(id)) listing = { kind: 'category', id, readType: readAll ? 'all' : 'unread' };
    else if (kind === 'feed' && /^\d+$/.test(id)) listing = { kind: 'feed', id, readType: readAll ? 'all' : 'unread' };
    else if (kind === 'tag' && id) listing = { kind: 'category', id: 'all', readType: 'all', title: id, tag: id };
    else if (kind === 'search') listing = { kind: 'category', id: 'all', readType: 'all', title: `Search: ${keywords || ''}` };
    else return json({ error: 'bad kind or id' }, 400);
    if (keywords) listing.keywords = keywords;
    const data = await cf.entries({ ...listing, offset: (page - 1) * n, limit: n });
    const entries = (data.entries || []).map(normalizeRestEntry);
    return json({
      title: listing.title || data.name || c.title,
      page,
      has_more: !!data.hasMore,
      items: entries.map(listItem),
      accounts: accountList(accounts),
    });
  }

  if (path === '/api/categories' || path === '/api/feeds') {
    const root = await cf.getRoot();
    const items = [];
    if (path === '/api/categories') {
      // feed_ids: every feed in the category and its subcategories, so a client can take N per feed
      const allIds = (cat) => [...(cat.feeds || []).map((f) => String(f.id)), ...(cat.children || []).flatMap(allIds)];
      const walk = (cat, depth) => {
        for (const child of cat.children || []) {
          const feeds = child.feeds || [];
          items.push({
            id: String(child.id),
            name: child.name,
            depth,
            feeds: feeds.length,
            unread: feeds.reduce((s, f) => s + (f.unread || 0), 0),
            feed_ids: allIds(child),
          });
          walk(child, depth + 1);
        }
      };
      walk(root, 0);
    } else {
      const feeds = [];
      const walk = (cat) => { feeds.push(...(cat.feeds || [])); (cat.children || []).forEach(walk); };
      walk(root);
      feeds.sort((a, b) => (b.unread || 0) - (a.unread || 0) || String(a.name).localeCompare(String(b.name)));
      for (const f of feeds) items.push({ id: String(f.id), name: f.name, unread: f.unread || 0 });
    }
    return json({ items, accounts: accountList(accounts) });
  }

  if ((m = /^\/api\/article\/(\d+)$/.exec(path))) {
    const id = m[1];
    const max = clampInt(url.searchParams.get('max'), TEXT_DEFAULT, 500, TEXT_MAX);
    let entry = null;
    try {
      entry = await cf.getEntry(id);
    } catch (err) {
      if (!(err instanceof CommaFeedError) || err.status === 401 || err.status === 403) throw err;
    }
    if (!entry) entry = await cf.findEntryByScan(id);
    if (!entry) return json({ error: 'not found' }, 404);
    let html = entry.content;
    let source = 'feed';
    if (c.fullText && entry.url) {
      const full = await extractFullText(env, c.chain, { url: entry.url, title: entry.title }, { cache: caches.default, waitUntil: (p) => ctx.waitUntil(p) });
      if (full) { html = full.html; source = full.source; }
    }
    const wantMark = url.searchParams.get('mark') === '1' || (c.markRead && url.searchParams.get('mark') !== '0');
    if (wantMark && request.method === 'GET') {
      ctx.waitUntil(cf.markRead(id).catch((e) => console.error('markRead failed', e && e.message)));
    }
    const { text, images, links } = await textImagesLinks(html, entry.url, max, want(url), ctx);
    return json({
      id: String(id),
      title: entry.title || '(untitled)',
      feed: entry.feedName || '',
      author: entry.author || '',
      date: stamp(entry.date),
      url: entry.url || '',
      source,
      text,
      ...(images ? { images } : {}),
      ...(links ? { links } : {}),
    });
  }

  // A feed the reader cannot fetch itself (over its 128 KB per answer): the newest n items, or
  // with &id= one item's text. Needs no CommaFeed account; ?full=1 goes through the full-text chain.
  if (path === '/api/feed') {
    const target = url.searchParams.get('url') || '';
    if (!/^https?:\/\/[^\s/]+/i.test(target)) return json({ error: 'url must be an http(s) address' }, 400);
    let res;
    try {
      res = await fetch(target, {
        headers: { accept: FEED_ACCEPT, 'user-agent': 'Mozilla/5.0 (commafeed-opds feed relay)' },
        redirect: 'follow',
        cf: { cacheTtl: 600, cacheEverything: true },
      });
    } catch (err) {
      return json({ error: `feed not reachable: ${err && err.message}` }, 502);
    }
    if (!res.ok) return json({ error: `feed answered HTTP ${res.status}` }, 502);
    if (Number(res.headers.get('content-length') || 0) > FEED_MAX_BYTES) return json({ error: 'feed too large' }, 413);
    const body = await res.text();
    if (body.length > FEED_MAX_BYTES) return json({ error: 'feed too large' }, 413);
    const feed = parseFeed(body, res.url || target);
    if (!feed) return json({ error: 'not a feed' }, 422);
    const id = url.searchParams.get('id');
    if (id !== null) {
      const it = feed.items.find((x) => x.id === id);
      if (!it) return json({ error: 'not in the feed any more' }, 404);
      let html = it.content || it.summary;
      let source = 'feed';
      if (c.fullText && it.link) {
        const cache = typeof caches !== 'undefined' ? caches.default : null;
        const full = await extractFullText(env, c.chain, { url: it.link, title: it.title }, { cache, waitUntil: (p) => ctx.waitUntil(p) });
        if (full) { html = full.html; source = full.source; }
      }
      const max = clampInt(url.searchParams.get('max'), TEXT_DEFAULT, 500, TEXT_MAX);
      const { text, images, links } = await textImagesLinks(html, it.link || target, max, want(url), ctx);
      return json({ id, title: it.title || '(untitled)', feed: feed.title, url: it.link || '', source, text, ...(images ? { images } : {}), ...(links ? { links } : {}) });
    }
    const n = clampInt(url.searchParams.get('n'), LIST_DEFAULT, 1, LIST_MAX);
    // newest first; items without a date keep their place after the dated ones
    const items = feed.items.map((it, i) => ({ it, i }))
      .sort((a, b) => (b.it.date ?? -Infinity) - (a.it.date ?? -Infinity) || a.i - b.i)
      .slice(0, n)
      .map(({ it }) => ({
        id: it.id,
        title: it.title || '(untitled)',
        link: it.link || '',
        date: it.date,
        excerpt: excerpt(it.summary || it.content, FEED_EXCERPT_CHARS),
        has_content: !!it.content,
      }));
    return json({ title: feed.title, link: feed.link, total: feed.items.length, items });
  }

  // Any article by its address (for apps that list links found elsewhere, such as Hacker News):
  // the same full-text chain as ?full=1, 501 when none is configured, 404 when it finds nothing.
  if (path === '/api/read') {
    const target = url.searchParams.get('url') || '';
    if (!/^https?:\/\/[^\s/]+/i.test(target)) return json({ error: 'url must be an http(s) address' }, 400);
    if (!c.chain.length) return json({ error: 'no full-text service configured' }, 501);
    const max = clampInt(url.searchParams.get('max'), TEXT_DEFAULT, 500, TEXT_MAX);
    const cache = typeof caches !== 'undefined' ? caches.default : null;
    // linklist=1: the links when the text is short or missing; linklist=always: whatever the text
    const listMode = url.searchParams.get('linklist');
    const wantList = listMode === '1' || listMode === 'always';
    const full = await extractFullText(env, c.chain, { url: target, title: url.searchParams.get('title') || '' }, { cache, waitUntil: (p) => ctx.waitUntil(p) });
    if (!full) {
      const linklist = wantList ? await pageLinks(target) : null;
      if (linklist) return json({ url: target, source: 'links', text: '', linklist });
      return json({ error: 'no text found', url: target }, 404);
    }
    const { text, images, links } = await textImagesLinks(full.html, target, max, want(url), ctx);
    const linklist = wantList && (listMode === 'always' || text.length < LINKLIST_SHORT) ? await pageLinks(target) : null;
    return json({ url: target, source: full.source, text, ...(images ? { images } : {}), ...(links ? { links } : {}), ...(linklist ? { linklist } : {}) });
  }

  if ((m = /^\/api\/mark\/(\d+)$/.exec(path))) {
    const read = url.searchParams.get('read') !== '0';
    await cf.markRead(m[1], read);
    return json({ ok: true, id: m[1], read });
  }

  if ((m = /^\/api\/star\/(\d+)$/.exec(path))) {
    const on = url.searchParams.get('on') !== '0';
    const feed = url.searchParams.get('feed') || '';
    await cf.star(m[1], on, /^\d+$/.test(feed) ? feed : '');
    return json({ ok: true, id: m[1], starred: on });
  }

  if (path === '/api/tags') {
    const names = await cf.tags();
    names.sort((a, b) => a.localeCompare(b));
    return json({ items: names.map((name) => ({ name })), editable: !!cf.canEditTags, accounts: accountList(accounts) });
  }

  if ((m = /^\/api\/tag\/(\d+)$/.exec(path))) {
    if (!cf.canEditTags) return json({ error: 'editing tags needs the CommaFeed username and password on the Worker' }, 501);
    const seen = new Set();
    const tags = (url.searchParams.get('tags') || '').split(',').map((t) => t.trim()).filter((t) => t && !seen.has(t) && seen.add(t));
    await cf.setTags(m[1], tags);
    return json({ ok: true, id: m[1], tag_line: tags.join(', ') });
  }

  return json({ error: 'not found' }, 404);
}
