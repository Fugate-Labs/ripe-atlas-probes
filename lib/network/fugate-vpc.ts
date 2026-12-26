// Vendored from fugate-labs-aws lib/network/fugate-vpc.ts @ a9e16a0 (private). Keep in sync.
import { Aws, CfnCondition, CfnResource, Fn, Tags } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as nfw from 'aws-cdk-lib/aws-networkfirewall';
import * as r53r from 'aws-cdk-lib/aws-route53resolver';
import { Construct } from 'constructs';
import { ack } from '../nag';

/**
 * One AZ the VPC spans, by AZ ID (use1-az1), which is the same in every
 * account. `condition` makes every resource in that AZ optional, so one
 * template can fit Regions with different AZ counts (the default-VPC StackSet).
 */
export interface AzSlot {
  readonly azId: string;
  readonly condition?: CfnCondition;
}

/** AWS-managed DNS Firewall lists the VPC blocks, by name. IDs differ per Region: config/network-regions.ts. */
export const DNS_FIREWALL_LISTS = [
  'AWSManagedDomainsAggregateThreatList',
  'AWSManagedDomainsAmazonGuardDutyThreatList',
  'AWSManagedDomainsMalwareDomainList',
  'AWSManagedDomainsBotnetCommandandControl',
] as const;
/** List name -> list ID for the VPC's Region, e.g. networkRegions['us-east-1'].dnsFirewallLists. */
export type DnsFirewallLists = Record<string, string>;

export interface FugateVpcProps {
  /** Name prefix for every resource (Name tags, log configs, firewall). */
  readonly name: string;
  /**
   * Primary IPv4 range, a /16; subnets are carved from it (docs/network.md).
   * Default: 10.200.0.0/16, the same in every VPC, since nothing routes between them.
   */
  readonly ipv4Cidr?: string;
  /** AZs to span, at most 6. Use every AZ in the Region unless there is a reason not to. */
  readonly azs: AzSlot[];
  /** Tags on every resource. The org tag policy expects Environment, Project, Owner. */
  readonly tags: Record<string, string>;
  /**
   * Log bucket for flow, query and firewall logs (Log Archive:
   * fugate-labs-vpc-logs-<account>-<region>). Required if any log is on.
   */
  readonly logBucketName?: string;

  // ---- Free, on by default ----------------------------------------------------
  /** VPC flow log, all traffic, to S3. Default: true. S3 storage only. */
  readonly flowLogs?: boolean;
  /** Route 53 Resolver query logging to S3. Default: true. S3 storage only. */
  readonly queryLogs?: boolean;
  /** Block the AWS-managed threat domain lists. Off when not given. $0.60/M queries. */
  readonly dnsFirewallLists?: DnsFirewallLists;

  // ---- Off by default ---------------------------------------------------------
  /** DNS Firewall Advanced: DGA + DNS tunneling. ~$117/mo per VPC (association) plus queries. */
  readonly dnsThreatProtection?: boolean;
  /** Isolated data tier: no internet route, S3/DynamoDB gateway endpoints only. $0. */
  readonly dataTier?: boolean;
  /** 100.64.0.0/16 secondary range + pod subnets, for IPv4 EKS custom networking. $0. */
  readonly pods?: boolean;
  /** IPv6-only subnets (DNS64 + NAT64 when `nat` is on). $0. */
  readonly v6OnlyTier?: boolean;
  /** Small subnets reserved for a future TGW / Cloud WAN attachment. No TGW made. $0. */
  readonly tgwReady?: boolean;
  /**
   * IPv4 internet egress (and NAT64) for private subnets. A regional NAT
   * gateway, or one zonal NAT per AZ when `firewall` is on (CloudFormation
   * cannot reach a regional NAT's own route table for the firewall return
   * routes). ~$33/mo per AZ plus $0.045/GB.
   */
  readonly nat?: boolean;
  /** Interface endpoints (service suffixes like 'ssm', 'ecr.api'). ~$7.30/mo per AZ each. */
  readonly endpoints?: string[];
  /**
   * AWS Network Firewall on all internet traffic, one firewall per AZ.
   * Needs `nat`. IPv6 then leaves through the IGW instead of the egress-only
   * IGW: an EIGW cannot take an edge route table, so return traffic would
   * skip the firewall. ~$288/mo per AZ plus $0.065/GB.
   */
  readonly firewall?: boolean;
  /** AZs Network Firewall does not support; they use the previous slot's firewall. */
  readonly firewallUnsupportedAzIds?: string[];
}

