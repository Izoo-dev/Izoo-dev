#!/usr/bin/env node
// CX3 public activity generator for the IZOO profile README.
//
// Privacy contract (enforced in code, not by convention):
//   * Only public data: repositories are queried with privacy: PUBLIC and every contribution
//     node is re-checked with repository.isPrivate === false.
//   * If the calendar contains private (restricted) contributions, it is NOT used; the
//     calendar is rebuilt from public contribution nodes only.
//   * Output contains aggregates only. Repository names never leave this script.
//   * No commits are made here. The workflow commits as github-actions[bot], which does not
//     count toward the profile's contribution graph, and only when the output changed.
//
// Usage: GITHUB_TOKEN=... node scripts/update-activity.mjs [--sample] [--out <dir>]
//   --sample  render a clearly-labelled synthetic dataset for visual QA (never commit it)
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..');
const args = process.argv.slice(2);
const SAMPLE = args.includes('--sample');
const outDir = args.includes('--out') ? resolve(args[args.indexOf('--out') + 1]) : resolve(repoRoot, 'assets/generated');
const LOGIN = process.env.PROFILE_LOGIN || 'Izoo-dev';
const TOKEN = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;

const THEMES = {
  dark: { bg: '#05060A', panel: '#0A0C13', line: '#1B2030', text: '#F4F6FF', muted: '#8C94AB', blue: '#2B8CFF', heat: ['#0E111A', '#123173', '#1B54C4', '#2B8CFF', '#A9CEFF'] },
  light: { bg: '#F6F7FB', panel: '#FFFFFF', line: '#D9DEEA', text: '#0A0C14', muted: '#566078', blue: '#0A63E8', heat: ['#E6E9F2', '#C3D6FA', '#80ABF4', '#2F78EE', '#0A47B0'] },
};

// ------------------------------------------------------------------------------------ text
const atlas = JSON.parse(readFileSync(resolve(here, 'glyph-atlas.json'), 'utf8'));
function shift(d, dx, dy, s) {
  let i = 0;
  return d.replace(/-?\d*\.?\d+(?:e-?\d+)?/g, (m) => {
    const v = parseFloat(m) * s + (i++ % 2 === 0 ? dx : dy);
    return (Math.round(v * 100) / 100).toString();
  });
}
function width(str, font, size, tracking = 0) {
  const g = atlas.fonts[font];
  return [...str].reduce((w, ch, i, arr) => w + ((g[ch] || g['?']).a * size) / atlas.unit + (i < arr.length - 1 ? tracking * size : 0), 0);
}
function text(str, { font = 'mono400', size = 12, x = 0, y = 0, fill, anchor = 'start', tracking = 0 }) {
  const g = atlas.fonts[font];
  const s = size / atlas.unit;
  let cx = anchor === 'end' ? x - width(str, font, size, tracking) : anchor === 'middle' ? x - width(str, font, size, tracking) / 2 : x;
  let d = '';
  for (const ch of str) {
    const gl = g[ch] || g['?'];
    if (gl.d) d += shift(gl.d, cx, y, s);
    cx += gl.a * s + tracking * size;
  }
  return `<path d="${d}" fill="${fill}"/>`;
}

// ------------------------------------------------------------------------------------ data
async function gql(query, variables) {
  const res = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: { Authorization: `bearer ${TOKEN}`, 'Content-Type': 'application/json', 'User-Agent': 'cx3-profile-activity' },
    body: JSON.stringify({ query, variables }),
  });
  if (!res.ok) throw new Error(`GitHub GraphQL HTTP ${res.status}`);
  const json = await res.json();
  if (json.errors) throw new Error(json.errors.map((e) => e.message).join('; '));
  return json.data;
}

const BASE = `query($login:String!){ user(login:$login){
  createdAt followers{ totalCount }
  repositories(privacy:PUBLIC, ownerAffiliations:OWNER, isFork:false, first:100){
    totalCount nodes{ isPrivate stargazerCount languages(first:10, orderBy:{field:SIZE, direction:DESC}){ edges{ size node{ name } } } } }
} }`;

