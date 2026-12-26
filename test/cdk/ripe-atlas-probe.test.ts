import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import {
  ASG_NAME, CW_AGENT_PARAM, NODE_LOG_GROUP, RipeAtlasProbeStack, cloudWatchAgentConfig,
} from '../../lib/measurements/ripe-atlas-probe-stack';
import { ProbeDashboardStack } from '../../lib/measurements/probe-dashboard-stack';
import { FLOW_LOG_FORMAT } from '../../lib/network/fugate-vpc';
import { networkRegions } from '../../config/network-regions';
import { regions, ripeAtlas } from '../../config/probes';

const r = ripeAtlas;
const TAGS = { project: 'ripe-atlas-probes', environment: 'prod', owner: 'you@example.com' };
const DASH = { name: 'fugate-probe-dashboard-111111111111', region: 'us-east-1' };
type Probe = Omit<(typeof r.probes)[number], 'ipv6Only'> & { ipv6Only: boolean };
const synth = (probe: Probe) => Template.fromStack(
  new RipeAtlasProbeStack(new App(), 'T', {
    env: { account: '111111111111', region: probe.region },
    slug: probe.slug,
    probeId: probe.probeId,
    ipv6Only: probe.ipv6Only,
    azIds: networkRegions[probe.region].azIds,
    instanceTypes: r.instanceTypes,
    amiParameter: r.amiParameter,
    rootVolumeGiB: r.rootVolumeGiB,
    maxInstanceLifetimeDays: r.maxInstanceLifetimeDays,
    ssmPrefix: r.ssmPrefix,
    elRelease: r.elRelease,
    logBucketName: `example-vpc-logs-222222222222-${probe.region}`,
    resourceTags: TAGS,
    dashboardBucket: DASH,
    dns: { name: `${probe.slug}.probes.meas.aws.example.dev`, zoneId: 'ZTEST', roleArn: 'arn:aws:iam::999999999999:role/dns-delegated/dns-meas' },
  }),
);
const use2 = r.probes.find((p) => p.slug === 'use2')!;
// The stack still supports dual-stack; test it on use2's settings.
const dual: Probe = { ...use2, ipv6Only: false };
const v6: Probe = use2;
const t = synth(dual);
const t6 = synth(v6);

const one = (tpl: Template, type: string) => {
  const all = Object.values(tpl.findResources(type)) as any[];
  expect(all).toHaveLength(1);
  return all[0];
};
const asg = one(t, 'AWS::AutoScaling::AutoScalingGroup').Properties;
const lt = one(t, 'AWS::EC2::LaunchTemplate').Properties.LaunchTemplateData;
const lt6 = one(t6, 'AWS::EC2::LaunchTemplate').Properties.LaunchTemplateData;
const statements = (tpl: Template) => (Object.values(tpl.findResources('AWS::IAM::Policy')) as any[])
  .flatMap((p) => p.Properties.PolicyDocument.Statement);

test('config: one probe per org Region, all IPv6-only', () => {
  expect(r.probes.map((p) => p.region).sort()).toEqual([...regions].sort());
  expect(r.probes.filter((p) => !p.ipv6Only)).toEqual([]);
  expect(new Set(r.probes.map((p) => p.slug)).size).toBe(r.probes.length);
  // use2 keeps its stack id and RIPE probe id.
  expect(use2).toMatchObject({ stackId: 'RipeAtlasProbe', probeId: 1019936 });
});

test('single node, 100% Spot over every pool and AZ', () => {
  expect(asg.AutoScalingGroupName).toBe(ASG_NAME);
  expect([asg.MinSize, asg.MaxSize]).toEqual(['1', '1']);
  const dist = asg.MixedInstancesPolicy.InstancesDistribution;
  expect(dist.OnDemandBaseCapacity).toBe(0);
  expect(dist.OnDemandPercentageAboveBaseCapacity).toBe(0);
  expect(dist.SpotAllocationStrategy).toBe('price-capacity-optimized');
  expect(asg.MixedInstancesPolicy.LaunchTemplate.Overrides.map((o: any) => o.InstanceType)).toEqual([...r.instanceTypes]);
  expect(asg.VPCZoneIdentifier).toHaveLength(networkRegions[dual.region].azIds.length);
});

test('never two nodes with one probe identity', () => {
  expect(asg.CapacityRebalance).toBe(false);
  expect(asg.InstanceMaintenancePolicy).toEqual({ MinHealthyPercentage: 0, MaxHealthyPercentage: 100 });
  const rolling = one(t, 'AWS::AutoScaling::AutoScalingGroup').UpdatePolicy.AutoScalingRollingUpdate;
  expect(rolling.MinInstancesInService).toBe(0);
  expect(rolling.MaxBatchSize).toBe(1);
});

