'use strict'

/**
 * @antora-supplemental/changelog-aggregator
 *
 * Antora extension separating hub changelogs into four explicit scopes:
 *   1. org        (:changelog-scope: org | home:ROOT:changelog/org.adoc)
 *   2. site       (:changelog-scope: site | home:ROOT:changelog/site.adoc)
 *   3. component  (:changelog-scope: component | * /changelog.adoc)
 *   4. satellite  (docs/satellites.yml entries for repos lacking an Antora component)
 *
 * When opted in (config.enabled === true, or hub page contains
 * `// changelog-aggregator:insert` or `:changelog-scope: hub`), injects:
 *   - An AsciiDoc Changelog Directory grouped by scope
 *   - An interactive progressive-enhancement filter bar + combined chronological timeline
 * And writes `/changelog-feed.json` during `beforePublish`.
 */

const fs = require('node:fs')
const path = require('node:path')
const yaml = require('js-yaml')

const MARKER = '// changelog-aggregator:insert'
const VALID_SCOPES = new Set(['org', 'site', 'component', 'satellite'])

const SCOPE_LABELS = Object.freeze({
  org: 'Org',
  component: 'Project',
  satellite: 'Satellite',
  site: 'Docs Site',
})

function escapeHtml (text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function cleanAsciiDocInline (line) {
  return String(line ?? '')
    .replace(/xref:([^\[]+)\[([^\]]*)\]/g, (_, target, label) => label || target)
    .replace(/link:([^\[]+)\[([^\]]*)\]/g, (_, target, label) => label || target)
    .replace(/https?:\/\/[^\s\[]+\[([^\]]+)\]/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .trim()
}

function slugifyAnchor (text) {
  return '_' + String(text ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 72)
}

function readAsciiDocHeaderAttr (source, name) {
  const re = new RegExp(`^:${name}:\\s*(.+?)\\s*$`, 'mi')
  const m = String(source ?? '').match(re)
  return m ? m[1].trim() : null
}

function stripAsciiDocTitle (source, fallback) {
  const m = String(source ?? '').match(/^=\s+(.+?)\s*$/m)
  return m ? cleanAsciiDocInline(m[1]) : fallback
}

function isHubMasterPage (page, hostComponent) {
  const src = page?.src || {}
  return src.component === hostComponent && src.module === 'ROOT' && src.relative === 'changelog.adoc'
}

/**
 * Determine a page's changelog scope ('org' | 'site' | 'component' | null).
 * Returns null if the page is not a changelog source (or is the hub master page itself).
 */
function classifyScope (page, sourceText, hostComponent = 'home') {
  const src = page?.src || {}
  if (isHubMasterPage(page, hostComponent)) return null

  const attrScope = (readAsciiDocHeaderAttr(sourceText, 'changelog-scope') || '').toLowerCase()
  if (attrScope === 'hub' || attrScope === 'ignore' || attrScope === 'none') return null
  if (VALID_SCOPES.has(attrScope)) return attrScope

  const rel = String(src.relative || '').replace(/\\/g, '/')
  if (src.component === hostComponent && src.module === 'ROOT') {
    if (rel === 'changelog/org.adoc' || rel === 'changelog/org-wide.adoc') return 'org'
    if (rel === 'changelog/site.adoc') return 'site'
  }

  if (rel === 'changelog.adoc' || rel === 'changelog/index.adoc') {
    return 'component'
  }

  return null
}

/**
 * Parse AsciiDoc `==` changelog headings into structured entries.
 * Supports:
 *   - == YYYY-MM-DD — Title  (em dash, en dash, --, -)
 *   - == [vX.Y.Z] - YYYY-MM-DD (optional trailing title)
 *   - == vX.Y.Z (YYYY-MM-DD) (optional trailing title)
 *   - == 0.6.0 (2026-12-18)
 */
function parseChangelogEntries (sourceText, meta = {}) {
  const text = String(sourceText ?? '')
  const lines = text.split(/\r?\n/)
  const headings = []

  const pDateFirst = /^==\s+(\d{4}-\d{2}-\d{2})\s*(?:---|--|—|–|-|:)\s+(.+?)\s*$/
  const pBareDate = /^==\s+(\d{4}-\d{2}-\d{2})\s*$/
  const pBracketVer = /^==\s+\[?v?(\d+\.\d+(?:\.\d+)?(?:-[A-Za-z0-9.]+)?)\]?\s*[-–—]\s*(\d{4}-\d{2}-\d{2})(?:\s*[-–—:]\s*(.+?))?\s*$/
  const pVerParenDate = /^==\s+v?(\d+\.\d+(?:\.\d+)?(?:-[A-Za-z0-9.]+)?)\s+\((\d{4}-\d{2}-\d{2})\)(?:\s*[-–—:]\s*(.+?))?\s*$/

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]
    let date = null
    let title = null
    let version = null
    let bareDate = false

    let m = line.match(pDateFirst)
    if (m) {
      date = m[1]
      title = cleanAsciiDocInline(m[2])
    } else if ((m = line.match(pBareDate))) {
      date = m[1]
      bareDate = true
    } else if ((m = line.match(pBracketVer))) {
      version = m[1]
      date = m[2]
      title = cleanAsciiDocInline(m[3] ? `${version} — ${m[3]}` : `Release ${version}`)
    } else if ((m = line.match(pVerParenDate))) {
      version = m[1]
      date = m[2]
      title = cleanAsciiDocInline(m[3] ? `${version} — ${m[3]}` : `Release ${version}`)
    }

    if (date && (title || bareDate)) {
      headings.push({
        lineIdx: idx,
        date,
        title,
        version,
        bareDate,
        rawHeading: line.replace(/^==\s+/, '').trim(),
      })
    }
  }

  const out = []
  const collectBullets = (startIdx, endIdx) => {
    const bullets = []
    for (let j = startIdx; j < endIdx && bullets.length < 3; j++) {
      const t = lines[j].trim()
      if (/^[*•-]\s+/.test(t)) {
        const cleaned = cleanAsciiDocInline(t.replace(/^[*•-]\s+/, ''))
        if (cleaned) bullets.push(cleaned)
      }
    }
    return bullets
  }

  for (let i = 0; i < headings.length; i++) {
    const h = headings[i]
    const nextIdx = i + 1 < headings.length ? headings[i + 1].lineIdx : lines.length

    if (h.bareDate) {
      const subs = []
      for (let j = h.lineIdx + 1; j < nextIdx; j++) {
        const sm = lines[j].match(/^===\s+(.+?)\s*$/)
        if (sm) {
          subs.push({
            lineIdx: j,
            rawSub: sm[1].trim(),
            title: cleanAsciiDocInline(sm[1]),
          })
        }
      }
      if (subs.length > 0) {
        for (let k = 0; k < subs.length; k++) {
          const s = subs[k]
          const subEnd = k + 1 < subs.length ? subs[k + 1].lineIdx : nextIdx
          out.push({
            date: h.date,
            title: s.title,
            scope: meta.scope || 'component',
            sourceId: meta.sourceId || 'unknown',
            sourceTitle: meta.sourceTitle || meta.sourceId || 'Project',
            pageUrl: meta.pageUrl || '',
            xrefTarget: meta.xrefTarget || '',
            changelogUrl: meta.changelogUrl || '',
            docsRef: meta.docsRef || '',
            anchor: slugifyAnchor(s.rawSub),
            summaryBullets: collectBullets(s.lineIdx + 1, subEnd),
          })
        }
        continue
      }
      const bullets = collectBullets(h.lineIdx + 1, nextIdx)
      out.push({
        date: h.date,
        title: bullets[0] || `Updates (${h.date})`,
        scope: meta.scope || 'component',
        sourceId: meta.sourceId || 'unknown',
        sourceTitle: meta.sourceTitle || meta.sourceId || 'Project',
        pageUrl: meta.pageUrl || '',
        xrefTarget: meta.xrefTarget || '',
        changelogUrl: meta.changelogUrl || '',
        docsRef: meta.docsRef || '',
        anchor: slugifyAnchor(h.rawHeading),
        summaryBullets: bullets.length > 1 ? bullets : [],
      })
      continue
    }

    const bullets = collectBullets(h.lineIdx + 1, nextIdx)
    out.push({
      date: h.date,
      title: h.title,
      version: h.version || undefined,
      scope: meta.scope || 'component',
      sourceId: meta.sourceId || 'unknown',
      sourceTitle: meta.sourceTitle || meta.sourceId || 'Project',
      pageUrl: meta.pageUrl || '',
      xrefTarget: meta.xrefTarget || '',
      changelogUrl: meta.changelogUrl || '',
      docsRef: meta.docsRef || '',
      anchor: slugifyAnchor(h.rawHeading),
      summaryBullets: bullets,
    })
  }
  return out
}