// The contribution calendar is never used as a data source: depending on the token's viewer it can
// include private work. Counts are rebuilt from individual contribution nodes, each checked for
// repository.isPrivate === false. Monthly windows keep every connection well under its page size.
const WINDOW = `query($login:String!, $from:DateTime!, $to:DateTime!){ user(login:$login){
  contributionsCollection(from:$from, to:$to){
    commitContributionsByRepository(maxRepositories:100){ repository{ isPrivate } contributions(first:100){ totalCount nodes{ occurredAt commitCount } } }
    issueContributions(first:100){ totalCount nodes{ occurredAt issue{ repository{ isPrivate } } } }
    pullRequestContributions(first:100){ totalCount nodes{ occurredAt pullRequest{ repository{ isPrivate } } } }
    pullRequestReviewContributions(first:100){ totalCount nodes{ occurredAt pullRequestReview{ repository{ isPrivate } } } }
    repositoryContributions(first:100){ totalCount nodes{ occurredAt repository{ isPrivate } } }
  } } }`;

async function collect() {
  if (!TOKEN) throw new Error('GITHUB_TOKEN is required (read-only access to public data is enough).');
  const { user } = await gql(BASE, { login: LOGIN });
  const repos = user.repositories.nodes.filter((r) => r.isPrivate === false);

  // 52 full weeks ending today (UTC), like the profile graph.
  const today = new Date(new Date().toISOString().slice(0, 10) + 'T00:00:00Z');
  const start = new Date(today); start.setUTCDate(today.getUTCDate() - 363);
  const counts = new Map();
  for (let d = new Date(start); d <= today; d.setUTCDate(d.getUTCDate() + 1)) counts.set(d.toISOString().slice(0, 10), 0);
  const add = (iso, n = 1) => { const k = iso.slice(0, 10); if (counts.has(k)) counts.set(k, counts.get(k) + n); };
  const pub = (repo) => repo && repo.isPrivate === false;
  let truncated = false;
  for (let from = new Date(start); from <= today;) {
    const to = new Date(from); to.setUTCMonth(to.getUTCMonth() + 1);
    const end = to > today ? new Date(today.getTime() + 86399000) : new Date(to.getTime() - 1000);
    const { user: u } = await gql(WINDOW, { login: LOGIN, from: from.toISOString(), to: end.toISOString() });
    const cc = u.contributionsCollection;
    for (const r of cc.commitContributionsByRepository) {
      if (r.contributions.totalCount > 100) truncated = true;
      if (pub(r.repository)) for (const n of r.contributions.nodes) add(n.occurredAt, n.commitCount);
    }
    for (const [conn, key] of [[cc.issueContributions, 'issue'], [cc.pullRequestContributions, 'pullRequest'], [cc.pullRequestReviewContributions, 'pullRequestReview']]) {
      if (conn.totalCount > 100) truncated = true;
      for (const n of conn.nodes) if (pub(n[key].repository)) add(n.occurredAt);
    }
    for (const n of cc.repositoryContributions.nodes) if (pub(n.repository)) add(n.occurredAt);
    from = to;
  }
  if (truncated) console.warn('Warning: a monthly window exceeded 100 items; counts for that month are a lower bound.');
  const langBytes = new Map();
  for (const r of repos) for (const e of r.languages.edges) langBytes.set(e.node.name, (langBytes.get(e.node.name) || 0) + e.size);
  const total = [...langBytes.values()].reduce((a, b) => a + b, 0);
  const languages = [...langBytes.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([name, b]) => ({ name, share: b / total }));
  const days = [...counts.entries()].sort().map(([date, count]) => ({ date, count }));
  return summarize({ since: new Date(user.createdAt).getUTCFullYear(), publicRepos: repos.length, stars: repos.reduce((a, r) => a + r.stargazerCount, 0), followers: user.followers.totalCount, languages, days });
}

function summarize(d) {
  return { generatedAt: new Date().toISOString().slice(0, 10), ...d, contributions: d.days.reduce((a, x) => a + x.count, 0), activeDays: d.days.filter((x) => x.count > 0).length };
}

function sampleData() {
  // Deterministic synthetic data, ONLY for visual QA of the layout. Never published.
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const end = new Date();
  const days = Array.from({ length: 364 }, (_, i) => {
    const dt = new Date(end); dt.setUTCDate(end.getUTCDate() - 363 + i);
    const r = rnd();
    return { date: dt.toISOString().slice(0, 10), count: r < 0.45 ? 0 : Math.floor(r * r * 14) };
  });
  return summarize({ since: 2022, publicRepos: 6, stars: 48, followers: 30, languages: [{ name: 'Lua', share: 0.46 }, { name: 'JavaScript', share: 0.27 }, { name: 'Python', share: 0.14 }, { name: 'HTML', share: 0.08 }, { name: 'CSS', share: 0.05 }], days, sample: true });
}