const TIERS = { public: 0, private: 1, data: 2, endpoints: 3, firewall: 4, tgw: 5, pods: 6, v6only: 7 } as const;
type Tier = keyof typeof TIERS;

/** Services whose interface endpoints have no IPv6 support. */
const IPV4_ONLY_ENDPOINTS = new Set(['ec2']);

const MANAGED_THREAT_GROUPS = [
  'ThreatSignaturesMalwareStrictOrder',
  'ThreatSignaturesBotnetStrictOrder',
  'ThreatSignaturesBotnetWebStrictOrder',
  'ThreatSignaturesMalwareWebStrictOrder',
  'ThreatSignaturesMalwareCoinminingStrictOrder',
  'ThreatSignaturesExploitsStrictOrder',
  'ThreatSignaturesPhishingStrictOrder',
  'ThreatSignaturesIOCStrictOrder',
  'ThreatSignaturesEmergingEventsStrictOrder',
  'MalwareDomainsStrictOrder',
  'BotNetCommandAndControlDomainsStrictOrder',
];

/** Flow-log record: every v2-v10 field, so ECS/EKS/encryption fields are there when needed. */
export const FLOW_LOG_FORMAT = [
  'interface-id', 'srcaddr', 'dstaddr', 'srcport', 'dstport', 'protocol', 'packets', 'bytes', 'start', 'end',
  'action', 'log-status', 'vpc-id', 'subnet-id', 'instance-id', 'tcp-flags', 'type', 'pkt-srcaddr', 'pkt-dstaddr',
  'region', 'az-id', 'sublocation-type', 'sublocation-id', 'pkt-src-aws-service', 'pkt-dst-aws-service',
  'flow-direction', 'traffic-path', 'ecs-cluster-name', 'ecs-cluster-arn', 'ecs-container-instance-id',
  'ecs-container-instance-arn', 'ecs-service-name', 'ecs-task-definition-arn', 'ecs-task-id', 'ecs-task-arn',
  'ecs-container-id', 'ecs-second-container-id', 'reject-reason', 'resource-id', 'encryption-status',
  'interface-type', 'next-hop-interface-id', 'next-hop-subnet-id', 'next-hop-az-id', 'next-hop-vpc-id',
  'next-hop-interface-type', 'eks-cluster-arn', 'eks-pod-uid', 'eks-pod-namespace',
].map((f) => `\${${f}}`).join(' ');

export const PODS_CIDR = '100.64.0.0/16';
export const DEFAULT_IPV4_CIDR = '10.200.0.0/16';

/**
 * The Fugate Labs gold-standard VPC. Defaults are free and IPv6-native:
 * dual-stack public + private subnets in every AZ, IPv6 egress through an
 * egress-only IGW, S3/DynamoDB gateway endpoints, flow logs, query logs and
 * DNS Firewall. Everything that costs money is a flag, off by default.
 * Pure CloudFormation (no Lambdas or assets), so it also runs in StackSets.
 * Layout, routing and costs: docs/network.md.
 */
export class FugateVpc extends Construct {
  readonly vpc: ec2.CfnVPC;
  readonly vpcId: string;
  /** Subnet IDs per tier, one per AZ slot (tokens; conditional slots may not exist). */
  readonly subnets: Partial<Record<Tier, string[]>> = {};
  readonly ipv6Cidr: string;

  private readonly props: FugateVpcProps;
  private readonly octets: string;