test('recovers: terminate on shutdown, lifetime refresh, newest minimal AMI at launch', () => {
  expect(lt.InstanceInitiatedShutdownBehavior).toBe('terminate');
  expect(asg.MaxInstanceLifetime).toBe(r.maxInstanceLifetimeDays * 86400);
  expect(asg.HealthCheckType).toBe('EC2');
  expect(lt.ImageId).toBe(`resolve:ssm:${r.amiParameter}`);
  expect(r.amiParameter).toContain('al2023-ami-minimal');
});

test('launch template: IMDSv2 hop 1, 4 GiB gp3, resource-name hostname, prod tags (#113, #114, #116)', () => {
  expect(lt.CreditSpecification).toEqual({ CpuCredits: 'standard' });
  expect(lt.MetadataOptions).toMatchObject({ HttpTokens: 'required', HttpPutResponseHopLimit: 1, HttpProtocolIpv6: 'enabled' });
  expect(lt.BlockDeviceMappings[0].Ebs).toMatchObject({ Encrypted: true, VolumeType: 'gp3', VolumeSize: 4, DeleteOnTermination: true });
  expect(lt.PrivateDnsNameOptions).toEqual({
    HostnameType: 'resource-name', EnableResourceNameDnsARecord: true, EnableResourceNameDnsAAAARecord: true,
  });
  expect(lt6.PrivateDnsNameOptions).toEqual({
    HostnameType: 'resource-name', EnableResourceNameDnsARecord: false, EnableResourceNameDnsAAAARecord: true,
  });
  // require-resource-tags SCP denies RunInstances without these exact keys.
  for (const spec of lt.TagSpecifications) {
    const tags = Object.fromEntries(spec.Tags.map((x: any) => [x.Key, x.Value]));
    expect(tags).toMatchObject({ Environment: 'prod', Project: 'ripe-atlas-probes' });
  }
});

test('dual-stack: public subnet with a public IPv4; IPv6-only: native subnet, no IPv4', () => {
  expect(lt.NetworkInterfaces[0]).toMatchObject({ AssociatePublicIpAddress: true, DeviceIndex: 0 });
  expect(lt6.NetworkInterfaces).toBeUndefined();
  const subnets6 = Object.values(t6.findResources('AWS::EC2::Subnet')) as any[];
  const native = subnets6.filter((s) => s.Properties.Ipv6Native);
  expect(native).toHaveLength(networkRegions[v6.region].azIds.length);
  for (const s of native) expect(s.Properties.CidrBlock).toBeUndefined();
  const asg6 = one(t6, 'AWS::AutoScaling::AutoScalingGroup').Properties;
  const nativeIds = Object.entries(t6.findResources('AWS::EC2::Subnet'))
    .filter(([, s]: any) => s.Properties.Ipv6Native).map(([id]) => id).sort();
  expect(asg6.VPCZoneIdentifier.map((x: any) => x.Ref).sort()).toEqual(nativeIds);
});

test('network: FugateVpc standard, no NAT, no ingress, flow logs to Log Archive (#117)', () => {
  for (const tpl of [t, t6]) {
    tpl.resourceCountIs('AWS::EC2::NatGateway', 0);
    tpl.resourceCountIs('AWS::EC2::SecurityGroupIngress', 0);
    tpl.hasResourceProperties('AWS::EC2::FlowLog', {
      TrafficType: 'ALL', MaxAggregationInterval: 600, LogDestinationType: 's3', LogFormat: FLOW_LOG_FORMAT,
    });
    // No DNS Firewall: a probe must see DNS as the internet does.
    tpl.resourceCountIs('AWS::Route53Resolver::FirewallRuleGroupAssociation', 0);
    const groups = Object.values(tpl.findResources('AWS::Logs::LogGroup')) as any[];
    for (const g of groups) expect(g.Properties.RetentionInDays).toBeUndefined(); // org default
    expect(groups.map((g) => g.Properties.LogGroupName)).not.toContain('/lab/ripe-atlas/vpc-flow');
  }
  const sg = Object.values(t.findResources('AWS::EC2::SecurityGroup')) as any[];
  for (const g of sg) expect(g.Properties.SecurityGroupIngress).toBeUndefined();
});

test('node role: SSM only on its own path, metrics in CWAgent, push only its own file', () => {
  const stmts = statements(t);
  const id = stmts.find((s) => s.Sid === 'ProbeIdentity');
  expect(id.Action).toEqual(['ssm:GetParameter', 'ssm:PutParameter']);
  expect(JSON.stringify(id.Resource)).toContain(`parameter${r.ssmPrefix}/*`);
  expect(JSON.stringify(stmts)).not.toMatch(/ssm:DeleteParameter|ssm:\*|s3:\*|"s3:DeleteObject"/);
  expect(stmts.find((s) => s.Sid === 'AgentMetrics').Condition)
    .toEqual({ StringEquals: { 'cloudwatch:namespace': 'CWAgent' } });
  expect(stmts.find((s) => s.Sid === 'DashboardPush')).toMatchObject({
    Action: 's3:PutObject', Resource: `arn:aws:s3:::${DASH.name}/probes/${dual.slug}.json`,
  });
});