// ------------------------------------------------------------------------------------ render
const fmt = (n) => n.toLocaleString('en-US');
function render(data, theme) {
  const t = THEMES[theme];
  const W = 1280, L = 96, R = W - 96;
  const hasLang = data.languages.length > 0;
  const H = hasLang ? 504 : 400;
  let s = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" fill="none" role="img" aria-label="Public GitHub activity: ${data.contributions} contributions in the last year, ${data.publicRepos} public repositories"><title>Public GitHub activity${data.sample ? ' (QA sample data)' : ''}</title>`;
  s += `<style>.col{animation:cx3-col .5s ease-out both}@keyframes cx3-col{from{opacity:0}to{opacity:1}}@media (prefers-reduced-motion: reduce){.col{animation:none}}</style>`;
  s += `<rect width="${W}" height="${H}" fill="${t.bg}"/><rect x=".5" y=".5" width="${W - 1}" height="${H - 1}" stroke="${t.line}"/>`;
  s += text('Public activity', { font: 'mono500', size: 14, x: L, y: 56, fill: t.blue, tracking: 0.02 });
  s += text(`/  Last 12 months${data.sample ? '  /  QA sample data' : ''}`, { font: 'mono400', size: 14, x: L + width('Public activity', 'mono500', 14, 0.02) + 14, y: 56, fill: t.muted, tracking: 0.02 });
  s += text(`Updated ${data.generatedAt}`, { font: 'mono400', size: 14, x: R, y: 56, fill: t.muted, anchor: 'end', tracking: 0.02 });

  // Stats row
  const stats = [
    ['Contributions', fmt(data.contributions)],
    ['Active days', fmt(data.activeDays)],
    ['Public repositories', fmt(data.publicRepos)],
    ['Stars earned', fmt(data.stars)],
    ['On GitHub since', String(data.since)],
  ];
  const colW = (R - L) / stats.length;
  stats.forEach(([k, v], i) => {
    const x = L + i * colW;
    if (i > 0) s += `<path d="M${x + 0.5} 86V150" stroke="${t.line}"/>`;
    const px = i === 0 ? x : x + 24;
    s += text(v, { font: 'sans600', size: 40, x: px, y: 126, fill: t.text, tracking: -0.02 });
    s += text(k, { font: 'mono400', size: 13, x: px, y: 150, fill: t.muted, tracking: 0.02 });
  });

  // Heatmap (columns = weeks, starting Sunday)
  const days = data.days;
  const first = new Date(days[0].date + 'T00:00:00Z');
  const pad = first.getUTCDay();
  const cells = [...Array(pad).fill(null), ...days];
  const weeks = Math.ceil(cells.length / 7);
  const gap = 4;
  const cell = Math.round((((R - L) - gap * (weeks - 1)) / weeks) * 100) / 100;
  const gridW = weeks * cell + (weeks - 1) * gap;
  const gx = L;
  const gy = 204;
  const nz = days.map((d) => d.count).filter((c) => c > 0).sort((a, b) => a - b);
  const q = (p) => nz.length ? nz[Math.min(nz.length - 1, Math.floor(p * nz.length))] : 0;
  const th = [q(0.25), q(0.5), q(0.75)];
  const level = (c) => (c <= 0 ? 0 : c <= th[0] ? 1 : c <= th[1] ? 2 : c <= th[2] ? 3 : 4);
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  let lastMonth = -1;
  for (let w = 0; w < weeks; w++) {
    let col = '';
    for (let d = 0; d < 7; d++) {
      const c = cells[w * 7 + d];
      if (!c) continue;
      const lv = level(c.count);
      const x = gx + w * (cell + gap), y = gy + d * (cell + gap);
      col += `<rect x="${x}" y="${y}" width="${cell}" height="${cell}" fill="${t.heat[lv]}"${lv === 0 ? ` stroke="${t.line}" stroke-width="1"` : ''}/>`;
      const m = new Date(c.date + 'T00:00:00Z');
      if (d === 0 || (w === 0 && d === pad)) {
        if (m.getUTCMonth() !== lastMonth && m.getUTCDate() <= 7) {
          s += text(months[m.getUTCMonth()], { font: 'mono400', size: 12, x, y: gy - 12, fill: t.muted, tracking: 0.02 });
          lastMonth = m.getUTCMonth();
        }
      }
    }
    s += `<g class="col" style="animation-delay:${(w * 0.018).toFixed(3)}s">${col}</g>`;
  }
  const gBottom = gy + 7 * (cell + gap) - gap;
  // Legend: LESS [] [] [] [] [] MORE, right-aligned on one baseline
  const moreW = width('More', 'mono400', 12, 0.02);
  const lx = R - moreW - 10 - 5 * 16 + 4;
  s += text('Less', { font: 'mono400', size: 12, x: lx - 10, y: gBottom + 32, fill: t.muted, anchor: 'end', tracking: 0.02 });
  t.heat.forEach((c, i) => { s += `<rect x="${lx + i * 16}" y="${gBottom + 22}" width="12" height="12" fill="${c}"${i === 0 ? ` stroke="${t.line}"` : ''}/>`; });
  s += text('More', { font: 'mono400', size: 12, x: R, y: gBottom + 32, fill: t.muted, anchor: 'end', tracking: 0.02 });
  s += text('Public repositories only', { font: 'mono400', size: 12, x: gx, y: gBottom + 32, fill: t.muted, tracking: 0.02 });

  // Languages
  if (hasLang) {
    const ly = gBottom + 84;
    s += text('Languages', { font: 'mono500', size: 13, x: L, y: ly, fill: t.muted, tracking: 0.02 });
    const barY = ly + 14, barW = R - L;
    const shades = [t.blue, t.heat[2], t.heat[1], t.muted, t.line];
    let bx = L;
    data.languages.forEach((lang, i) => {
      const w = Math.max(2, barW * lang.share - (i < data.languages.length - 1 ? 3 : 0));
      s += `<rect x="${bx.toFixed(1)}" y="${barY}" width="${w.toFixed(1)}" height="6" fill="${shades[i]}"/>`;
      bx += barW * lang.share;
    });
    let tx = L;
    data.languages.forEach((lang, i) => {
      const label = `${lang.name}  ${(lang.share * 100).toFixed(1)}%`;
      s += `<rect x="${tx}" y="${barY + 24}" width="8" height="8" fill="${shades[i]}"/>`;
      s += text(label, { font: 'sans500', size: 14, x: tx + 16, y: barY + 33, fill: t.text });
      tx += 16 + width(label, 'sans500', 14) + 36;
    });
  }
  return s + '</svg>\n';
}

