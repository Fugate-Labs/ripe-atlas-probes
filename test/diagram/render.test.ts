import { ripeAtlas } from '../../config/probes';
import { duration, health, renderSvg, ProbeStatus, ProbeView } from '../../scripts/diagram/render';

const probes = ripeAtlas.probes as readonly ProbeView[];
const now = new Date('2026-12-26T12:00:00Z');
const [a, b] = probes.map((p) => String(p.probeId));
const statuses: Record<string, ProbeStatus> = {
  [a]: { name: 'Connected', since: '2026-12-25T10:00:00Z' },
  [b]: { name: 'Disconnected', since: '2026-12-26T11:30:00Z' },
  // c: missing = API unreadable
};
const svg = renderSvg({ probes, statuses, now, instanceTypes: ripeAtlas.instanceTypes, hosts: ['probes.example.com'] });

/** Minimal well-formedness check: every open tag closes, in order. */
function balanced(xml: string): boolean {
  const stack: string[] = [];
  const body = xml.replace(/<!--[\s\S]*?-->/g, '').replace(/<style>[\s\S]*?<\/style>/, '<style></style>');
  for (const m of body.matchAll(/<(\/?)([a-zA-Z][\w:-]*)[^>]*?(\/?)>/g)) {
    if (m[3]) continue;
    if (!m[1]) stack.push(m[2]);
    else if (stack.pop() !== m[2]) return false;
  }
  return stack.length === 0;
}

test('is well-formed SVG', () => {
  expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"')).toBe(true);
  expect(balanced(svg)).toBe(true);
});

test('loads nothing external and runs no script (GitHub image proxy)', () => {
  for (const bad of [/href="http/i, /xlink:href/i, /<script/i, /@import/i, /url\(\s*['"]?http/i, /<image/i, /<foreignObject/i, /\bon\w+="/i]) {
    expect(svg).not.toMatch(bad);
  }
});

test('one pin and label per probe in config', () => {
  for (const p of probes) expect(svg).toContain(`>${p.label}<`);
  expect(svg.match(/r="3" fill="#fff"/g)).toHaveLength(probes.length);
});

test('status maps to color and word', () => {
  expect(health(probes[0], statuses[a])).toBe('up');
  expect(health(probes[1], statuses[b])).toBe('down');
  expect(health(probes[2], undefined)).toBe('unknown');
  expect(health({ ...probes[0], probeId: null }, undefined)).toBe('pending');
  expect(svg).toContain('CONNECTED · 1d 2h');
  expect(svg).toContain('DISCONNECTED · 30m');
  expect(svg).toContain('NO DATA');
  expect(svg).toContain(`1/${probes.length} CONNECTED`);
});

test('reduced motion turns animation off', () => {
  expect(svg).toMatch(/prefers-reduced-motion:reduce\)\{[^}]*animation:none/);
});

test('duration', () => {
  expect(duration('2026-12-26T11:58:00Z', now)).toBe('2m');
  expect(duration('2026-12-26T09:15:00Z', now)).toBe('2h 45m');
  expect(duration(null, now)).toBe('');
  expect(duration('2027-01-01T00:00:00Z', now)).toBe('');
});