function resolveSatellitesPath (playbookDir, config = {}) {
  const candidates = []
  if (config.satellitesFile) {
    candidates.push(path.resolve(playbookDir, String(config.satellitesFile)))
  }
  candidates.push(
    path.join(playbookDir, 'docs', 'satellites.yml'),
    path.join(playbookDir, 'satellites.yml'),
    path.join(playbookDir, 'docs', 'modules', 'ROOT', 'satellites.yml')
  )
  return candidates.find((p) => fs.existsSync(p)) || null
}

function loadSatellites (playbookDir, config = {}) {
  const filePath = resolveSatellitesPath(playbookDir, config)
  if (!filePath) return []
  try {
    const raw = fs.readFileSync(filePath, 'utf8')
    const parsed = yaml.load(raw)
    const list = Array.isArray(parsed)
      ? parsed
      : (parsed && Array.isArray(parsed.satellites) ? parsed.satellites : [])
    return list
      .filter((item) => item && typeof item === 'object' && (item.repo || item.title))
      .map((item) => ({
        repo: String(item.repo || item.title),
        title: String(item.title || item.repo),
        url: item.url ? String(item.url) : '',
        changelogUrl: item.changelogUrl ? String(item.changelogUrl) : '',
        docsRef: item.docsRef ? String(item.docsRef) : '',
        section: item.section ? String(item.section) : '',
        latestDate: item.latestDate ? String(item.latestDate) : '',
        summary: item.summary ? String(item.summary) : '',
        entries: Array.isArray(item.entries) ? item.entries : [],
      }))
  } catch {
    return []
  }
}