// ------------------------------------------------------------------------------------ README
const START = '<!-- CX3:ACTIVITY:START -->';
const END = '<!-- CX3:ACTIVITY:END -->';
function readmeBlock(data) {
  const visible = data.publicRepos > 0 || data.contributions > 0;
  if (!visible) {
    return `${START}\n<!-- Hidden until public activity exists. Generated ${data.generatedAt} from public data only. -->\n${END}`;
  }
  return `${START}
<h3><code>04</code>&nbsp; Public activity</h3>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/generated/activity-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="./assets/generated/activity-light.svg">
  <img alt="Public GitHub activity: ${data.contributions} contributions across ${data.activeDays} active days in the last year, ${data.publicRepos} public repositories." src="./assets/generated/activity-dark.svg" width="100%">
</picture>

<sub>Built from public GitHub data only. Refreshed daily by <a href="./.github/workflows/activity.yml">a workflow</a>, committed only when something changes.</sub>
${END}`;
}

// ------------------------------------------------------------------------------------ main
const data = SAMPLE ? sampleData() : await collect();
const { days, generatedAt, ...stable } = data;
// Fingerprint = totals + non-zero days only, so the rolling date window alone never triggers a commit.
const activeDays = days.filter((d) => d.count > 0);
const fingerprint = createHash('sha256').update(JSON.stringify({ stable, activeDays })).digest('hex').slice(0, 16);
const jsonPath = resolve(outDir, 'activity.json');
// Skip rewriting when only the date changed, so the scheduled job never commits for nothing.
if (!SAMPLE && existsSync(jsonPath) && JSON.parse(readFileSync(jsonPath, 'utf8')).fingerprint === fingerprint) {
  console.log(`Public activity unchanged (${fingerprint}); nothing written.`);
  process.exit(0);
}
mkdirSync(outDir, { recursive: true });
for (const theme of ['dark', 'light']) writeFileSync(resolve(outDir, `activity-${theme}.svg`), render(data, theme));
writeFileSync(jsonPath, JSON.stringify({ generatedAt, fingerprint, ...stable, days: days.length }, null, 2) + '\n');
if (!SAMPLE) {
  const readmePath = resolve(repoRoot, 'README.md');
  const readme = readFileSync(readmePath, 'utf8');
  const a = readme.indexOf(START), b = readme.indexOf(END);
  if (a === -1 || b === -1) throw new Error('README activity markers not found');
  writeFileSync(readmePath, readme.slice(0, a) + readmeBlock(data) + readme.slice(b + END.length));
}
console.log(`Activity ${SAMPLE ? '(sample) ' : ''}-> ${outDir}: ${data.contributions} public contributions, ${data.publicRepos} public repos.`);
