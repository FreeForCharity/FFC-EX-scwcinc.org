#!/usr/bin/env node
/**
 * Make the static clone's root-absolute URLs page-relative.
 *
 * Why: a root path such as `/wp-content/...` or `/about-us/` works on the
 * charity's own domain but 404s on the GitHub Pages preview, which serves the
 * site under `/<repo>/`. Clarke reviews copies side by side on that preview
 * (2026-12-13: "We need to be doing side by side URL reviews never trusting
 * just the build versions"), so the preview must render exactly like the
 * cutover will. Page-relative URLs work on both.
 *
 * Only URLs whose first path segment exists in the given directory (or is a
 * route the Next build generates) are rewritten, so unrelated strings in
 * inline scripts are left alone. Idempotent.
 *
 *   node scripts/ffc-relativize-clone.mjs [dir]   (default: public)
 */
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const GENERATED = new Set([
  'privacy-policy',
  'cookie-policy',
  'terms-of-service',
  'donation-policy',
  'vulnerability-disclosure-policy',
  'security-acknowledgements',
  'accessibility-statement',
])

const ORIGIN = 'https://scwcinc.org'

const SKIP_DIRS = /^(wp-content|wp-includes|wp-admin|_next|_ffc-assets|fonts\.g\w+\.com)$/

function htmlFiles(root, dir = root, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) {
      if (dir === root && SKIP_DIRS.test(name)) continue
      htmlFiles(root, p, out)
    } else if (name.endsWith('.html') && name !== '404.html') {
      out.push(p)
    }
  }
  return out
}

