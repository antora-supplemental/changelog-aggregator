'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const register = require('../lib/index.js')
const {
  classifyScope,
  parseChangelogEntries,
  loadSatellites,
  collectSourcesAndEntries,
  renderCombinedAsciiDoc,
  buildFeedJson,
} = register._internal

test('classifyScope distinguishes hub, org, site, and component pages', () => {
  const mkPage = (component, mod, relative) => ({ src: { component, module: mod, relative } })

  assert.equal(classifyScope(mkPage('home', 'ROOT', 'changelog.adoc'), '= Changelog\n:changelog-scope: hub\n', 'home'), null)
  assert.equal(classifyScope(mkPage('home', 'ROOT', 'changelog/org.adoc'), '= Org\n', 'home'), 'org')
  assert.equal(classifyScope(mkPage('home', 'ROOT', 'changelog/site.adoc'), '= Site\n', 'home'), 'site')
  assert.equal(classifyScope(mkPage('notorious', 'notorious', 'changelog.adoc'), '= Changelog\n', 'home'), 'component')
  assert.equal(classifyScope(mkPage('cli', 'changelog', 'changelog/index.adoc'), '= CL\n', 'home'), 'component')
  assert.equal(classifyScope(mkPage('home', 'ROOT', 'custom.adoc'), '= Custom\n:changelog-scope: site\n', 'home'), 'site')
})

test('parseChangelogEntries handles date-first and version heading styles', () => {
  const sample = `= Changelog

== 2026-12-18 — ClearType Alignment Fix (0.6.0)

* Fixed DIB metric drift across long lines
* Added right-click menu support

== [v0.5.3] - 2026-12-16 - Window Chrome

* Added min/max buttons

== v0.4.0 (2026-11-30)

* Added table mode
`
  const entries = parseChangelogEntries(sample, {
    scope: 'component',
    sourceId: 'notorious',
    sourceTitle: 'Notorious',
    pageUrl: '/notorious/changelog/',
  })
  assert.equal(entries.length, 3)
  assert.equal(entries[0].date, '2026-12-18')
  assert.equal(entries[0].summaryBullets.length, 2)
  assert.equal(entries[1].version, '0.5.3')
  assert.equal(entries[1].date, '2026-12-16')
  assert.equal(entries[2].version, '0.4.0')
  assert.equal(entries[2].date, '2026-11-30')
})