function collectSourcesAndEntries ({ pages, hostComponent = 'home', satellites = [] }) {
  const sources = []
  const entries = []

  for (const page of pages) {
    const text = Buffer.isBuffer(page.contents) ? page.contents.toString('utf8') : String(page.contents || '')
    const scope = classifyScope(page, text, hostComponent)
    if (!scope) continue

    const src = page.src || {}
    const sourceId = scope === 'org'
      ? `${src.component}:org`
      : scope === 'site'
        ? `${src.component}:site`
        : `${src.component}${src.module && src.module !== 'ROOT' && src.module !== src.component ? '/' + src.module : ''}`

    const fallbackTitle = scope === 'org'
      ? 'Org-Wide Changelog'
      : scope === 'site'
        ? 'Docs Site Changelog'
        : src.component || sourceId

    const rawTitle = stripAsciiDocTitle(text, fallbackTitle)
    const sourceTitle = /^(changelog|change log)$/i.test(rawTitle)
      ? (src.component || fallbackTitle)
      : rawTitle.replace(/\s+Changelog$/i, '') || fallbackTitle

    const xrefTarget = `${src.component}:${src.module}:${src.relative}`
    const pageUrl = page.pub?.url || ''
    const parsed = parseChangelogEntries(text, {
      scope,
      sourceId,
      sourceTitle,
      pageUrl,
      xrefTarget,
    })

    sources.push({
      scope,
      sourceId,
      sourceTitle,
      xrefTarget,
      pageUrl,
      latestDate: parsed.length ? parsed[0].date : '',
      entryCount: parsed.length,
    })
    entries.push(...parsed)
  }

  for (const sat of satellites) {
    const satEntries = []
    if (sat.entries.length) {
      for (const e of sat.entries) {
        if (!e || !e.date || !e.title) continue
        satEntries.push({
          date: String(e.date),
          title: String(e.title),
          version: e.version ? String(e.version) : undefined,
          scope: 'satellite',
          sourceId: sat.repo,
          sourceTitle: sat.title,
          pageUrl: sat.changelogUrl || sat.url || '',
          changelogUrl: sat.changelogUrl || sat.url || '',
          docsRef: sat.docsRef || '',
          anchor: '',
          summaryBullets: Array.isArray(e.bullets) ? e.bullets.map(String).slice(0, 3) : (e.summary ? [String(e.summary)] : []),
        })
      }
    } else if (sat.latestDate && sat.summary) {
      satEntries.push({
        date: sat.latestDate,
        title: sat.summary,
        scope: 'satellite',
        sourceId: sat.repo,
        sourceTitle: sat.title,
        pageUrl: sat.changelogUrl || sat.url || '',
        changelogUrl: sat.changelogUrl || sat.url || '',
        docsRef: sat.docsRef || '',
        anchor: '',
        summaryBullets: [],
      })
    }

    sources.push({
      scope: 'satellite',
      sourceId: sat.repo,
      sourceTitle: sat.title,
      url: sat.url,
      changelogUrl: sat.changelogUrl,
      docsRef: sat.docsRef,
      section: sat.section,
      latestDate: sat.latestDate || (satEntries[0]?.date ?? ''),
      entryCount: satEntries.length,
    })
    entries.push(...satEntries)
  }

  entries.sort((a, b) => {
    if (a.date !== b.date) return a.date < b.date ? 1 : -1
    if (a.scope !== b.scope) return a.scope.localeCompare(b.scope)
    return a.sourceTitle.localeCompare(b.sourceTitle)
  })

  sources.sort((a, b) => a.sourceTitle.localeCompare(b.sourceTitle))
  return { sources, entries }
}

