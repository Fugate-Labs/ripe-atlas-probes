/**
 * Live architecture diagram for the README.
 *
 * Topology comes from config/probes.ts, so a probe added there shows up on the
 * next run. Status comes from the public RIPE Atlas API (no auth). The output
 * is one self-contained SVG: GitHub shows README images through its image
 * proxy as <img>, which runs no JavaScript and loads nothing external, so
 * everything (shapes, styles, animation) is inline and fonts are system stacks.
 *
 *   npx ts-node scripts/diagram/render.ts --out out/architecture.svg
 *   npx ts-node scripts/diagram/render.ts --fixture status.json --now 2026-12-26T00:00:00Z
 */
import * as fs from 'fs';
import * as path from 'path';
import { dashboard, ripeAtlas } from '../../config/probes';

export type Health = 'up' | 'down' | 'pending' | 'unknown';

/** What the RIPE API says about one probe (the fields we use). */
export interface ProbeStatus {
  name: string;
  since?: string | null;
}

export interface ProbeView {
  slug: string;
  region: string;
  label: string;
  probeId: number | null;
  ipv6Only: boolean;
  lat: number;
  lon: number;
}

export interface RenderInput {
  probes: readonly ProbeView[];
  /** Keyed by RIPE probe id. Missing = the API could not be read. */
  statuses: Record<string, ProbeStatus | undefined>;
  now: Date;
  instanceTypes: readonly string[];
  hosts: readonly string[];
}

export function health(p: ProbeView, s: ProbeStatus | undefined): Health {
  if (p.probeId == null) return 'pending';
  if (!s) return 'unknown';
  if (s.name === 'Connected') return 'up';
  if (s.name === 'Never Connected') return 'pending';
  return 'down'; // Disconnected, Abandoned
}

const COLOR: Record<Health, string> = {
  up: '#5ff4ff',
  down: '#ff5a5a',
  pending: '#ff9b2f',
  unknown: '#7f9cab',
};