test('loadSatellites reads docs/satellites.yml and preserves cross-links', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-agg-'))
  try {
    fs.mkdirSync(path.join(dir, 'docs'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'docs', 'satellites.yml'), `satellites:
  - repo: dev-centr/interagent-coordinator
    title: Interagent Coordinator
    url: https://github.com/dev-centr/interagent-coordinator
    changelogUrl: https://github.com/dev-centr/interagent-coordinator/blob/main/CHANGELOG.adoc
    docsRef: home:tools/interagent-coordinator.adoc
    section: Tooling
    latestDate: "2026-12-18"
    summary: Renamed coordination to interagent-coordinator (v0.1.0)
`, 'utf8')
    const sats = loadSatellites(dir)
    assert.equal(sats.length, 1)
    assert.equal(sats[0].repo, 'dev-centr/interagent-coordinator')
    assert.equal(sats[0].docsRef, 'home:tools/interagent-coordinator.adoc')

    const res = collectSourcesAndEntries({ pages: [], hostComponent: 'home', satellites: sats })
    assert.equal(res.entries.length, 1)
    assert.equal(res.entries[0].scope, 'satellite')
    const adoc = renderCombinedAsciiDoc(res)
    assert.match(adoc, /Satellite Repositories/)
    assert.match(adoc, /xref:home:tools\/interagent-coordinator\.adoc\[Tooling\]/)
    assert.match(adoc, /data-cl-filter="satellite"/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('register is a clean no-op without opt-in and injects timeline + feed JSON when opted in', () => {
  const events = {}
  const ctx = {
    getLogger: () => ({ info () {}, warn () {} }),
    on (ev, fn) { events[ev] = fn },
  }
  register(ctx, { config: {} })

  const unoptedHub = {
    src: { component: 'home', module: 'ROOT', relative: 'changelog.adoc' },
    pub: { url: '/home/changelog/' },
    contents: Buffer.from('= Changelog\n\nPlain manual changelog.\n', 'utf8'),
    out: {},
  }
  events.contentClassified({
    playbook: { dir: process.cwd() },
    contentCatalog: { getPages: () => [unoptedHub] },
  })
  assert.equal(unoptedHub.contents.toString('utf8'), '= Changelog\n\nPlain manual changelog.\n')

  const optedHub = {
    src: { component: 'home', module: 'ROOT', relative: 'changelog.adoc' },
    pub: { url: '/home/changelog/' },
    contents: Buffer.from('= Combined Changelog\n:changelog-scope: hub\n\n// changelog-aggregator:insert\n', 'utf8'),
    out: {},
  }
  const orgPage = {
    src: { component: 'home', module: 'ROOT', relative: 'changelog/org.adoc' },
    pub: { url: '/home/changelog/org/' },
    contents: Buffer.from('= Org Changelog\n:changelog-scope: org\n\n== 2026-12-18 — Org policy\n\n* Unified four scopes.\n', 'utf8'),
    out: {},
  }
  const compPage = {
    src: { component: 'alpha', module: 'alpha', relative: 'changelog.adoc' },
    pub: { url: '/alpha/changelog/' },
    contents: Buffer.from('= Alpha Changelog\n\n== 2026-12-17 — Initial release (0.1.0)\n\n* Shipped alpha.\n', 'utf8'),
    out: {},
  }

  events.contentClassified({
    playbook: { dir: process.cwd() },
    contentCatalog: { getPages: () => [optedHub, orgPage, compPage] },
  })

  const rendered = optedHub.contents.toString('utf8')
  assert.match(rendered, /Org & Docs Site Changelogs/)
  assert.match(rendered, /Project Component Changelogs/)
  assert.match(rendered, /Combined Timeline/)
  assert.match(rendered, /data-cl-scope="org"/)
  assert.match(rendered, /data-cl-scope="component"/)

  const addedFiles = []
  events.beforePublish({
    siteCatalog: { addFile: (f) => addedFiles.push(f) },
  })
  assert.equal(addedFiles.length, 1)
  assert.equal(addedFiles[0].out.path, 'changelog-feed.json')
  const feed = JSON.parse(addedFiles[0].contents.toString('utf8'))
  assert.equal(feed.schema, 'antora-supplemental.changelog-feed/v1')
  assert.equal(feed.entries.length, 2)
  assert.equal(feed.entries[0].date, '2026-12-18')
})

test('register also works with Antora 1-arg calling convention (register.call(context, payload))', () => {
  const events = {}
  const ctx = {
    getLogger: () => ({ info () {}, warn () {} }),
    on (ev, fn) { events[ev] = fn },
  }
  assert.equal(register.length, 2)
  register.call(ctx, { config: {} })
  assert.equal(typeof events.contentClassified, 'function')
  assert.equal(typeof events.beforePublish, 'function')
})

test('parseChangelogEntries expands bare == YYYY-MM-DD headings with === subheadings', () => {
  const sample = `= Org Changelog

== 2026-12-12

=== First milestone

* Rolled out new theme.

=== Second milestone

* Updated search bar.
`
  const entries = parseChangelogEntries(sample, {
    scope: 'org',
    sourceId: 'home:org',
    sourceTitle: 'Org-wide Changelog',
    pageUrl: '/home/changelog/org/',
  })
  assert.equal(entries.length, 2)
  assert.equal(entries[0].date, '2026-12-12')
  assert.equal(entries[0].title, 'First milestone')
  assert.equal(entries[0].anchor, '_first_milestone')
  assert.equal(entries[0].summaryBullets[0], 'Rolled out new theme.')
  assert.equal(entries[1].date, '2026-12-12')
  assert.equal(entries[1].title, 'Second milestone')
})
