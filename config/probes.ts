// What this project runs. Nothing here is account-specific: account ids,
// DNS zone, log buckets and tag values come from config/env.json (config/env.ts).

export const regions = ['us-east-1', 'us-east-2', 'us-west-1', 'us-west-2'] as const;
export type Region = (typeof regions)[number];

export const ripeAtlas = {
  // One probe per Region (RIPE allows 2 per IP and 4 per BGP prefix per
  // host; each Region announces its own prefixes). Every AZ: more Spot pools
  // to replace an interrupted node from. Each probe keeps its own identity in
  // its Region's SSM and is registered at atlas.ripe.net separately;
  // `probeId` stays null until then.
  // `lat`/`lon`: where the dashboard pins a station before RIPE knows it.
  probes: [
    // Every probe is IPv6-only: no public IPv4 ($3.65/mo list each), no
    // IPv4 measurements. ipv6Only: false gives one dual-stack probe again.
    { slug: 'use2', stackId: 'RipeAtlasProbe', region: 'us-east-2', ipv6Only: true,
      label: 'Ohio, US', probeId: 1019936 as number | null, lat: 40.10, lon: -83.11 },
    { slug: 'use1', stackId: 'RipeAtlasProbeUse1', region: 'us-east-1', ipv6Only: true,
      label: 'Virginia, US', probeId: 1020049 as number | null, lat: 39.04, lon: -77.49 },
    { slug: 'usw1', stackId: 'RipeAtlasProbeUsw1', region: 'us-west-1', ipv6Only: true,
      label: 'California, US', probeId: 1020050 as number | null, lat: 37.35, lon: -121.96 },
    { slug: 'usw2', stackId: 'RipeAtlasProbeUsw2', region: 'us-west-2', ipv6Only: true,
      label: 'Oregon, US', probeId: 1020051 as number | null, lat: 45.84, lon: -119.70 },
  ],
  // Cheapest first; the micros are fallback pools (0.5 vs 1 GiB RAM).
  instanceTypes: ['t3.nano', 't3a.nano', 't3.micro', 't3a.micro'],
  // Resolved at every launch (resolve:ssm), so replacements get the newest
  // AMI. Minimal: 2 GiB root snapshot, so a 4 GiB gp3 root fits.
  amiParameter: '/aws/service/ami-amazon-linux-latest/al2023-ami-minimal-kernel-default-x86_64',
  rootVolumeGiB: 4,
  // Nodes are replaced at this age: fresh AMI and probe package.
  maxInstanceLifetimeDays: 14,
  // probe-identity (SecureString) and probe-key-pub (String). The node
  // writes them on first boot; CloudFormation cannot create SecureStrings.
  ssmPrefix: '/measurements/ripe-atlas',
  // RIPE ships EL 8/9/10 packages, not AL2023. AL2023 matches EL9 (glibc 2.34, OpenSSL 3).
  elRelease: 'el9',
} as const;

// Public probe dashboard: S3 + CloudFront in the home Region. Each probe
// pushes probes/<slug>.json every 10 min. No IPs, instance types or zones.
export const dashboard = {
  bucketPrefix: 'fugate-probe-dashboard',
  // <host>.<dns.label>.<dns.domain>: the account's own subdomain of the org zone.
  host: 'probes',
  // Extra names outside that zone. Each is a SAN on the certificate and a
  // CloudFront alias; its ACM validation CNAME and its CNAME to the vanity
  // name are added by hand in that DNS (DNS only, not proxied).
  externalAliases: ['probes.fugate.dev'],
} as const;
