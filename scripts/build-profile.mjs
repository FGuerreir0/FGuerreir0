// Builds the animated, data-driven parts of the GitHub profile README.
// No dependencies. Needs Node 20+ and GITHUB_TOKEN (read-only is enough).
//
//   assets/banner-{light,dark}.svg      city: one building per public repo, lights = commits this month
//   assets/stats-{light,dark}.svg       downloads of the three tools, with 30-day sparklines
//   assets/terminal-<tool>-{light,dark}.svg  animated terminal demo per tool
//   data/history.json                   daily download totals (feeds the Agentville sparkline)
//   README.md                           the block between <!-- now:start --> and <!-- now:end -->

import { readFile, writeFile, mkdir } from 'node:fs/promises';

const USER = 'FGuerreir0';
const SKIP_REPOS = new Set(['FGuerreir0', '.github']);
const NPM = ['ghostimport', 'quantumsafe'];
const VSX = { ns: 'fguerreir0', name: 'agentville' };
const ROOT = new URL('../', import.meta.url);
const path = (p) => new URL(p, ROOT);

const THEMES = {
  dark: { bg: '#0E0E0C', panel: '#151513', line: '#2A2925', star: '#FAFAF8', far: '#181815', near: '#2C2B25', win: '#D9B45A', text: '#FAFAF8', sub: '#A8A69E', gold: '#D9B45A', red: '#E5484D', green: '#46A758' },
  light: { bg: '#FAFAF8', panel: '#F2F0EA', line: '#DEDBD2', star: '#B8913A', far: '#EFEDE7', near: '#D4D0C3', win: '#B8913A', text: '#0E0E0C', sub: '#5C5A54', gold: '#B8913A', red: '#CE2C31', green: '#2A7E3B' },
};
const SANS = `-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif`;
const MONO = `ui-monospace, SFMono-Regular, 'Cascadia Code', Consolas, Menlo, monospace`;

// ---------- helpers ----------
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const fmt = (n) => Math.round(n).toLocaleString('en-US');
const today = new Date().toISOString().slice(0, 10);
const daysAgo = (d) => new Date(Date.now() - d * 864e5).toISOString();