test('CloudWatch agent: 2 metrics per probe, no host dimension, fits the free tier (#115)', () => {
  t.hasResourceProperties('AWS::SSM::Parameter', { Name: CW_AGENT_PARAM, Type: 'String' });
  const c = cloudWatchAgentConfig('us-west-2', true);
  expect(c.agent).toMatchObject({ omit_hostname: true, metrics_collection_interval: 300, use_dualstack_endpoint: true });
  expect(cloudWatchAgentConfig('us-east-2', false).agent).not.toHaveProperty('use_dualstack_endpoint');
  const m = c.metrics.metrics_collected;
  const perProbe = m.mem.measurement.length + m.disk.measurement.length * m.disk.resources.length;
  expect(perProbe * r.probes.length).toBeLessThanOrEqual(10);
  for (const f of c.logs.logs_collected.files.collect_list) expect(f.log_group_name).toBe(NODE_LOG_GROUP);
});

test('capacity fallback: 5-minute schedule and launch-failure trigger, scoped permissions', () => {
  const fn = one(t, 'AWS::Lambda::Function').Properties;
  expect(fn.FunctionName).toBe('ripe-atlas-capacity');
  expect(fn.Environment.Variables).toMatchObject({ ASG_NAME, INSTANCE_TYPES: r.instanceTypes.join(',') });
  const rules = Object.values(t.findResources('AWS::Events::Rule')) as any[];
  expect(rules.map((x) => x.Properties.ScheduleExpression).filter(Boolean)).toEqual(['rate(5 minutes)']);
  expect(rules.find((x) => x.Properties.EventPattern)?.Properties.EventPattern).toEqual({
    source: ['aws.autoscaling'],
    'detail-type': ['EC2 Instance Launch Unsuccessful'],
    detail: { AutoScalingGroupName: [ASG_NAME] },
  });
  const stmts = statements(t);
  const sw = stmts.find((s) => s.Sid === 'SwitchMode');
  expect(JSON.stringify(sw.Resource)).toContain(`autoScalingGroupName/${ASG_NAME}`);
  const use = stmts.find((s) => s.Sid === 'UseLaunchTemplate');
  expect(use.Condition.ArnLike['ec2:LaunchTemplate']).toBeDefined();
  expect(use.Action).toBe('ec2:RunInstances');
  const tag = stmts.find((s) => s.Sid === 'TagOnLaunch');
  expect(tag.Action).toBe('ec2:CreateTags');
  expect(tag.Condition).toEqual({ StringEquals: { 'ec2:CreateAction': 'RunInstances' } });
  const ami = stmts.find((s) => s.Sid === 'ReadAmiParameter');
  expect(JSON.stringify(ami.Resource)).toContain(`::parameter${r.amiParameter}`);
  const pass = stmts.find((s) => s.Sid === 'PassNodeRole');
  expect(pass.Condition).toEqual({ StringEquals: { 'iam:PassedToService': 'ec2.amazonaws.com' } });
});