function renderDirectorySection (sources) {
  const byScope = {
    org: sources.filter((s) => s.scope === 'org'),
    site: sources.filter((s) => s.scope === 'site'),
    component: sources.filter((s) => s.scope === 'component'),
    satellite: sources.filter((s) => s.scope === 'satellite'),
  }

  const out = []

  const firstParty = [...byScope.org, ...byScope.site]
  if (firstParty.length) {
    out.push('== Org & Docs Site Changelogs', '')
    out.push('[cols="1,2,1,1",options="header"]')
    out.push('|===')
    out.push('| Scope | Source | Latest | Entries')
    for (const s of firstParty) {
      const link = `xref:${s.xrefTarget}[${s.sourceTitle}]`
      out.push(`| ${SCOPE_LABELS[s.scope]} | ${link} | ${s.latestDate || '—'} | ${s.entryCount}`)
    }
    out.push('|===', '')
  }

  if (byScope.component.length) {
    out.push('== Project Component Changelogs', '')
    out.push('[cols="2,1,1",options="header"]')
    out.push('|===')
    out.push('| Project | Latest | Entries')
    for (const s of byScope.component) {
      const link = `xref:${s.xrefTarget}[${s.sourceTitle}]`
      out.push(`| ${link} | ${s.latestDate || '—'} | ${s.entryCount}`)
    }
    out.push('|===', '')
  }

  if (byScope.satellite.length) {
    out.push('== Satellite Repositories (Standalone Root Changelogs)', '')
    out.push('Repositories without their own Antora component maintain a canonical root changelog cross-linked below.', '')
    out.push('[cols="2,2,2,1",options="header"]')
    out.push('|===')
    out.push('| Repository | Section / Docs | Changelog | Latest')
    for (const s of byScope.satellite) {
      const titleCell = s.url ? `${s.url}[${s.sourceTitle}]` : s.sourceTitle
      const docsCell = s.docsRef
        ? (s.docsRef.startsWith('http') ? `${s.docsRef}[${s.section || 'Docs'}]` : `xref:${s.docsRef}[${s.section || 'Docs'}]`)
        : (s.section || '—')
      const clCell = s.changelogUrl ? `${s.changelogUrl}[CHANGELOG]` : '—'
      out.push(`| ${titleCell} | ${docsCell} | ${clCell} | ${s.latestDate || '—'}`)
    }
    out.push('|===', '')
  }

  return out.join('\n')
}