  constructor(scope: Construct, id: string, props: FugateVpcProps) {
    super(scope, id);
    props = { ...props, ipv4Cidr: props.ipv4Cidr ?? DEFAULT_IPV4_CIDR };
    this.props = props;
    validate(props);
    this.octets = props.ipv4Cidr!.split('.').slice(0, 2).join('.');
    const n = props.name;
    const logsOn = (props.flowLogs ?? true) || (props.queryLogs ?? true) || !!props.firewall;
    const bucketArn = props.logBucketName ? `arn:aws:s3:::${props.logBucketName}` : undefined;
    if (logsOn && !bucketArn) throw new Error('FugateVpc: logBucketName is required when flow, query or firewall logs are on');

    // ---- VPC + ranges -----------------------------------------------------------
    this.vpc = new ec2.CfnVPC(this, 'Vpc', {
      cidrBlock: props.ipv4Cidr!,
      enableDnsSupport: true,
      enableDnsHostnames: true,
      tags: [{ key: 'Name', value: n }],
    });
    this.vpcId = this.vpc.ref;
    const v6 = new ec2.CfnVPCCidrBlock(this, 'Ipv6', { vpcId: this.vpcId, amazonProvidedIpv6CidrBlock: true });
    this.ipv6Cidr = Fn.select(0, this.vpc.attrIpv6CidrBlocks);
    const v6Subnets = Fn.cidr(this.ipv6Cidr, 256, '64');
    let pods: ec2.CfnVPCCidrBlock | undefined;
    if (props.pods) pods = new ec2.CfnVPCCidrBlock(this, 'PodsCidr', { vpcId: this.vpcId, cidrBlock: PODS_CIDR });

    const igw = new ec2.CfnInternetGateway(this, 'Igw', { tags: [{ key: 'Name', value: n }] });
    const igwAttach = new ec2.CfnVPCGatewayAttachment(this, 'IgwAttach', { vpcId: this.vpcId, internetGatewayId: igw.ref });
    const eigw = props.firewall ? undefined
      : new ec2.CfnEgressOnlyInternetGateway(this, 'Eigw', { vpcId: this.vpcId });

    // ---- Subnets ------------------------------------------------------------------
    const tiers: Tier[] = ['public', 'private'];
    if (props.dataTier) tiers.push('data');
    if (props.endpoints?.length) tiers.push('endpoints');
    if (props.firewall) tiers.push('firewall');
    if (props.tgwReady) tiers.push('tgw');
    if (props.pods) tiers.push('pods');
    if (props.v6OnlyTier) tiers.push('v6only');

    const subnet: Record<string, ec2.CfnSubnet[]> = {};
    for (const tier of tiers) {
      subnet[tier] = props.azs.map((az, i) => {
        const v6only = tier === 'v6only';
        const s = new ec2.CfnSubnet(this, `${cap(tier)}${i}`, {
          vpcId: this.vpcId,
          availabilityZoneId: az.azId,
          cidrBlock: v6only ? undefined : this.ipv4For(tier, i),
          ipv6CidrBlock: Fn.select(TIERS[tier] * 16 + i, v6Subnets),
          ipv6Native: v6only || undefined,
          assignIpv6AddressOnCreation: true,
          mapPublicIpOnLaunch: false,
          // DNS64 only where NAT64 exists: on dual-stack subnets it would push
          // IPv4-only names through NAT64 for no gain.
          enableDns64: v6only && !!props.nat,
          privateDnsNameOptionsOnLaunch: {
            HostnameType: 'resource-name',
            EnableResourceNameDnsAAAARecord: true,
            EnableResourceNameDnsARecord: !v6only,
          },
          tags: [
            { key: 'Name', value: Fn.join('-', [n, az.azId, tier]) },
            { key: 'Tier', value: tier },
            ...(tier === 'public' ? [{ key: 'kubernetes.io/role/elb', value: '1' }] : []),
            ...(tier === 'private' ? [{ key: 'kubernetes.io/role/internal-elb', value: '1' }] : []),
          ],
        });
        if (tier === 'pods' && pods) s.addResourceDependency(pods);
        cond(s, az);
        return s;
      });
      this.subnets[tier] = subnet[tier].map((s) => s.ref);
    }

    // ---- Route tables -------------------------------------------------------------
    const rt = (rid: string, name: string | string[], az?: AzSlot) => {
      const t = new ec2.CfnRouteTable(this, rid, {
        vpcId: this.vpcId,
        tags: [{ key: 'Name', value: Array.isArray(name) ? Fn.join('-', name) : name }],
      });
      cond(t, az);
      return t;
    };
    const route = (rid: string, table: ec2.CfnRouteTable, dest: string, target: Partial<ec2.CfnRouteProps>, az?: AzSlot) => {
      const v6dest = dest.includes(':');
      const r = new ec2.CfnRoute(this, rid, {
        routeTableId: table.ref,
        ...(v6dest ? { destinationIpv6CidrBlock: dest } : { destinationCidrBlock: dest }),
        ...target,
      });
      cond(r, az);
      if (target.gatewayId === igw.ref) r.addResourceDependency(igwAttach);
      return r;
    };
    const assoc = (rid: string, table: ec2.CfnRouteTable, s: ec2.CfnSubnet, az?: AzSlot) =>
      cond(new ec2.CfnSubnetRouteTableAssociation(this, rid, { routeTableId: table.ref, subnetId: s.ref }), az);

    const gatewayRts: { table: ec2.CfnRouteTable; az?: AzSlot }[] = [];

    // public: one per AZ (with the firewall each AZ routes to its own endpoint).
    const publicRts = props.azs.map((az, i) => rt(`PublicRt${i}`, [n, az.azId, 'public'], az));
    props.azs.forEach((az, i) => {
      assoc(`PublicAssoc${i}`, publicRts[i], subnet.public[i], az);
      gatewayRts.push({ table: publicRts[i], az });
    });

    // private (+ pods, v6only): one per AZ.
    const privateRts = props.azs.map((az, i) => rt(`PrivateRt${i}`, [n, az.azId, 'private'], az));
    props.azs.forEach((az, i) => {
      for (const tier of ['private', 'pods', 'v6only'] as Tier[]) {
        if (subnet[tier]) assoc(`${cap(tier)}Assoc${i}`, privateRts[i], subnet[tier][i], az);
      }
      gatewayRts.push({ table: privateRts[i], az });
    });

    if (subnet.data) {
      const t = rt('DataRt', `${n}-data-isolated`);
      props.azs.forEach((az, i) => assoc(`DataAssoc${i}`, t, subnet.data[i], az));
      gatewayRts.push({ table: t });
    }
    for (const tier of ['endpoints', 'tgw'] as Tier[]) {
      if (!subnet[tier]) continue;
      const t = rt(`${cap(tier)}Rt`, `${n}-${tier}`);
      props.azs.forEach((az, i) => assoc(`${cap(tier)}Assoc${i}`, t, subnet[tier][i], az));
    }

    // ---- NAT ----------------------------------------------------------------------
    let regionalNat: ec2.CfnNatGateway | undefined;
    const zonalNat: ec2.CfnNatGateway[] = [];
    if (props.nat && !props.firewall) {
      // Regional NAT: no public subnet needed, AWS picks and scales the EIPs per AZ.
      regionalNat = new ec2.CfnNatGateway(this, 'Nat', {
        vpcId: this.vpcId,
        availabilityMode: 'regional',
        connectivityType: 'public',
        tags: [{ key: 'Name', value: n }],
      });
      regionalNat.addResourceDependency(igwAttach);
    } else if (props.nat) {
      props.azs.forEach((az, i) => {
        const eip = cond(new ec2.CfnEIP(this, `NatEip${i}`, { domain: 'vpc', tags: [{ key: 'Name', value: Fn.join('-', [n, az.azId, 'nat']) }] }), az);
        const g = new ec2.CfnNatGateway(this, `Nat${i}`, {
          subnetId: subnet.public[i].ref,
          allocationId: eip.attrAllocationId,
          tags: [{ key: 'Name', value: Fn.join('-', [n, az.azId]) }],
        });
        g.addResourceDependency(igwAttach);
        zonalNat.push(cond(g, az));
      });
    }

    // ---- Network Firewall ---------------------------------------------------------
    const fwEndpoint: string[] = [];
    if (props.firewall) {
      // Only private IPv6 is reachable from outside (private IPv4 sits behind
      // NAT). Public subnets keep inbound, guarded by their SGs (ALBs).
      const protectedV6 = props.azs.flatMap((az, i) => ['private', 'pods', 'v6only']
        .filter((t) => subnet[t]).map((t) => opt(subnet[t][i].ipv6CidrBlock!, az)));
      const fw = this.firewall(subnet.firewall, bucketArn!, protectedV6);
      const unsupported = new Set(props.firewallUnsupportedAzIds ?? ['use1-az3']);
      // Each AZ uses its own firewall, or the nearest earlier supported one.
      props.azs.forEach((az, i) => {
        let j = i;
        while (j > 0 && unsupported.has(props.azs[j].azId)) j--;
        fwEndpoint.push(fw[j]);
      });
    }

    // ---- Routes -------------------------------------------------------------------
    props.azs.forEach((az, i) => {
      const pub = publicRts[i];
      const priv = privateRts[i];
      if (!props.firewall) {
        route(`PublicV4${i}`, pub, '0.0.0.0/0', { gatewayId: igw.ref }, az);
        route(`PublicV6${i}`, pub, '::/0', { gatewayId: igw.ref }, az);
        route(`PrivateV6${i}`, priv, '::/0', { egressOnlyInternetGatewayId: eigw!.ref }, az);
        if (regionalNat) {
          route(`PrivateV4${i}`, priv, '0.0.0.0/0', { natGatewayId: regionalNat.ref }, az);
          route(`PrivateNat64${i}`, priv, '64:ff9b::/96', { natGatewayId: regionalNat.ref }, az);
        }
        return;
      }
      // Firewall path: private -> NAT (public) -> firewall -> IGW for IPv4;
      // private/public -> firewall -> IGW for IPv6. The IGW edge table sends
      // return traffic back through the same AZ's firewall.
      const ep = fwEndpoint[i];
      route(`PrivateV4${i}`, priv, '0.0.0.0/0', { natGatewayId: zonalNat[i].ref }, az);
      route(`PrivateNat64${i}`, priv, '64:ff9b::/96', { natGatewayId: zonalNat[i].ref }, az);
      route(`PrivateV6${i}`, priv, '::/0', { vpcEndpointId: ep }, az);
      route(`PublicV4${i}`, pub, '0.0.0.0/0', { vpcEndpointId: ep }, az);
      route(`PublicV6${i}`, pub, '::/0', { vpcEndpointId: ep }, az);
      const fwRt = rt(`FirewallRt${i}`, [n, az.azId, 'firewall'], az);
      assoc(`FirewallAssoc${i}`, fwRt, subnet.firewall[i], az);
      route(`FirewallV4${i}`, fwRt, '0.0.0.0/0', { gatewayId: igw.ref }, az);
      route(`FirewallV6${i}`, fwRt, '::/0', { gatewayId: igw.ref }, az);
    });

    if (props.firewall) {
      const edge = rt('EdgeRt', `${n}-igw-edge`);
      // The gateway must be attached to this VPC before its edge route table can be associated.
      new ec2.CfnGatewayRouteTableAssociation(this, 'EdgeAssoc', { gatewayId: igw.ref, routeTableId: edge.ref })
        .addResourceDependency(igwAttach);
      props.azs.forEach((az, i) => {
        // IPv4: only public subnets face the IGW (private IPv4 is behind NAT).
        // IPv6: every globally routable /64 faces the IGW.
        const v4 = [subnet.public[i]];
        const v6 = [subnet.public[i], subnet.private[i], subnet.pods?.[i], subnet.v6only?.[i]].filter(Boolean) as ec2.CfnSubnet[];
        v4.forEach((s) => cond(new ec2.CfnRoute(this, `EdgeV4${i}`, {
          routeTableId: edge.ref, destinationCidrBlock: s.cidrBlock!, vpcEndpointId: fwEndpoint[i],
        }), az));
        v6.forEach((s, k) => cond(new ec2.CfnRoute(this, `EdgeV6${i}x${k}`, {
          routeTableId: edge.ref, destinationIpv6CidrBlock: s.ipv6CidrBlock!, vpcEndpointId: fwEndpoint[i],
        }), az));
      });
    }

    // ---- Gateway endpoints (free) ----------------------------------------------------
    for (const svc of ['s3', 'dynamodb']) {
      new ec2.CfnVPCEndpoint(this, `${cap(svc)}Gateway`, {
        vpcId: this.vpcId,
        serviceName: `com.amazonaws.${Aws.REGION}.${svc}`,
        vpcEndpointType: 'Gateway',
        routeTableIds: gatewayRts.map(({ table, az }) => opt(table.ref, az)),
      });
    }

    // ---- Interface endpoints ---------------------------------------------------------
    if (props.endpoints?.length) {
      const sg = new ec2.CfnSecurityGroup(this, 'EndpointsSg', {
        vpcId: this.vpcId,
        groupName: `${n}-vpc-endpoints`,
        groupDescription: 'HTTPS from inside the VPC to interface endpoints',
        securityGroupIngress: [
          { ipProtocol: 'tcp', fromPort: 443, toPort: 443, cidrIp: props.ipv4Cidr!, description: 'VPC IPv4' },
          ...(props.pods ? [{ ipProtocol: 'tcp', fromPort: 443, toPort: 443, cidrIp: PODS_CIDR, description: 'pods' }] : []),
          { ipProtocol: 'tcp', fromPort: 443, toPort: 443, cidrIpv6: this.ipv6Cidr, description: 'VPC IPv6' },
        ],
        // No egress: endpoints only answer.
        securityGroupEgress: [{ ipProtocol: '-1', cidrIp: '127.0.0.1/32', description: 'no egress' }],
        tags: [{ key: 'Name', value: `${n}-vpc-endpoints` }],
      });
      ack(sg, {
        'AwsSolutions-EC23': 'Ingress is TCP 443 from the VPC\'s own ranges only; the IPv6 /56 is a token, which the rule cannot read',
      });
      for (const svc of props.endpoints) {
        const ipType = IPV4_ONLY_ENDPOINTS.has(svc) ? 'ipv4' : 'dualstack';
        new ec2.CfnVPCEndpoint(this, `Endpoint${svc.split('.').map(cap).join('')}`, {
          vpcId: this.vpcId,
          serviceName: `com.amazonaws.${Aws.REGION}.${svc}`,
          vpcEndpointType: 'Interface',
          privateDnsEnabled: true,
          ipAddressType: ipType,
          dnsOptions: { dnsRecordIpType: ipType },
          securityGroupIds: [sg.attrGroupId],
          subnetIds: props.azs.map((az, i) => opt(subnet.endpoints[i].ref, az)),
        });
      }
    }

    // ---- DNS ------------------------------------------------------------------------
    new r53r.CfnResolverDNSSECConfig(this, 'Dnssec', { resourceId: this.vpcId });
    if (props.queryLogs ?? true) {
      const q = new r53r.CfnResolverQueryLoggingConfig(this, 'QueryLogs', { name: Fn.join('-', [n, this.vpcId]), destinationArn: bucketArn });
      new r53r.CfnResolverQueryLoggingConfigAssociation(this, 'QueryLogsAssoc', { resolverQueryLogConfigId: q.attrId, resourceId: this.vpcId });
    }
    if (props.dnsFirewallLists || props.dnsThreatProtection) {
      const block = { action: 'BLOCK', blockResponse: 'NXDOMAIN' };
      const lists = props.dnsFirewallLists ? DNS_FIREWALL_LISTS.map((k) => {
        const id = props.dnsFirewallLists![k];
        if (!id) throw new Error(`FugateVpc: dnsFirewallLists is missing ${k}`);
        return id;
      }) : [];
      const rules: r53r.CfnFirewallRuleGroup.FirewallRuleProperty[] = [
        ...lists.map((id, k) => ({ ...block, firewallDomainListId: id, priority: 100 + k * 10 })),
        ...(props.dnsThreatProtection ? ['DGA', 'DNS_TUNNELING'].map((t, k) => ({
          ...block, dnsThreatProtection: t, confidenceThreshold: 'HIGH', priority: 140 + k * 10,
        })) : []),
      ];
      const group = new r53r.CfnFirewallRuleGroup(this, 'DnsFirewall', {
        name: Fn.join('-', [n, this.vpcId]),
        firewallRules: rules,
      });
      new r53r.CfnFirewallRuleGroupAssociation(this, 'DnsFirewallAssoc', {
        name: n,
        firewallRuleGroupId: group.attrId,
        vpcId: this.vpcId,
        priority: 101,
        // DISABLED so CloudFormation can update and delete it; the stack owns it.
        mutationProtection: 'DISABLED',
      });
    }

    // ---- Flow logs ------------------------------------------------------------------
    if (props.flowLogs ?? true) {
      new ec2.CfnFlowLog(this, 'FlowLog', {
        resourceId: this.vpcId,
        resourceType: 'VPC',
        trafficType: 'ALL',
        logDestinationType: 's3',
        logDestination: bucketArn,
        logFormat: FLOW_LOG_FORMAT,
        maxAggregationInterval: 600,
        destinationOptions: { FileFormat: 'plain-text', HiveCompatiblePartitions: true, PerHourPartition: false },
        tags: [{ key: 'Name', value: n }],
      });
    }

    // Fn::Select on Vpc.Ipv6CidrBlocks only works once the IPv6 association
    // exists, and a reference to the VPC alone does not wait for it. So every
    // resource here waits for it (it is quick), not only the ones that read it.
    for (const c of this.node.findAll()) {
      if (c instanceof CfnResource && c !== this.vpc && c !== v6 && c !== igw) c.addResourceDependency(v6);
    }

    for (const [k, v] of Object.entries(props.tags)) Tags.of(this).add(k, v);
  }