test('user data: every placeholder filled, pinned repo hash, valid bash', () => {
  for (const [data, probe] of [[lt, dual], [lt6, v6]] as const) {
    const raw = data.UserData['Fn::Base64'];
    // Any token (e.g. an asset bucket) becomes a placeholder for the syntax check.
    const script: string = typeof raw === 'string' ? raw
      : raw['Fn::Join'][1].map((p: any) => (typeof p === 'string' ? p : 'TOKEN')).join(raw['Fn::Join'][0]);
    expect(script).toMatch(/AGENT_S3_URL='s3:\/\/cdk-hnb659fds-assets-/);
    expect(script).not.toMatch(/__[A-Z0-9_]+__/);
    expect(script).toContain(`SSM_PREFIX='${r.ssmPrefix}'`);
    expect(script).toContain(`IPV6_ONLY='${probe.ipv6Only ? 'yes' : 'no'}'`);
    expect(script).toContain(`DASH_SLUG='${probe.slug}'`);
    expect(script).toContain(`DASH_BUCKET='${DASH.name}'`);
    expect(script).toContain(`DNS_NAME='${probe.slug}.probes.meas.aws.example.dev'`);
    expect(script.indexOf('probe started')).toBeLessThan(script.indexOf('update_dns()'));
    expect(script).toMatch(/REPO_SHA256='[0-9a-f]{64}'/);
    // Never mint a new identity on an error other than "not found".
    expect(script).toContain('grep -q ParameterNotFound');
    expect(script).toMatch(/^set -Eeuo pipefail/m);
    // Minimal AMI: the CLI and agents are installed before anything uses them.
    expect(script.indexOf('install awscli-2 amazon-ssm-agent')).toBeLessThan(script.indexOf('aws ssm get-parameter'));
    // Extras run after the probe starts, outside the power-off trap.
    expect(script.indexOf('probe started')).toBeLessThan(script.indexOf("trap - ERR"));
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ud-')), 'ud.sh');
    fs.writeFileSync(f, script);
    execFileSync('bash', ['-n', f]);
  }
});

test('probe upgrades run weekly from State Manager, never at launch', () => {
  const a = one(t, 'AWS::SSM::Association').Properties;
  expect(a.Name).toBe('AWS-RunShellScript');
  expect(a.Targets).toEqual([{ Key: 'tag:aws:autoscaling:groupName', Values: [ASG_NAME] }]);
  expect(a.ApplyOnlyAtCronInterval).toBe(true);
  expect(a.Parameters.commands.join(' ')).toContain('ripe-atlas-probe');
});

describe('dashboard', () => {
  const d = Template.fromStack(new ProbeDashboardStack(new App(), 'D', {
    env: { account: '111111111111', region: 'us-east-1' },
    bucketName: DASH.name,
    domain: { name: 'probes.meas.aws.example.dev', zoneId: 'ZTEST', dnsRoleArn: 'arn:aws:iam::999999999999:role/dns-delegated/dns-meas' },
    externalAliases: ['probes.example.dev'],
    stations: r.probes.map((p) => ({ slug: p.slug, label: p.label, region: p.region, probe: p.probeId, lat: p.lat, lon: p.lon })),
  }));

  test('private bucket, CloudFront through OAC only, TLS only', () => {
    d.hasResourceProperties('AWS::S3::Bucket', {
      BucketName: DASH.name,
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true,
      },
      OwnershipControls: { Rules: [{ ObjectOwnership: 'BucketOwnerEnforced' }] },
    });
    d.resourceCountIs('AWS::CloudFront::OriginAccessControl', 1);
    d.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: { DefaultCacheBehavior: { ViewerProtocolPolicy: 'redirect-to-https' }, IPV6Enabled: true },
    });
    const policies = JSON.stringify(d.findResources('AWS::S3::BucketPolicy'));
    expect(policies).toContain('aws:SecureTransport');
    expect(policies).toContain('cloudfront.amazonaws.com');
  });

  test('vanity name: TLS 1.2 cert, aliases written through the subdomain-only role', () => {
    d.hasResourceProperties('AWS::CertificateManager::Certificate', { DomainName: 'probes.meas.aws.example.dev' });
    d.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: { ViewerCertificate: { MinimumProtocolVersion: 'TLSv1.2_2021' } },
    });
    const assumes = (Object.values(d.findResources('AWS::IAM::Policy')) as any[])
      .flatMap((p) => p.Properties.PolicyDocument.Statement).filter((s) => s.Action === 'sts:AssumeRole');
    expect(assumes.length).toBeGreaterThanOrEqual(2);
    for (const s of assumes) expect(s.Resource).toBe('arn:aws:iam::999999999999:role/dns-delegated/dns-meas');
    expect(JSON.stringify(d.findResources('Custom::AWS'))).toContain('Z2FDTNDATAQYW2');
  });

  test('external alias: a SAN on the cert and a CloudFront alias', () => {
    d.hasResourceProperties('AWS::CertificateManager::Certificate', {
      DomainName: 'probes.meas.aws.example.dev', SubjectAlternativeNames: ['probes.example.dev'],
    });
    d.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: { Aliases: ['probes.meas.aws.example.dev', 'probes.example.dev'] },
    });
  });

  test('deploy keeps the probe files and lists every station', () => {
    const dep = Object.values(d.findResources('Custom::CDKBucketDeployment')) as any[];
    expect(dep).toHaveLength(1);
    expect(dep[0].Properties.Prune).toBe(false);
    expect(JSON.stringify(dep[0].Properties)).toContain('stations.json');
  });
});

test('agent and page never publish how the node is run', () => {
  const dir = path.join(__dirname, '..', '..', 'lib', 'measurements', 'probe-dashboard');
  const py = fs.readFileSync(path.join(dir, 'agent', 'probedash.py'), 'utf8');
  expect(py).not.toMatch(/instance-type|instance-life-cycle|availability-zone|public-ipv4|local-ipv4/);
  const html = fs.readFileSync(path.join(dir, 'site', 'index.html'), 'utf8');
  expect(html).toContain('stations.json');
  expect(html).not.toMatch(/t3\.nano|spot/i);
});
