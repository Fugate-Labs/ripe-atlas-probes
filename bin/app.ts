#!/usr/bin/env node
import { App, Validations } from 'aws-cdk-lib';
import { AwsSolutionsChecks } from 'cdk-nag';
import { loadEnv } from '../config/env';
import { networkRegions } from '../config/network-regions';
import { dashboard as dash, ripeAtlas as ripe } from '../config/probes';
import { ProbeDashboardStack } from '../lib/measurements/probe-dashboard-stack';
import { RipeAtlasProbeStack } from '../lib/measurements/ripe-atlas-probe-stack';
import { tagKeys } from '../lib/tags';

export const app = new App();

// Account-specific values (config/env.json, never committed).
const env = loadEnv();
const tags = (component: string) => ({ [tagKeys.project]: env.tags.project, [tagKeys.component]: component });

// <host>.<label>.<domain>, in a zone of another account; the DNS role may
// change only this account's subdomain.
const zone = `${dash.host}.${env.dns.label}.${env.dns.domain}`;

const dashboardBucket = {
  name: `${dash.bucketPrefix}-${env.account}`,
  region: env.homeRegion,
};
new ProbeDashboardStack(app, 'ProbeDashboard', {
  env: { account: env.account, region: env.homeRegion },
  bucketName: dashboardBucket.name,
  domain: { name: zone, zoneId: env.dns.zoneId, dnsRoleArn: env.dns.roleArn },
  externalAliases: dash.externalAliases,
  stations: ripe.probes.map((p) => ({
    slug: p.slug, label: p.label, region: p.region, probe: p.probeId, lat: p.lat, lon: p.lon,
  })),
  description: 'RIPE Atlas probe dashboard: private S3 bucket behind CloudFront (OAC)',
  tags: tags('probe-dashboard'),
});

for (const probe of ripe.probes) {
  new RipeAtlasProbeStack(app, probe.stackId, {
    env: { account: env.account, region: probe.region },
    slug: probe.slug,
    probeId: probe.probeId,
    ipv6Only: probe.ipv6Only,
    azIds: networkRegions[probe.region].azIds,
    instanceTypes: ripe.instanceTypes,
    amiParameter: ripe.amiParameter,
    rootVolumeGiB: ripe.rootVolumeGiB,
    maxInstanceLifetimeDays: ripe.maxInstanceLifetimeDays,
    ssmPrefix: ripe.ssmPrefix,
    elRelease: ripe.elRelease,
    logBucketName: env.logBucketNames[probe.region],
    dashboardBucket,
    dns: { name: `${probe.slug}.${zone}`, zoneId: env.dns.zoneId, roleArn: env.dns.roleArn },
    resourceTags: env.tags,
    description: `RIPE Atlas software probe (${probe.ipv6Only ? 'IPv6-only' : 'dual-stack'}): single-node Spot ASG, identity kept in SSM`,
    tags: tags('ripe-atlas'),
  });
}

// cdk-nag AwsSolutions on every stack. Errors fail `cdk synth`, so a new
// finding blocks CI and deploy until it is fixed or acknowledged (with a
// reason) next to the construct it applies to.
Validations.of(app).addPlugins(new AwsSolutionsChecks(app));