const WORD: Record<Health, string> = {
  up: 'CONNECTED',
  down: 'DISCONNECTED',
  pending: 'PENDING',
  unknown: 'NO DATA',
};

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;')
  .replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function duration(fromIso: string | null | undefined, now: Date): string {
  if (!fromIso) return '';
  const ms = now.getTime() - Date.parse(fromIso);
  if (!Number.isFinite(ms) || ms < 0) return '';
  const m = Math.floor(ms / 60000);
  const d = Math.floor(m / 1440);
  const h = Math.floor((m % 1440) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m % 60}m`;
  return `${m}m`;
}

// Canvas and map frame. Equirectangular over the contiguous US is plenty for
// four to seventeen pins.
const W = 1280;
const H = 720;
const MAP = { x0: 60, x1: 800, y0: 150, y1: 560, lonW: -125, lonE: -66, latN: 49.5, latS: 24.5 };
const px = (lon: number) => MAP.x0 + ((lon - MAP.lonW) / (MAP.lonE - MAP.lonW)) * (MAP.x1 - MAP.x0);
const py = (lat: number) => MAP.y0 + ((MAP.latN - lat) / (MAP.latN - MAP.latS)) * (MAP.y1 - MAP.y0);

// Rough outline of the contiguous US (lon, lat): a backdrop, not a map.
const US: [number, number][] = [
  [-124.7, 48.4], [-124.0, 46.3], [-124.2, 43.0], [-124.4, 40.4], [-123.0, 38.0], [-122.4, 37.2],
  [-120.6, 34.6], [-118.5, 34.0], [-117.1, 32.5], [-114.7, 32.7], [-111.0, 31.3], [-108.2, 31.3],
  [-106.5, 31.8], [-104.5, 29.6], [-103.0, 29.0], [-101.4, 29.8], [-99.5, 27.5], [-97.4, 25.9],
  [-97.4, 27.8], [-94.8, 29.3], [-93.0, 29.7], [-90.0, 29.2], [-89.4, 30.3], [-87.5, 30.3],
  [-85.0, 29.7], [-83.0, 29.0], [-82.6, 27.5], [-81.8, 26.0], [-80.4, 25.2], [-80.0, 26.8],
  [-80.6, 28.4], [-81.4, 30.7], [-79.2, 33.2], [-77.9, 34.0], [-75.5, 35.3], [-76.0, 37.0],
  [-75.2, 38.6], [-74.0, 40.5], [-71.9, 41.3], [-70.0, 41.7], [-70.6, 42.6], [-70.0, 43.9],
  [-67.0, 44.8], [-67.8, 47.1], [-69.2, 47.4], [-71.5, 45.0], [-74.9, 45.0], [-76.4, 44.2],
  [-79.0, 43.3], [-79.0, 42.8], [-82.5, 41.7], [-83.5, 42.0], [-82.5, 45.3], [-84.6, 46.5],
  [-88.4, 48.3], [-89.6, 48.0], [-95.2, 49.0], [-123.3, 49.0], [-122.8, 48.3],
];

interface Box { x: number; y: number; w: number; h: number }
const overlaps = (a: Box, b: Box) =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/** Greedy label placement: first corner that stays on the map and clear of earlier labels. */
function placeLabels(points: { x: number; y: number }[], w: number, h: number): Box[] {
  const placed: Box[] = [];
  const pins: Box[] = points.map((p) => ({ x: p.x - 14, y: p.y - 14, w: 28, h: 28 }));
  for (const p of points) {
    const options: Box[] = [
      { x: p.x + 18, y: p.y - h - 10, w, h }, // NE
      { x: p.x + 18, y: p.y + 10, w, h }, // SE
      { x: p.x - w - 18, y: p.y - h - 10, w, h }, // NW
      { x: p.x - w - 18, y: p.y + 10, w, h }, // SW
    ];
    const fits = (b: Box) => b.x >= 30 && b.x + b.w <= 830 && b.y >= 110 && b.y + b.h <= 600
      && !placed.some((o) => overlaps(o, b)) && !pins.some((o) => overlaps(o, b));
    placed.push(options.find(fits) ?? options.find((b) => !placed.some((o) => overlaps(o, b))) ?? options[0]);
  }
  return placed;
}

// Service cards on the right; probes draw flows into their left edges.
const CARD = { x: 880, w: 360, h: 88 };
const CARDS = {
  ripe: { y: 140, title: 'RIPE ATLAS', lines: ['controllers · SSH over IPv6', 'measurements + results'] },
  s3: { y: 290, title: 'S3 · PROBE TELEMETRY', lines: ['probes/<slug>.json every 10 min', 'peers, traffic, uptime'] },
  cf: { y: 410, title: 'CLOUDFRONT', lines: ['OAC to the private bucket', 'TLS, IPv6, edge cache'] },
  web: { y: 530, title: 'DASHBOARD', lines: [] as string[] },
};

function card(key: keyof typeof CARDS, accent: string, lines: string[]): string {
  const c = CARDS[key];
  const body = lines.map((l, i) =>
    `<text x="${CARD.x + 20}" y="${c.y + 56 + i * 18}" class="sub">${esc(l)}</text>`).join('');
  return `<g>
  <rect x="${CARD.x}" y="${c.y}" width="${CARD.w}" height="${CARD.h}" rx="4" class="glass"/>
  <rect x="${CARD.x + 14}" y="${c.y}" width="44" height="2" fill="${accent}"/>
  <path d="M${CARD.x + CARD.w - 12} ${c.y + CARD.h} h12 v-12" fill="none" stroke="${accent}" stroke-opacity=".6"/>
  <text x="${CARD.x + 20}" y="${c.y + 32}" class="h2">${esc(c.title)}</text>${body}
</g>`;
}

export function renderSvg(input: RenderInput): string {
  const { probes, statuses, now } = input;
  const views = probes.map((p) => {
    const s = p.probeId == null ? undefined : statuses[String(p.probeId)];
    const h = health(p, s);
    return { p, s, h, x: px(p.lon), y: py(p.lat) };
  });
  const up = views.filter((v) => v.h === 'up').length;
  const allUp = up === views.length;
  const LW = 232;
  const LH = 74;
  const labels = placeLabels(views, LW, LH);

  const outline = `M${US.map(([lo, la]) => `${px(lo).toFixed(1)} ${py(la).toFixed(1)}`).join(' L')} Z`;

  const grid: string[] = [];
  for (let lon = -120; lon <= -70; lon += 10) {
    grid.push(`<line x1="${px(lon).toFixed(1)}" y1="${MAP.y0 - 20}" x2="${px(lon).toFixed(1)}" y2="${MAP.y1 + 20}"/>`);
  }
  for (let lat = 25; lat <= 50; lat += 5) {
    grid.push(`<line x1="${MAP.x0 - 20}" y1="${py(lat).toFixed(1)}" x2="${MAP.x1 + 20}" y2="${py(lat).toFixed(1)}"/>`);
  }

  // Flows: every probe to RIPE (cyan) and to S3 (orange). Down or pending
  // probes get a still, dim line: nothing is moving on it.
  const ripeIn = { x: CARD.x, y: CARDS.ripe.y + CARD.h / 2 };
  const s3In = { x: CARD.x, y: CARDS.s3.y + CARD.h / 2 };
  const curve = (x: number, y: number, t: { x: number; y: number }, i: number, n: number) => {
    const ty = t.y - 24 + (n > 1 ? (48 * i) / (n - 1) : 24);
    const mx = (x + t.x) / 2;
    return `M${x.toFixed(1)} ${y.toFixed(1)} C${mx.toFixed(1)} ${y.toFixed(1)} ${mx.toFixed(1)} ${ty.toFixed(1)} ${t.x} ${ty.toFixed(1)}`;
  };
  const order = [...views].sort((a, b) => a.y - b.y);
  const flows = order.map((v, i) => {
    const live = v.h === 'up';
    const cls = live ? 'flow' : 'still';
    const d = (i * 0.37).toFixed(2);
    const ripeStroke = live ? COLOR.up : COLOR[v.h];
    const s3Stroke = live ? COLOR.pending : COLOR[v.h];
    return `<path d="${curve(v.x, v.y, ripeIn, i, order.length)}" class="${cls}" stroke="${ripeStroke}" style="animation-delay:-${d}s"/>
<path d="${curve(v.x, v.y, s3In, i, order.length)}" class="${cls} slow" stroke="${s3Stroke}" style="animation-delay:-${d}s"/>`;
  }).join('\n');

  const pins = views.map((v, i) => {
    const c = COLOR[v.h];
    const pulse = v.h === 'up'
      ? `<circle cx="${v.x.toFixed(1)}" cy="${v.y.toFixed(1)}" r="8" fill="none" stroke="${c}" class="pulse" style="animation-delay:-${(i * 0.6).toFixed(1)}s"/>`
      : '';
    return `${pulse}<circle cx="${v.x.toFixed(1)}" cy="${v.y.toFixed(1)}" r="7" fill="${c}" filter="url(#glow)"/>
<circle cx="${v.x.toFixed(1)}" cy="${v.y.toFixed(1)}" r="3" fill="#fff"/>`;
  }).join('\n');

  const labelEls = views.map((v, i) => {
    const b = labels[i];
    const c = COLOR[v.h];
    const id = v.p.probeId == null ? 'not registered' : `#${v.p.probeId}`;
    const since = v.h === 'up' || v.h === 'down' ? duration(v.s?.since, now) : '';
    const state = since ? `${WORD[v.h]} · ${since}` : WORD[v.h];
    const stack = v.p.ipv6Only ? 'IPv6-only' : 'dual-stack';
    // Leader line from the pin to the nearest label corner.
    const lx = b.x > v.x ? b.x : b.x + b.w;
    const ly = b.y > v.y ? b.y : b.y + b.h;
    return `<line x1="${v.x.toFixed(1)}" y1="${v.y.toFixed(1)}" x2="${lx.toFixed(1)}" y2="${ly.toFixed(1)}" stroke="${c}" stroke-opacity=".45"/>
<g>
  <rect x="${b.x.toFixed(1)}" y="${b.y.toFixed(1)}" width="${b.w}" height="${b.h}" rx="3" class="glass"/>
  <rect x="${b.x.toFixed(1)}" y="${b.y.toFixed(1)}" width="3" height="${b.h}" fill="${c}"/>
  <text x="${(b.x + 14).toFixed(1)}" y="${(b.y + 21).toFixed(1)}" class="name">${esc(v.p.label)}</text>
  <text x="${(b.x + 14).toFixed(1)}" y="${(b.y + 40).toFixed(1)}" class="mono">${esc(`${id} · ${v.p.region}`)}</text>
  <text x="${(b.x + 14).toFixed(1)}" y="${(b.y + 60).toFixed(1)}" class="state" fill="${c}">${esc(state)}<tspan class="sub" dx="8">${esc(stack)}</tspan></text>
</g>`;
  }).join('\n');

  // S3 -> CloudFront -> dashboard spine.
  const sx = CARD.x + 40;
  const spine = [
    `<path d="M${sx} ${CARDS.s3.y + CARD.h} V${CARDS.cf.y}" class="flow" stroke="${COLOR.up}"/>`,
    `<path d="M${sx} ${CARDS.cf.y + CARD.h} V${CARDS.web.y}" class="flow" stroke="${COLOR.up}" style="animation-delay:-.5s"/>`,
  ].join('\n');

  const hosts = input.hosts.length ? input.hosts : ['probes'];
  const total = views.length;
  const pill = allUp ? COLOR.up : up === 0 ? COLOR.down : COLOR.pending;
  const stamp = now.toISOString().replace(/\.\d{3}Z$/, 'Z').replace('T', ' ').replace('Z', ' UTC');
  const types = input.instanceTypes.join(' → ');

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-labelledby="t d">
<title id="t">RIPE Atlas probe fleet: ${up} of ${total} connected</title>
<desc id="d">Live architecture of the Fugate Labs RIPE Atlas probes on AWS, generated ${esc(stamp)} from config/probes.ts and the RIPE Atlas API.</desc>
<defs>
  <filter id="glow" x="-200%" y="-200%" width="500%" height="500%"><feGaussianBlur stdDeviation="3" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter>
  <radialGradient id="bg" cx="35%" cy="45%" r="75%"><stop offset="0" stop-color="#06131d"/><stop offset="1" stop-color="#010307"/></radialGradient>
  <linearGradient id="land" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#5ff4ff" stop-opacity=".07"/><stop offset="1" stop-color="#5ff4ff" stop-opacity=".02"/></linearGradient>