function rng(seed) {
  let h = 2166136261;
  for (const c of String(seed)) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return () => {
    h += 0x6d2b79f5;
    let t = h;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function getJSON(url, init) {
  const res = await fetch(url, init);
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return res.json();
}

// ---------- data ----------
async function repos() {
  const token = process.env.GITHUB_TOKEN;
  if (!token) throw new Error('GITHUB_TOKEN is not set');
  const query = `query($login:String!,$week:GitTimestamp!,$month:GitTimestamp!){
    user(login:$login){ repositories(first:100, ownerAffiliations:OWNER, privacy:PUBLIC, isFork:false){ nodes{
      name stargazerCount pushedAt
      defaultBranchRef{ target{ ... on Commit{
        all: history(first:0){ totalCount }
        week: history(first:0, since:$week){ totalCount }
        month: history(first:0, since:$month){ totalCount }
      } } }
    } } } }`;
  const data = await getJSON('https://api.github.com/graphql', {
    method: 'POST',
    headers: { Authorization: `bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables: { login: USER, week: daysAgo(7), month: daysAgo(30) } }),
  });
  if (data.errors) throw new Error(JSON.stringify(data.errors));
  return data.data.user.repositories.nodes
    .filter((r) => !SKIP_REPOS.has(r.name) && r.defaultBranchRef)
    .map((r) => ({
      name: r.name,
      stars: r.stargazerCount,
      pushedAt: r.pushedAt,
      commits: r.defaultBranchRef.target.all.totalCount,
      week: r.defaultBranchRef.target.week.totalCount,
      month: r.defaultBranchRef.target.month.totalCount,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

async function npmPackage(name) {
  const meta = await getJSON(`https://registry.npmjs.org/${name}`);
  const version = meta['dist-tags'].latest;
  // The downloads API serves at most 18 months per call: walk from creation to today.
  let total = 0;
  let start = new Date(meta.time.created);
  const end = new Date();
  while (start <= end) {
    const stop = new Date(Math.min(end, new Date(start.getTime() + 540 * 864e5)));
    const r = await getJSON(`https://api.npmjs.org/downloads/point/${start.toISOString().slice(0, 10)}:${stop.toISOString().slice(0, 10)}/${name}`);
    total += r.downloads;
    start = new Date(stop.getTime() + 864e5);
  }
  const range = await getJSON(`https://api.npmjs.org/downloads/range/last-month/${name}`);
  const daily = range.downloads.map((d) => d.downloads);
  return { name, version, released: meta.time[version], total, month: daily.reduce((a, b) => a + b, 0), daily, url: `https://www.npmjs.com/package/${name}` };
}

async function vsxExtension() {
  const vsx = await getJSON(`https://open-vsx.org/api/${VSX.ns}/${VSX.name}`);
  let market = 0;
  try {
    const q = await getJSON('https://marketplace.visualstudio.com/_apis/public/gallery/extensionquery', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json;api-version=3.0-preview.1' },
      body: JSON.stringify({ filters: [{ criteria: [{ filterType: 7, value: `${VSX.ns}.${VSX.name}` }] }], flags: 256 }),
    });
    const stats = q.results[0].extensions[0]?.statistics ?? [];
    market = stats.find((s) => s.statisticName === 'install')?.value ?? 0;
  } catch { /* the Marketplace count is a bonus; Open VSX alone is fine */ }
  return { name: 'agentville', version: vsx.version, released: vsx.timestamp, total: vsx.downloadCount + market, url: 'https://open-vsx.org/extension/fguerreir0/agentville' };
}

// ---------- banner: the city ----------
function banner(t, list, updated) {
  const W = 800, H = 220;
  const maxC = Math.max(...list.map((r) => r.commits), 1);
  const slot = W / list.length;

  // near layer: one building per repo, height from commits (log), lights from the last 30 days
  const near = [], nearWins = [];
  list.forEach((r, i) => {
    const rand = rng(r.name);
    const gap = 3 + Math.floor(rand() * 5);
    const x = Math.round(i * slot), w = Math.max(14, Math.round(slot - gap));
    const h = Math.round(22 + 70 * Math.log1p(r.commits) / Math.log1p(maxC));
    near.push(`<rect x="${x}" y="${H - h}" width="${w}" height="${h}"/>`);
    const lit = Math.min(0.85, 0.06 + 0.8 * Math.min(1, r.month / 25));
    const lights = rng(`${r.name}:${r.month}`);
    for (let wy = H - h + 8; wy < H - 10; wy += 10)
      for (let wx = x + 5; wx < x + w - 6; wx += 8)
        if (lights() < lit) nearWins.push(`<rect x="${wx}" y="${wy}" width="3" height="4"/>`);
  });

  // far layer: decorative, stable
  const far = [], farWins = [];
  const fr = rng('far');
  for (let x = 0; x < W;) {
    const w = Math.min(24 + Math.floor(fr() * 28), W - x), h = 40 + Math.floor(fr() * 56);
    far.push(`<rect x="${x}" y="${H - h}" width="${w}" height="${h}"/>`);
    for (let wy = H - h + 8; wy < H - 10; wy += 10)
      for (let wx = x + 5; wx < x + w - 6; wx += 8) if (fr() < 0.14) farWins.push(`<rect x="${wx}" y="${wy}" width="3" height="4"/>`);
    x += w + Math.floor(fr() * 5);
  }

  const sr = rng('stars');
  const stars = Array.from({ length: 70 }, () =>
    `<circle cx="${(sr() * W).toFixed(1)}" cy="${(8 + sr() * 120).toFixed(1)}" r="${[0.6, 0.8, 1.1][Math.floor(sr() * 3)]}" style="animation-delay:-${(sr() * 4).toFixed(1)}s"/>`).join('');

  const loop = (cls, inner) => `<g class="${cls}"><g>${inner}</g><g transform="translate(${W} 0)">${inner}</g></g>`;
  const tile = (b, w, fill) => `<g fill="${fill}">${b.join('')}</g><g class="win" fill="${t.win}">${w.join('')}</g>`;

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="Fábio Guerreiro, Full Stack Developer, Lisbon. A city where each building is one of my public repositories.">
<style>
@keyframes slide { from { transform: translateX(0) } to { transform: translateX(-${W}px) } }
@keyframes twinkle { 0%,100% { opacity: .25 } 50% { opacity: 1 } }
@keyframes glow { 0%,100% { opacity: .55 } 50% { opacity: 1 } }
.stars { animation: slide 160s linear infinite }
.stars circle { animation: twinkle 4s ease-in-out infinite }
.far { animation: slide 90s linear infinite }
.near { animation: slide 45s linear infinite }
.win { animation: glow 6s ease-in-out infinite }
@media (prefers-reduced-motion: reduce) { * { animation: none !important } }
</style>
<defs>
  <clipPath id="c"><rect width="${W}" height="${H}" rx="14"/></clipPath>
  <linearGradient id="g" x1="0" x2="1"><stop offset="0" stop-color="${t.gold}" stop-opacity="0"/><stop offset=".5" stop-color="${t.gold}"/><stop offset="1" stop-color="${t.gold}" stop-opacity="0"/></linearGradient>
</defs>
<g clip-path="url(#c)">
<rect width="${W}" height="${H}" fill="${t.bg}"/>
${loop('stars', stars).replace('<g class="stars">', `<g class="stars" fill="${t.star}">`)}
${loop('far', tile(far, farWins, t.far))}
${loop('near', tile(near, nearWins, t.near))}
<rect x="0" y="${H - 1.5}" width="${W}" height="1.5" fill="url(#g)"/>
</g>
<text x="400" y="78" text-anchor="middle" font-family="${SANS}" font-size="38" font-weight="700" fill="${t.text}">Fábio Guerreiro</text>
<rect x="312" y="94" width="176" height="1" fill="url(#g)"/>
<text x="400" y="120" text-anchor="middle" font-family="${SANS}" font-size="15" letter-spacing="2" fill="${t.sub}">FULL STACK DEVELOPER · LISBON</text>
<text x="786" y="22" text-anchor="end" font-family="${SANS}" font-size="10" fill="${t.sub}" opacity=".8">one building per repo · lit windows = commits this month · ${updated}</text>
</svg>`;
}

// ---------- stats card ----------
function sparkline(values, x, y, w, h, color) {
  if (!values || values.length < 2) return '';
  const max = Math.max(...values, 1);
  const pts = values.map((v, i) => `${(x + (i / (values.length - 1)) * w).toFixed(1)},${(y + h - (v / max) * h).toFixed(1)}`);
  return `<polyline points="${pts.join(' ')}" fill="none" stroke="${color}" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"/>`
    + `<polygon points="${x},${y + h} ${pts.join(' ')} ${x + w},${y + h}" fill="${color}" opacity=".12"/>`;
}

function stats(t, tools, updated) {
  const W = 800, H = 190;
  const sum = tools.reduce((a, b) => a + b.total, 0);
  const col = 800 / 3;
  const cells = tools.map((tool, i) => {
    const x = Math.round(i * col) + 28;
    const sub = tool.month != null ? `${fmt(tool.month)} in the last 30 days` : `v${tool.version} on Open VSX + Marketplace`;
    return `<g class="cell" style="animation-delay:${i * 0.15}s">
  <text x="${x}" y="82" font-family="${SANS}" font-size="13" font-weight="600" fill="${t.sub}" letter-spacing="1">${esc(tool.label.toUpperCase())}</text>
  <text x="${x}" y="116" font-family="${SANS}" font-size="30" font-weight="700" fill="${t.text}">${fmt(tool.total)}</text>
  <text x="${x}" y="136" font-family="${SANS}" font-size="12" fill="${t.sub}">${esc(sub)}</text>
  ${sparkline(tool.spark, x, 148, col - 60, 24, t.gold)}
</g>`;
  }).join('\n');
  const dividers = [1, 2].map((i) => `<rect x="${Math.round(i * col)}" y="66" width="1" height="106" fill="${t.line}"/>`).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${fmt(sum)} downloads across Agentville, ghostimport and quantumsafe">
<style>
@keyframes rise { from { opacity: 0; transform: translateY(6px) } to { opacity: 1; transform: none } }
.cell { animation: rise .8s ease-out both }
@media (prefers-reduced-motion: reduce) { * { animation: none !important } }
</style>
<rect x=".5" y=".5" width="${W - 1}" height="${H - 1}" rx="14" fill="${t.panel}" stroke="${t.line}"/>
<text x="28" y="42" font-family="${SANS}" font-size="20" font-weight="700" fill="${t.text}">${fmt(sum)} downloads <tspan fill="${t.sub}" font-weight="400">across three open tools</tspan></text>
<text x="772" y="42" text-anchor="end" font-family="${SANS}" font-size="11" fill="${t.sub}">updated ${updated}</text>
${dividers}
${cells}
</svg>`;
}

// ---------- animated terminal ----------
// lines: [kind, text, color?] kind 'cmd' is typed, 'out' appears at once.
function terminal(t, lines, label) {
  const W = 800, CH = 8.4, LH = 24, top = 62;
  const H = top + lines.length * LH + 22;
  const T = 14; // seconds per loop
  let at = 0.6;
  const timed = lines.map(([kind, text, color]) => {
    const dur = kind === 'cmd' ? Math.max(0.4, text.length * 0.06) : 0.05;
    const line = { kind, text, color, start: at, dur };
    at += dur + (kind === 'cmd' ? 0.5 : 0.25);
    return line;
  });
  const pct = (s) => ((s / T) * 100).toFixed(2);
  const css = [], body = [];
  timed.forEach((l, i) => {
    const y = top + i * LH;
    const prefix = l.kind === 'cmd' ? '$ ' : '';
    const full = prefix + l.text;
    const x = 28;
    const width = full.length * CH + 12;
    const steps = l.kind === 'cmd' ? l.text.length : 1;
    const x0 = x + prefix.length * CH;
    const cover = width - prefix.length * CH;
    css.push(`@keyframes r${i} { 0%, ${pct(l.start)}% { transform: translateX(0) } ${pct(l.start + l.dur)}%, 94% { transform: translateX(${cover.toFixed(1)}px) } 100% { transform: translateX(0) } }`);
    css.push(`.r${i} { animation: r${i} ${T}s steps(${steps}, end) infinite }`);
    css.push(`@keyframes p${i} { 0%, ${pct(l.start - 0.01)}% { opacity: 0 } ${pct(l.start)}%, 94% { opacity: 1 } 100% { opacity: 0 } }`);
    css.push(`.p${i} { animation: p${i} ${T}s step-end infinite }`);
    const txt = l.kind === 'cmd'
      ? `<tspan fill="${t.gold}">$ </tspan><tspan fill="${t.text}">${esc(l.text)}</tspan>`
      : `<tspan fill="${l.color ? t[l.color] : t.sub}">${esc(l.text)}</tspan>`;
    body.push(`<g class="p${i}"><text x="${x}" y="${y}" font-family="${MONO}" font-size="14" xml:space="preserve">${txt}</text>`
      + `<rect class="r${i}" x="${x0.toFixed(1)}" y="${y - 16}" width="${(cover + 4).toFixed(1)}" height="${LH}" fill="${t.panel}"/></g>`);
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(label)}">
<style>
${css.join('\n')}
@media (prefers-reduced-motion: reduce) { * { animation: none !important } [class^="r"] { display: none } }
</style>
<rect x=".5" y=".5" width="${W - 1}" height="${H - 1}" rx="12" fill="${t.panel}" stroke="${t.line}"/>
<circle cx="22" cy="20" r="5" fill="${t.line}"/><circle cx="40" cy="20" r="5" fill="${t.line}"/><circle cx="58" cy="20" r="5" fill="${t.line}"/>
<rect x="0" y="38" width="${W}" height="1" fill="${t.line}"/>
${body.join('\n')}
</svg>`;
}

const DEMOS = {
  ghostimport: {
    label: 'ghostimport catching a package that does not exist and a typo of axios',
    lines: [
      ['cmd', 'npx ghostimport'],
      ['out', ''],
      ['out', '  ✗ react-server-fetch   does not exist on npm', 'red'],
      ['out', '    ↳ unregistered: anyone could claim it with a malicious postinstall'],
      ['out', '  ✗ axois                high risk', 'red'],
      ['out', "    ↳ 1-2 characters from 'axios': likely a typo"],
    ],
  },
  quantumsafe: {
    label: 'quantumsafe finding an ECDH key exchange and recommending ML-KEM',
    lines: [
      ['cmd', 'npx quantumsafe'],
      ['out', ''],
      ['out', '  HIGH   key exchange: harvest now, decrypt later', 'red'],
      ['out', '  src/auth.ts:6   ECDH key exchange (crypto.createECDH)'],
      ['out', '    → move to ML-KEM-768, ideally the hybrid X25519MLKEM768', 'gold'],
    ],
  },
};

// ---------- the "Now" block ----------
function nowBlock(list, tools) {
  const ago = (iso) => {
    const d = Math.floor((Date.now() - new Date(iso)) / 864e5);
    return d <= 0 ? 'today' : d === 1 ? 'yesterday' : `${d} days ago`;
  };
  const release = [...tools].sort((a, b) => new Date(b.released) - new Date(a.released))[0];
  const busiest = [...list].sort((a, b) => b.week - a.week)[0];
  const lastPush = [...list].sort((a, b) => new Date(b.pushedAt) - new Date(a.pushedAt))[0];
  const link = (r) => `[${r}](https://github.com/${USER}/${r})`;
  const lines = [
    `- **Latest release:** [${release.label} ${release.version}](${release.url}), ${ago(release.released)}`,
    busiest && busiest.week > 0
      ? `- **Busiest repo this week:** ${link(busiest.name)}, ${busiest.week} commit${busiest.week === 1 ? '' : 's'}`
      : `- **This week:** quiet on the public repos`,
    `- **Last push:** ${link(lastPush.name)}, ${ago(lastPush.pushedAt)}`,
  ];
  return `<!-- now:start -->\n${lines.join('\n')}\n\n<sub>Updated daily by a GitHub Action.</sub>\n<!-- now:end -->`;
}

// ---------- main ----------
async function main() {
  const [list, vsx, ...npm] = await Promise.all([repos(), vsxExtension(), ...NPM.map(npmPackage)]);

  // keep a daily history of totals; it gives Agentville a sparkline once a few days exist
  await mkdir(path('data/'), { recursive: true });
  let history = {};
  try { history = JSON.parse(await readFile(path('data/history.json'), 'utf8')); } catch {}
  history[today] = { agentville: vsx.total, ...Object.fromEntries(npm.map((p) => [p.name, p.total])) };
  const days = Object.keys(history).sort().slice(-90);
  history = Object.fromEntries(days.map((d) => [d, history[d]]));
  await writeFile(path('data/history.json'), JSON.stringify(history, null, 2) + '\n');
  const vsxDaily = days.slice(-31).map((d) => history[d].agentville).map((v, i, a) => (i ? Math.max(0, v - a[i - 1]) : null)).slice(1);

  const tools = [
    { ...vsx, label: 'Agentville', spark: vsxDaily, month: vsxDaily.length >= 28 ? vsxDaily.reduce((a, b) => a + b, 0) : null },
    ...npm.map((p) => ({ ...p, label: p.name, spark: p.daily })),
  ];
  const updated = new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

  for (const [name, t] of Object.entries(THEMES)) {
    await writeFile(path(`assets/banner-${name}.svg`), banner(t, list, updated));
    await writeFile(path(`assets/stats-${name}.svg`), stats(t, tools, updated));
    for (const [tool, demo] of Object.entries(DEMOS))
      await writeFile(path(`assets/terminal-${tool}-${name}.svg`), terminal(t, demo.lines, demo.label));
  }

  const readme = await readFile(path('README.md'), 'utf8');
  const next = readme.replace(/<!-- now:start -->[\s\S]*?<!-- now:end -->/, nowBlock(list, tools));
  if (next !== readme) await writeFile(path('README.md'), next);

  console.log(`repos ${list.length} · downloads ${tools.map((x) => `${x.label} ${x.total}`).join(', ')}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