/** Rewrite root-absolute URLs in `html` for a page `depth` directories deep. */
export function relativize(html, depth, known) {
  const up = depth === 0 ? '' : '../'.repeat(depth)
  // A quote, paren, comma or whitespace, then "/" + first segment (not "//").
  return html
    .replace(/(["'(,\s])\/([A-Za-z0-9_][A-Za-z0-9_.-]*)(?=[/"'?#)\s,])/g, (m, pre, seg) =>
      known(seg) ? `${pre}${up}${seg}` : m
    )
    .replace(/(\s(?:href|src|action)=)(["'])\/\2/gi, (m, attr, q) => `${attr}${q}${up || './'}${q}`)
}

/**
 * Drop the WordPress emoji loader (settings JSON + the module that reads it).
 * It only fetches wp-emoji-release.min.js and s.w.org images, which a static
 * copy neither needs nor should call out to.
 */
export function stripEmojiLoader(html) {
  return html.replace(
    /<script id="wp-emoji-settings" type="application\/json">[\s\S]*?<\/script>\s*<script type="module">[\s\S]*?wp-emoji-loader[\s\S]*?<\/script>/g,
    ''
  )
}

/**
 * The WordPress importmap is copied from the home page into pages generated
 * at depth > 0 (the policy pages) with its "./wp-content/..." URLs unchanged,
 * so they 404 there. JSON inside an importmap is not touched by the attribute
 * rewrites, so lift it here.
 */
export function liftImportmap(html, depth) {
  if (depth === 0) return html
  const up = '../'.repeat(depth)
  return html.replace(
    /(<script[^>]*type=["']importmap["'][^>]*>)([\s\S]*?)(<\/script>)/gi,
    (m, a, json, z) => a + json.replace(/":\s*"\.\/(?=[A-Za-z0-9_])/g, `":"${up}`) + z
  )
}

/**
 * The cloned pages keep WordPress's <head>, which lacks the security and
 * sharing metadata the template's own pages carry (and the post-deploy smoke
 * check asserts): CSP, referrer policy, theme colour, Open Graph / Twitter
 * card and the web manifest. Add whichever are missing. The CSP is the
 * template's (src/app/layout.tsx); the copy's scripts, styles and fonts are
 * all same-origin, so it blocks nothing the site uses.
 */
const CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://www.googletagmanager.com https://www.google-analytics.com https://*.google-analytics.com https://connect.facebook.net https://www.clarity.ms https://*.clarity.ms",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  "connect-src 'self' https://www.googletagmanager.com https://www.google-analytics.com https://*.google-analytics.com https://stats.g.doubleclick.net https://connect.facebook.net https://www.facebook.com https://www.clarity.ms https://*.clarity.ms",
  'frame-src https://www.googletagmanager.com',
  "media-src 'self' blob: https:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  'upgrade-insecure-requests',
].join('; ')

export function addHeadMeta(html, depth) {
  const up = depth === 0 ? '' : '../'.repeat(depth)
  const has = (re) => re.test(html)
  const title = (/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] || '').trim()
  const tags = []
  if (!has(/http-equiv=["']Content-Security-Policy["']/i))
    tags.push(`<meta http-equiv="Content-Security-Policy" content="${CSP}" />`)
  if (!has(/<meta[^>]+name=["']referrer["']/i))
    tags.push('<meta name="referrer" content="strict-origin-when-cross-origin" />')
  if (!has(/<meta[^>]+name=["']theme-color["']/i))
    tags.push('<meta name="theme-color" content="#ffffff" />')
  if (title && !has(/property=["']og:title["']/i))
    tags.push(
      `<meta property="og:title" content="${title}" />`,
      '<meta property="og:type" content="website" />'
    )
  if (!has(/name=["']twitter:card["']/i))
    tags.push('<meta name="twitter:card" content="summary" />')
  if (!has(/rel=["']manifest["']/i))
    tags.push(`<link rel="manifest" href="${up}manifest.webmanifest" />`)
  if (!tags.length) return html
  // After <meta charset> so the charset stays first in <head>.
  const charset = /<meta[^>]+charset=[^>]*>/i.exec(html)
  if (charset) {
    const at = charset.index + charset[0].length
    return html.slice(0, at) + '\n' + tags.join('\n') + html.slice(at)
  }
  return html.replace(/<head(\s[^>]*)?>/i, (m) => m + '\n' + tags.join('\n'))
}

/** Root-absolute url(/x/...) in a stylesheet `depth` directories deep. */
export function relativizeCss(css, depth, known) {
  const up = depth === 0 ? './' : '../'.repeat(depth)
  return css.replace(/url\((["']?)\/([A-Za-z0-9_][A-Za-z0-9_.-]*)\//g, (m, q, seg) =>
    known(seg) ? `url(${q}${up}${seg}/` : m
  )
}

/**
 * Social-card URLs must be absolute (crawlers do not resolve relative ones),
 * so point og:/twitter: URL metas at the charity's own domain instead.
 */
export function absolutizeMeta(html, origin) {
  return html.replace(
    /(<meta\s+(?:property|name)=["'](?:og:(?:image|secure_url|url)|twitter:(?:image|url))["']\s+content=["'])(?:\.\.\/)*\.?\/?([^"':]*)(["'])/gi,
    (m, pre, path, q) => (/^https?:/i.test(path) ? m : `${pre}${origin}/${path}${q}`)
  )
}

/**
 * rel=canonical must be absolute. httrack wrote `href="index.html"` and the
 * relativize pass turns Next's root path into `../page/`, both of which search
 * engines reject. Point every page at its address on the charity's own domain,
 * which is where the copy is served after cutover (and what live WP emitted).
 */
export function absolutizeCanonical(html, pagePath, origin) {
  const url = `${origin}/${pagePath}`
  return html.replace(
    /(<link\s+rel=["']canonical["']\s+href=["'])([^"']*)(["'])/gi,
    (m, pre, href, q) => (/^https?:/i.test(href) ? m : `${pre}${url}${q}`)
  )
}

/**
 * Policy pages and the 404 are built from the home page's shell, so its menu
 * still marks Home as the current page (current-menu-item + aria-current).
 * Clear that marker from links to the home page.
 */
export function unmarkHome(html, homeHref) {
  const esc = homeHref.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return html
    .replace(
      new RegExp(
        `(<li\\b[^>]*class=["'][^"']*)\\bcurrent-menu-item\\b([^"']*["'][^>]*>\\s*<a\\b[^>]*href=["']${esc}["'])`,
        'gi'
      ),
      '$1$2'
    )
    .replace(
      new RegExp(`(<a\\b[^>]*href=["']${esc}["'][^>]*?)\\s+aria-current=["']page["']`, 'gi'),
      '$1'
    )
    .replace(
      new RegExp(`(<a\\b[^>]*?)\\s+aria-current=["']page["']([^>]*href=["']${esc}["'])`, 'gi'),
      '$1$2'
    )
}

export function relativizeDir(dir) {
  const root = resolve(dir)
  const known = (seg) => GENERATED.has(seg) || existsSync(join(root, seg))
  let changed = 0
  for (const file of htmlFiles(root)) {
    const rel = relative(root, file).split(sep)
    const depth = rel.length - 1
    const before = readFileSync(file, 'utf8')
    const pagePath =
      rel[rel.length - 1] === 'index.html'
        ? rel
            .slice(0, -1)
            .map((s) => s + '/')
            .join('')
        : rel.join('/')
    let after = absolutizeCanonical(
      stripEmojiLoader(
        addHeadMeta(
          absolutizeMeta(liftImportmap(relativize(before, depth, known), depth), ORIGIN),
          depth
        )
      ),
      pagePath,
      ORIGIN
    )
    // Policy pages wear the home shell; do not mark Home as the current page.
    if (depth > 0 && /id=["']ffc-policy-/.test(after))
      after = unmarkHome(after, '../'.repeat(depth) + 'index.html')
    if (after !== before) {
      writeFileSync(file, after)
      changed++
    }
  }
  for (const font of ['fonts.googleapis.com']) {
    const d = join(root, font)
    if (!existsSync(d)) continue
    for (const name of readdirSync(d).filter((n) => n.endsWith('.css'))) {
      const p = join(d, name)
      const before = readFileSync(p, 'utf8')
      const after = relativizeCss(before, 1, known)
      if (after !== before) {
        writeFileSync(p, after)
        changed++
      }
    }
  }
  return changed
}

/**
 * Replace the template's not-found page (FFC design, "Awaiting information"
 * placeholders) with one in the cloned site's own design. A 404 page is served
 * at whatever path was requested, so page-relative URLs cannot work; a <base>
 * pointing at the site root (the /<repo>/ folder on github.io) fixes that.
 */
export async function write404(outDir) {
  const { wrapPolicyPage } = await import('./ffc-wrap-policy-pages.mjs')
  const shellPath = join(outDir, 'index.html')
  if (!existsSync(shellPath)) return false
  const shell = readFileSync(shellPath, 'utf8')
  const page =
    '<html><head><title>Page not found | Second Chance for Women and Children Inc</title></head><body><main>' +
    '<h1>Page not found</h1><p>Sorry, the page you were looking for is not here.</p>' +
    '<p><a href="./">Go to the home page</a></p></main></body></html>'
  let html = wrapPolicyPage(shell, page, '', 0)
  if (!html) return false
  const base =
    '<script>document.write(\'<base href="\'+(location.hostname.slice(-10)===".github.io"' +
    '?"/"+location.pathname.split("/")[1]+"/":"/")+\'">\')</script>'
  html = html.replace(/<head(\s[^>]*)?>/i, (m) => m + base)
  html = unmarkHome(html, 'index.html')
  html = html.replace(/<meta name=["']robots["'][^>]*>/i, '<meta name="robots" content="noindex">')
  writeFileSync(join(outDir, '404.html'), html)
  // Next also exports its own not-found route as 404/ and _not-found/. Pages
  // would serve those as ordinary 200 pages, so drop them: every unknown path
  // already gets 404.html with a real 404 status.
  for (const d of [join(outDir, '404'), join(outDir, '_not-found')])
    if (existsSync(d)) rmSync(d, { recursive: true, force: true })
  return true
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = process.argv[2] || 'public'
  const n = relativizeDir(dir)
  console.log(`[ffc-relativize-clone] ${n} page(s) rewritten to page-relative URLs in ${dir}`)
  if (process.argv.includes('--404')) {
    const ok = await write404(resolve(dir))
    console.log(
      `[ffc-relativize-clone] 404.html ${ok ? 'rebuilt in the site design' : 'NOT rebuilt'}`
    )
  }
}