function renderCombinedTimelinePassThrough (entries) {
  const counts = {
    all: entries.length,
    org: entries.filter((e) => e.scope === 'org').length,
    component: entries.filter((e) => e.scope === 'component').length,
    satellite: entries.filter((e) => e.scope === 'satellite').length,
    site: entries.filter((e) => e.scope === 'site').length,
  }

  const filterButtons = [
    ['all', `All (${counts.all})`],
    ['org', `Org (${counts.org})`],
    ['component', `Projects (${counts.component})`],
    ['satellite', `Satellites (${counts.satellite})`],
    ['site', `Docs Site (${counts.site})`],
  ].filter(([scope]) => scope === 'all' || counts[scope] > 0)

  const chipCss = [
    'border:1px solid currentColor;',
    'background:transparent;',
    'color:inherit;',
    'padding:0.3rem 0.7rem;',
    'border-radius:999px;',
    'cursor:pointer;',
    'font:inherit;',
    'font-size:0.875rem;',
  ].join('')

  const chipsHtml = filterButtons
    .map(([scope, label], idx) => {
      const pressed = idx === 0 ? 'true' : 'false'
      const activeExtra = idx === 0 ? 'border-width:2px;font-weight:700;' : ''
      return `<button type="button" data-cl-filter="${scope}" aria-pressed="${pressed}" style="${chipCss}${activeExtra}">${escapeHtml(label)}</button>`
    })
    .join('\n      ')

  const itemsHtml = entries.length
    ? entries.map((e) => {
      const href = e.pageUrl
        ? (e.anchor && !e.pageUrl.startsWith('http') ? `${e.pageUrl}#${e.anchor}` : e.pageUrl)
        : (e.changelogUrl || '')
      const titleHtml = href
        ? `<a href="${escapeHtml(href)}">${escapeHtml(e.title)}</a>`
        : escapeHtml(e.title)
      const docsHtml = e.docsRef && !e.docsRef.startsWith('http')
        ? ` · <span>${escapeHtml(e.docsRef)}</span>`
        : (e.docsRef ? ` · <a href="${escapeHtml(e.docsRef)}">Docs</a>` : '')
      const bulletsHtml = e.summaryBullets && e.summaryBullets.length
        ? `<ul style="margin:0.35rem 0 0 1.25rem;">${e.summaryBullets.map((b) => `<li>${escapeHtml(b)}</li>`).join('')}</ul>`
        : ''
      return `<article data-cl-scope="${escapeHtml(e.scope)}" style="padding:0.75rem 0;border-bottom:1px solid currentColor;">
      <div style="display:flex;flex-wrap:wrap;gap:0.5rem;align-items:baseline;">
        <time datetime="${escapeHtml(e.date)}" style="font-weight:700;font-variant-numeric:tabular-nums;">${escapeHtml(e.date)}</time>
        <span style="border:1px solid currentColor;border-radius:4px;padding:0.05rem 0.4rem;font-size:0.75rem;font-weight:600;">${escapeHtml(SCOPE_LABELS[e.scope] || e.scope)}</span>
        <strong>${escapeHtml(e.sourceTitle)}</strong>${docsHtml}
      </div>
      <div style="margin-top:0.25rem;font-weight:600;">${titleHtml}</div>
      ${bulletsHtml}
    </article>`
    }).join('\n')
    : '<p>No changelog entries indexed yet.</p>'

  const script = `<script>
(function(){
  var root = document.getElementById('cl-combined-timeline');
  if (!root) return;
  var buttons = root.querySelectorAll('[data-cl-filter]');
  var items = root.querySelectorAll('[data-cl-scope]');
  buttons.forEach(function(btn){
    btn.addEventListener('click', function(){
      var target = btn.getAttribute('data-cl-filter');
      buttons.forEach(function(b){
        var on = b === btn;
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
        b.style.borderWidth = on ? '2px' : '1px';
        b.style.fontWeight = on ? '700' : '';
      });
      items.forEach(function(item){
        var show = target === 'all' || item.getAttribute('data-cl-scope') === target;
        item.hidden = !show;
      });
    });
  });
})();
</script>`

  return [
    '== Combined Timeline',
    '',
    '++++',
    '<div id="cl-combined-timeline" data-changelog-aggregator="true">',
    '  <div role="group" aria-label="Filter changelog entries by scope" style="display:flex;flex-wrap:wrap;gap:0.5rem;margin-bottom:1rem;">',
    `      ${chipsHtml}`,
    '  </div>',
    '  <div data-cl-list="true">',
    itemsHtml,
    '  </div>',
    script,
    '</div>',
    '++++',
    '',
  ].join('\n')
}