</defs>
<style>
  text{font-family:Inter,-apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif;fill:#eaf8ff}
  .brand{font:800 26px/1 Orbitron,"Eurostile","Segoe UI",Helvetica,Arial,sans-serif;letter-spacing:.2em;fill:#fff}
  .brand tspan{fill:#ff9b2f}
  .tag{font-size:12px;letter-spacing:.18em;fill:#7f9cab}
  .h2{font:700 13px/1 Orbitron,"Segoe UI",Helvetica,Arial,sans-serif;letter-spacing:.16em;fill:#fff}
  .name{font-size:15px;font-weight:600;fill:#fff}
  .sub{font-size:12px;fill:#b4cdd8}
  .mono,.state{font:500 12px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
  .mono{fill:#b4cdd8}
  .state{font-weight:700;letter-spacing:.06em}
  .state .sub{font-family:Inter,-apple-system,"Segoe UI",Helvetica,Arial,sans-serif;font-weight:400;letter-spacing:0}
  .glass{fill:rgba(6,16,26,.88);stroke:rgba(130,220,255,.14)}
  .grid line{stroke:#5ff4ff;stroke-opacity:.05}
  .flow,.still{fill:none;stroke-width:1.6;stroke-linecap:round}
  .flow{stroke-dasharray:2 14;animation:flow 1.6s linear infinite}
  .flow.slow{stroke-dasharray:2 22;animation-duration:3.2s}
  .still{stroke-opacity:.35;stroke-dasharray:6 6}
  .pulse{transform-box:fill-box;transform-origin:center;animation:pulse 2.4s ease-out infinite}
  .scan{animation:scan 7s linear infinite}
  @keyframes flow{to{stroke-dashoffset:-48}}
  @keyframes pulse{from{transform:scale(1);opacity:.9}to{transform:scale(3.4);opacity:0}}
  @keyframes scan{from{transform:translateX(0)}to{transform:translateX(${MAP.x1 - MAP.x0 + 40}px)}}
  @media (prefers-reduced-motion:reduce){.flow,.pulse,.scan{animation:none}}
</style>
<rect width="${W}" height="${H}" fill="url(#bg)"/>

<text x="40" y="58" class="brand">RIPE ATLAS <tspan>//</tspan> FUGATE LABS</text>
<text x="42" y="82" class="tag">DEPARTMENT OF PACKET AFFAIRS · LIVE ARCHITECTURE</text>
<g>
  <rect x="${W - 300}" y="34" width="260" height="34" rx="17" class="glass"/>
  <circle cx="${W - 278}" cy="51" r="5" fill="${pill}" filter="url(#glow)"/>
  <text x="${W - 262}" y="56" class="state" fill="#fff">${up}/${total} CONNECTED</text>
  <text x="${W - 40}" y="90" class="sub" text-anchor="end">updated ${esc(stamp)}</text>
</g>

<g class="grid">${grid.join('')}</g>
<path d="${outline}" fill="url(#land)" stroke="#5ff4ff" stroke-opacity=".28" stroke-width="1.2" stroke-linejoin="round"/>
<rect x="${MAP.x0 - 20}" y="${MAP.y0 - 20}" width="2" height="${MAP.y1 - MAP.y0 + 40}" fill="#5ff4ff" fill-opacity=".12" class="scan"/>

${flows}
${spine}
${card('ripe', COLOR.up, CARDS.ripe.lines)}
${card('s3', COLOR.pending, CARDS.s3.lines)}
${card('cf', COLOR.up, CARDS.cf.lines)}
${card('web', COLOR.up, hosts.slice(0, 2))}
${pins}
${labelEls}

<g>
  <rect x="40" y="622" width="${W - 80}" height="70" rx="4" class="glass"/>
  <rect x="54" y="622" width="44" height="2" fill="${COLOR.pending}"/>
  <text x="60" y="646" class="h2">EACH REGION</text>
  <text x="60" y="666" class="sub">${esc(`One-node Auto Scaling group across every AZ · Spot first (${types}) · IPv6-only: no NAT, no public IPv4`)}</text>
  <text x="60" y="684" class="sub">Capacity Lambda every 5 min: On-Demand while Spot is gone, back to Spot when it returns</text>
</g>
</svg>
`;
}

/** Live status from the RIPE API. A probe that cannot be read is left out (renders as NO DATA). */
export async function fetchStatuses(ids: number[], timeoutMs = 10000): Promise<Record<string, ProbeStatus>> {
  const out: Record<string, ProbeStatus> = {};
  await Promise.all(ids.map(async (id) => {
    try {
      const r = await fetch(`https://atlas.ripe.net/api/v2/probes/${id}/`, {
        signal: AbortSignal.timeout(timeoutMs),
        headers: { accept: 'application/json', 'user-agent': 'fugate-labs-ripe-atlas-probes-diagram' },
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = await r.json() as { status?: { name?: string; since?: string | null } };
      if (j.status?.name) out[String(id)] = { name: j.status.name, since: j.status.since ?? null };
    } catch (e) {
      console.error(`probe ${id}: ${(e as Error).message}`);
    }
  }));
  return out;
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<void> {
  const out = arg('out') ?? 'out/architecture.svg';
  const fixture = arg('fixture');
  const now = arg('now') ? new Date(arg('now') as string) : new Date();
  const probes = ripeAtlas.probes as readonly ProbeView[];
  const ids = probes.map((p) => p.probeId).filter((x): x is number => x != null);
  const statuses = fixture
    ? JSON.parse(fs.readFileSync(fixture, 'utf8')) as Record<string, ProbeStatus>
    : await fetchStatuses(ids);
  // The vanity name under the org zone is account config (env.json), which
  // this job does not have; the public alias is in probes.ts.
  const hosts = [dashboard.externalAliases[0] ?? `${dashboard.host}.<your domain>`, 'live peers · traffic · uptime'];
  const svg = renderSvg({ probes, statuses, now, instanceTypes: ripeAtlas.instanceTypes, hosts });
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, svg);
  const up = probes.filter((p) => health(p, p.probeId == null ? undefined : statuses[String(p.probeId)]) === 'up').length;
  console.log(`${out}: ${svg.length} bytes, ${up}/${probes.length} connected`);
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