  private ipv4For(tier: Tier, i: number): string {
    const b = this.octets;
    switch (tier) {
      case 'public': return `${b}.${120 + 4 * i}.0/22`;
      case 'private': return `${b}.${16 * i}.0/20`;
      case 'data': return `${b}.${96 + 4 * i}.0/22`;
      case 'endpoints': return `${b}.${144 + i}.0/24`;
      case 'firewall': return `${b}.150.${16 * i}/28`;
      case 'tgw': return `${b}.151.${16 * i}/28`;
      case 'pods': return `100.64.${32 * i}.0/19`;
      default: throw new Error(`no IPv4 range for tier ${tier}`);
    }
  }

  /** One firewall per AZ, so each endpoint ID can be read in plain CloudFormation. */
  private firewall(subnets: ec2.CfnSubnet[], bucketArn: string, protectedV6: string[]): string[] {
    const n = this.props.name;
    const homeNet = [this.props.ipv4Cidr!, ...(this.props.pods ? [PODS_CIDR] : []), this.ipv6Cidr];
    const suricata = (rid: string, name: string, rules: string) => new nfw.CfnRuleGroup(this, rid, {
      ruleGroupName: `${n}-${name}`,
      type: 'STATEFUL',
      capacity: 100,
      ruleGroup: {
        rulesSource: { rulesString: rules },
        statefulRuleOptions: { ruleOrder: 'STRICT_ORDER' },
        ruleVariables: { ipSets: { HOME_NET: { definition: homeNet }, PROTECTED_NET: { definition: protectedV6 } } },
      },
    });
    // Makes private IPv6 egress-only, like the egress-only IGW it replaces.
    const ingress = suricata('IngressGuard', 'ingress-guard', [
      'drop tcp $EXTERNAL_NET any -> $PROTECTED_NET any (msg:"unsolicited inbound TCP"; flow:to_server; sid:1000001; rev:1;)',
      'drop udp $EXTERNAL_NET any -> $PROTECTED_NET any (msg:"unsolicited inbound UDP"; flow:to_server; sid:1000002; rev:1;)',
      'drop icmp $EXTERNAL_NET any -> $PROTECTED_NET any (msg:"unsolicited inbound ICMP"; itype:128; sid:1000003; rev:1;)',
    ].join('\n'));
    const policy = new nfw.CfnFirewallPolicy(this, 'FirewallPolicy', {
      firewallPolicyName: n,
      firewallPolicy: {
        statelessDefaultActions: ['aws:forward_to_sfe'],
        statelessFragmentDefaultActions: ['aws:forward_to_sfe'],
        statefulEngineOptions: { ruleOrder: 'STRICT_ORDER', streamExceptionPolicy: 'DROP' },
        // No default drop and no catch-all pass: a pass on the first packet
        // would exempt the whole flow from the managed threat groups, which
        // need application-layer data. Unmatched traffic is allowed; the
        // ingress guard drops unsolicited inbound, the threat groups drop bad egress.
        policyVariables: { ruleVariables: { HOME_NET: { definition: homeNet } } },
        statefulRuleGroupReferences: [
          { resourceArn: ingress.attrRuleGroupArn, priority: 100 },
          ...MANAGED_THREAT_GROUPS.map((g, k) => ({
            resourceArn: `arn:aws:network-firewall:${Aws.REGION}:aws-managed:stateful-rulegroup/${g}`,
            priority: 200 + k * 10,
          })),
        ],
      },
    });
    const unsupported = new Set(this.props.firewallUnsupportedAzIds ?? ['use1-az3']);
    const bucket = bucketArn.replace('arn:aws:s3:::', '');
    return this.props.azs.map((az, i) => {
      if (unsupported.has(az.azId)) return '';
      const fw = new nfw.CfnFirewall(this, `Nfw${i}`, {
        firewallName: Fn.join('-', [n, az.azId]),
        vpcId: this.vpcId,
        firewallPolicyArn: policy.attrFirewallPolicyArn,
        subnetMappings: [{ subnetId: subnets[i].ref, ipAddressType: 'DUALSTACK' }],
        // Off so CloudFormation can change and delete it; the stack owns it.
        deleteProtection: false,
        subnetChangeProtection: false,
        firewallPolicyChangeProtection: false,
      });
      cond(fw, az);
      cond(new nfw.CfnLoggingConfiguration(this, `NfwLogs${i}`, {
        firewallArn: fw.attrFirewallArn,
        loggingConfiguration: {
          logDestinationConfigs: ['FLOW', 'ALERT'].map((t) => ({
            logType: t, logDestinationType: 'S3', logDestination: { bucketName: bucket, prefix: 'network-firewall' },
          })),
        },
      }), az);
      // EndpointIds is ["<az>:<vpce-id>"]; one mapping per firewall, so element 0.
      return Fn.select(1, Fn.split(':', Fn.select(0, fw.attrEndpointIds)));
    });
  }
}

function validate(p: FugateVpcProps) {
  if (!/^\d+\.\d+\.0\.0\/16$/.test(p.ipv4Cidr!)) throw new Error(`FugateVpc: ipv4Cidr must be a /16 like 10.200.0.0/16, got ${p.ipv4Cidr}`);
  if (p.azs.length < 1 || p.azs.length > 6) throw new Error('FugateVpc: azs must list 1 to 6 AZs');
  if (p.firewall && !p.nat) throw new Error('FugateVpc: firewall needs nat (IPv4 egress goes NAT -> firewall -> IGW)');
  if (p.firewall && p.azs[0] && (p.firewallUnsupportedAzIds ?? ['use1-az3']).includes(p.azs[0].azId)) {
    throw new Error('FugateVpc: the first AZ must support Network Firewall (others fall back to it)');
  }
}

function cond<T extends CfnResource>(r: T, az?: AzSlot): T {
  if (az?.condition) r.cfnOptions.condition = az.condition;
  return r;
}

/** A list element that disappears when its AZ slot's condition is false. */
function opt(value: string, az?: AzSlot): string {
  return az?.condition ? Fn.conditionIf(az.condition.logicalId, value, Aws.NO_VALUE).toString() : value;
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