function renderCombinedAsciiDoc ({ sources, entries }) {
  return [
    renderDirectorySection(sources),
    renderCombinedTimelinePassThrough(entries),
  ].join('\n')
}

function buildFeedJson ({ hostComponent, sources, entries }) {
  return JSON.stringify(
    {
      schema: 'antora-supplemental.changelog-feed/v1',
      hostComponent,
      generatedAt: new Date().toISOString(),
      sources: sources.map((s) => ({
        scope: s.scope,
        sourceId: s.sourceId,
        sourceTitle: s.sourceTitle,
        pageUrl: s.pageUrl || s.changelogUrl || '',
        docsRef: s.docsRef || '',
        latestDate: s.latestDate || '',
        entryCount: s.entryCount || 0,
      })),
      entries: entries.map((e) => ({
        date: e.date,
        title: e.title,
        version: e.version || null,
        scope: e.scope,
        sourceId: e.sourceId,
        sourceTitle: e.sourceTitle,
        url: e.pageUrl ? (e.anchor && !e.pageUrl.startsWith('http') ? `${e.pageUrl}#${e.anchor}` : e.pageUrl) : '',
        docsRef: e.docsRef || '',
        bullets: e.summaryBullets || [],
      })),
    },
    null,
    2
  )
}

function register (context, payload) {
  const ctx = (context && typeof context.on === 'function') ? context : this
  const rawPayload = (context && typeof context.on === 'function') ? payload : context
  const { config = {}, playbook: payloadPlaybook } =
    rawPayload && typeof rawPayload === 'object' ? rawPayload : {}
  if (config.enabled === false || config.skip === true) return

  const logger = ctx.getLogger('@antora-supplemental/changelog-aggregator')
  const hostComponent = String(config.hostComponent || config.component || 'home')
  const feedPath = String(config.feedPath || 'changelog-feed.json').replace(/^\/+/, '')

  let latestResult = null

  ctx.on('contentClassified', ({ playbook: eventPlaybook, contentCatalog }) => {
    const pb = eventPlaybook || payloadPlaybook ||
      (typeof ctx.getVariables === 'function' ? ctx.getVariables().playbook : {})
    const playbookDir = pb?.dir || process.cwd()

    const pages = contentCatalog.getPages((p) => Boolean(p?.out || p?.pub))
    const hubPage = pages.find((p) => isHubMasterPage(p, hostComponent))
    if (!hubPage) return

    const hubText = Buffer.isBuffer(hubPage.contents)
      ? hubPage.contents.toString('utf8')
      : String(hubPage.contents || '')
    const hubScope = (readAsciiDocHeaderAttr(hubText, 'changelog-scope') || '').toLowerCase()
    const hasMarker = hubText.includes(MARKER)
    const optedIn = config.enabled === true || hasMarker || hubScope === 'hub'
    if (!optedIn) return

    const satellites = loadSatellites(playbookDir, config)
    const result = collectSourcesAndEntries({ pages, hostComponent, satellites })
    latestResult = result

    const injected = renderCombinedAsciiDoc(result)
    const nextHubText = hasMarker
      ? hubText.replace(MARKER, injected)
      : `${hubText.trimEnd()}\n\n${injected}\n`

    hubPage.contents = Buffer.from(nextHubText, 'utf8')
    logger.info?.(
      'Aggregated %d changelog entries across %d sources (%s satellites)',
      result.entries.length,
      result.sources.length,
      satellites.length
    )
  })

  ctx.on('beforePublish', ({ siteCatalog }) => {
    if (!latestResult || !siteCatalog) return
    const json = buildFeedJson({ hostComponent, ...latestResult })
    siteCatalog.addFile({
      contents: Buffer.from(json, 'utf8'),
      out: { path: feedPath },
    })
  })
}

module.exports = register
module.exports.register = register
module.exports._internal = {
  MARKER,
  classifyScope,
  parseChangelogEntries,
  loadSatellites,
  resolveSatellitesPath,
  collectSourcesAndEntries,
  renderDirectorySection,
  renderCombinedTimelinePassThrough,
  renderCombinedAsciiDoc,
  buildFeedJson,
}
