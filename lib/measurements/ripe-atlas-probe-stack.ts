import { ResourceTags, tagKeys } from '../tags';
import * as fs from 'fs';
import * as path from 'path';
import { Duration, RemovalPolicy, Stack, StackProps, Tags } from 'aws-cdk-lib';
import * as autoscaling from 'aws-cdk-lib/aws-autoscaling';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3assets from 'aws-cdk-lib/aws-s3-assets';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';
import { ack, ownLogGroupOnly } from '../nag';
import { FugateVpc } from '../network/fugate-vpc';

export interface RipeAtlasProbeProps extends StackProps {
  /** Short station name, e.g. use2: the dashboard file is probes/<slug>.json. */
  slug: string;
  /** RIPE probe id once registered (null until then); shown on the dashboard. */
  probeId: number | null;
  /** AZ IDs (use2-az1, ...) the VPC spans: every AZ in the Region. */
  azIds: string[];
  /** Spot pools, cheapest first. */
  instanceTypes: readonly string[];
  /** Public SSM parameter with the AMI id, resolved at every launch. */
  amiParameter: string;
  /** gp3 root volume size. */
  rootVolumeGiB: number;
  /** Nodes are replaced at this age. */
  maxInstanceLifetimeDays: number;
  /** SSM path the node keeps the probe identity under. */
  ssmPrefix: string;
  /** RIPE package release to use (el9 for AL2023). */
  elRelease: string;
  /**
   * IPv6-only: the node sits in an IPv6-native subnet with no IPv4 address
   * (saves $3.65/mo list; no IPv4 measurements). It reaches IMDS, SSM, S3 and
   * the dnf repos over IPv6, out through the egress-only internet gateway.
   * Otherwise dual-stack: a public subnet and one public IPv4.
   */
  ipv6Only: boolean;
  /** Log Archive bucket for flow and query logs (FugateVpc standard). */
  logBucketName: string;
  /**
   * The node's own name, e.g. use2.probes.internet-measurements.aws.fugate.dev.
   * At boot the node writes its AAAA record (A too when dual-stack) through the
   * subdomain-only DNS role, so a replacement node takes the name over.
   */
  dns: { name: string; zoneId: string; roleArn: string };
  /** Dashboard bucket (ProbeDashboard stack) and its Region. */
  dashboardBucket: { name: string; region: string };
  /** Values for the tags the org's require-resource-tags policy wants. */
  resourceTags: ResourceTags;
}

/** RIPE's repo package, pinned (sha256 from the release CHECKSUMS file). */
const REPO_PKG = 'ripe-atlas-repo-1.6-1';
const REPO_SHA256 = '1e970ec9de806e39db7978ec516756ba0f8662ed2834ecab6c7567ac164500f6';

export const ASG_NAME = 'ripe-atlas-probe';
/** Log group for the node's bootstrap and dashboard-agent logs (CloudWatch agent). */
export const NODE_LOG_GROUP = '/measurements/ripe-atlas/node';
/** CloudWatch agent config, read by the node at boot. */
export const CW_AGENT_PARAM = '/measurements/cloudwatch-agent/ripe-atlas';

/**
 * One always-on RIPE Atlas software probe on Spot (issues #74, #93).
 *
 * Recovery: a single-node Auto Scaling group (min = max = 1) across every AZ
 * and four Spot pools. An interrupted, crashed or stopped node is replaced;
 * the new one restores the probe's SSH key from SSM (ripe-atlas/bootstrap.sh),
 * so it reconnects as the same probe. Capacity Rebalance is off: two nodes
 * must never run one probe identity at once.
 *
 * The SSM parameters under `ssmPrefix` are written by the node, not by this
 * stack: CloudFormation cannot create SecureStrings, and the key must never
 * pass through a template. Deleting the stack leaves them (and the probe's
 * identity) in place.
 *
 * Network: a FugateVpc (flow and query logs to Log Archive, #117). No NAT, no
 * ingress. Dual-stack probes use a public subnet with one public IPv4;
 * IPv6-only probes use the IPv6-native tier.
 *
 * The node also runs the dashboard agent (probe-dashboard/agent): per-peer
 * nftables counters, pushed as probes/<slug>.json to the dashboard bucket
 * every 10 minutes. And the CloudWatch agent: two free-tier metrics (#115).
 */
export class RipeAtlasProbeStack extends Stack {
  constructor(scope: Construct, id: string, props: RipeAtlasProbeProps) {
    super(scope, id, props);

    // ---- network (FugateVpc standard, #117) ---------------------------------------
    const net = new FugateVpc(this, 'Net', {
      name: 'ripe-atlas-probe',
      azs: props.azIds.map((azId) => ({ azId })),
      logBucketName: props.logBucketName,
      v6OnlyTier: props.ipv6Only,
      // No DNS Firewall: a measurement probe must see DNS as the internet does.
      tags: {
        [tagKeys.environment]: props.resourceTags.environment,
        [tagKeys.project]: props.resourceTags.project,
        [tagKeys.owner]: props.resourceTags.owner,
      },
    });
    const subnetIds = props.ipv6Only ? net.subnets.v6only! : net.subnets.public!;
    // The L2 Auto Scaling group and security group need an IVpc; these are
    // the FugateVpc's own ids (AZ IDs stand in for names, only as labels).
    const vpc = ec2.Vpc.fromVpcAttributes(this, 'Vpc', {
      vpcId: net.vpcId,
      availabilityZones: props.azIds,
      publicSubnetIds: subnetIds,
    });

    const sg = new ec2.SecurityGroup(this, 'ProbeSg', {
      vpc,
      description: 'RIPE Atlas probe: no ingress, all egress (IPv4 and IPv6)',
      allowAllOutbound: true,
      allowAllIpv6Outbound: true,
    });

    // ---- node role -------------------------------------------------------------------
    const role = new iam.Role(this, 'ProbeRole', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      description: 'RIPE Atlas probe node: Session Manager, its own identity, metrics and the dashboard push',
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore')],
    });
    // aws/ssm (AWS managed key) needs no kms: grant. No DeleteParameter.
    role.addToPolicy(new iam.PolicyStatement({
      sid: 'ProbeIdentity',
      actions: ['ssm:GetParameter', 'ssm:PutParameter'],
      resources: [`arn:aws:ssm:${this.region}:${this.account}:parameter${props.ssmPrefix}/*`],
    }));

    // CloudWatch agent (#115): config from CDK, metrics only into CWAgent, logs
    // only into the node log group. Retention: the org default from the
    // account baseline (`log-retention-days`), so none is set here.
    const nodeLogs = new logs.LogGroup(this, 'NodeLogs', {
      logGroupName: NODE_LOG_GROUP,
      retention: logs.RetentionDays.INFINITE,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const agentConfig = new ssm.StringParameter(this, 'CloudWatchAgentConfig', {
      parameterName: CW_AGENT_PARAM,
      description: 'CloudWatch agent config for the RIPE Atlas probe node',
      stringValue: JSON.stringify(cloudWatchAgentConfig(this.region, props.ipv6Only)),
    });
    agentConfig.grantRead(role);
    role.addToPolicy(new iam.PolicyStatement({
      sid: 'AgentMetrics',
      actions: ['cloudwatch:PutMetricData'],
      resources: ['*'], // PutMetricData takes no resource; limited by namespace
      conditions: { StringEquals: { 'cloudwatch:namespace': 'CWAgent' } },
    }));
    role.addToPolicy(new iam.PolicyStatement({
      sid: 'AgentLogs',
      actions: ['logs:CreateLogStream', 'logs:PutLogEvents', 'logs:DescribeLogStreams'],
      resources: [nodeLogs.logGroupArn, `${nodeLogs.logGroupArn}:log-stream:*`],
    }));

    // Dashboard agent: its code (a CDK asset) and its one object in the dashboard bucket.
    const agent = new s3assets.Asset(this, 'DashboardAgent', {
      path: path.join(__dirname, 'probe-dashboard', 'agent'),
      exclude: ['__pycache__', '*.pyc'],
    });
    agent.grantRead(role);
    role.addToPolicy(new iam.PolicyStatement({
      sid: 'OwnDnsName', actions: ['sts:AssumeRole'], resources: [props.dns.roleArn],
    }));
    role.addToPolicy(new iam.PolicyStatement({
      sid: 'DashboardPush',
      actions: ['s3:PutObject'],
      resources: [`arn:aws:s3:::${props.dashboardBucket.name}/probes/${props.slug}.json`],
    }));
    ack(role, {
      'AwsSolutions-IAM4': 'AmazonSSMManagedInstanceCore is the AWS-maintained policy for Session Manager and the SSM agent',
      'AwsSolutions-IAM5': 'SSM: this probe\'s own path (probe-identity, probe-key-pub), written on first boot. '
        + 'PutMetricData takes no resource ARN and is limited to the CWAgent namespace. Log streams: the node log group only. '
        + 'Asset read: the CDK asset object for the dashboard agent',
    });

    // ---- launch template ------------------------------------------------------------------
    const userData = ec2.UserData.custom(
      fs.readFileSync(path.join(__dirname, 'ripe-atlas', 'bootstrap.sh'), 'utf8')
        .replace('__REGION__', this.region)
        .replace('__SSM_PREFIX__', props.ssmPrefix)
        .replace('__EL_RELEASE__', props.elRelease)
        .replace('__REPO_PKG__', `${REPO_PKG}.${props.elRelease}.noarch.rpm`)
        .replace('__REPO_SHA256__', REPO_SHA256)
        .replace('__IPV6_ONLY__', props.ipv6Only ? 'yes' : 'no')
        .replace('__CW_AGENT_PARAM__', CW_AGENT_PARAM)
        .replace('__AGENT_S3_URL__', agent.s3ObjectUrl)
        .replace('__DASH_SLUG__', props.slug)
        .replace('__DASH_PROBE_ID__', props.probeId === null ? '' : String(props.probeId))
        .replace('__DASH_BUCKET__', props.dashboardBucket.name)
        .replace('__DASH_BUCKET_REGION__', props.dashboardBucket.region)
        .replace('__DNS_NAME__', props.dns.name)
        .replace('__DNS_ZONE_ID__', props.dns.zoneId)
        .replace('__DNS_ROLE_ARN__', props.dns.roleArn),
    );

    const launchTemplate = new ec2.LaunchTemplate(this, 'LaunchTemplate', {
      launchTemplateName: 'ripe-atlas-probe',
      machineImage: ec2.MachineImage.resolveSsmParameterAtLaunch(props.amiParameter),
      // Overridden by the ASG's Spot pools; required here for the template to be valid alone.
      instanceType: new ec2.InstanceType(props.instanceTypes[0]),
      userData,
      role,
      securityGroup: sg,
      // Dual-stack: FugateVpc public subnets do not map public IPv4 on launch.
      associatePublicIpAddress: props.ipv6Only ? undefined : true,
      // Burst credits never bill: unlimited mode would charge for surplus CPU.
      cpuCredits: ec2.CpuCredits.STANDARD,
      // A failed boot or a crash-looping probe powers off; this makes that a replacement.
      instanceInitiatedShutdownBehavior: ec2.InstanceInitiatedShutdownBehavior.TERMINATE,
      requireImdsv2: true,
      httpTokens: ec2.LaunchTemplateHttpTokens.REQUIRED,
      // 1: the probe runs on the host, not in a container (#114). The org
      // declarative policy only sets a default of 2, not a floor.
      httpPutResponseHopLimit: 1,
      httpProtocolIpv6: true,
      blockDevices: [{
        deviceName: '/dev/xvda',
        // gp3 at its free baseline (3000 IOPS, 125 MB/s); minimal AMI (#116).
        volume: ec2.BlockDeviceVolume.ebs(props.rootVolumeGiB, {
          volumeType: ec2.EbsDeviceVolumeType.GP3,
          encrypted: true,
          deleteOnTermination: true,
        }),
      }],
    });
    // Hostname = instance id, with A (dual-stack) and AAAA records (#113). The
    // L2 has no prop for it.
    (launchTemplate.node.defaultChild as ec2.CfnLaunchTemplate).addPropertyOverride(
      'LaunchTemplateData.PrivateDnsNameOptions', {
        HostnameType: 'resource-name',
        EnableResourceNameDnsARecord: !props.ipv6Only,
        EnableResourceNameDnsAAAARecord: true,
      });

    const asg = new autoscaling.AutoScalingGroup(this, 'Asg', {
      autoScalingGroupName: ASG_NAME,
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      minCapacity: 1,
      maxCapacity: 1,
      mixedInstancesPolicy: {
        launchTemplate,
        launchTemplateOverrides: props.instanceTypes.map((t) => ({ instanceType: new ec2.InstanceType(t) })),
        instancesDistribution: {
          onDemandBaseCapacity: 0,
          onDemandPercentageAboveBaseCapacity: 0,
          spotAllocationStrategy: autoscaling.SpotAllocationStrategy.PRICE_CAPACITY_OPTIMIZED,
        },
      },
      // Off: a rebalance launches the new node before the old one stops, and
      // two nodes would run one probe identity. Replacement after the
      // interruption costs a few minutes of probe uptime instead.
      capacityRebalance: false,
      maxInstanceLifetime: Duration.days(props.maxInstanceLifetimeDays),
      // Every replacement (lifetime, health, refresh) stops the old node first.
      minHealthyPercentage: 0,
      maxHealthyPercentage: 100,
      healthChecks: autoscaling.HealthChecks.ec2({ gracePeriod: Duration.minutes(15) }),
      // Stop the old node before the new one starts (same reason as above).
      updatePolicy: autoscaling.UpdatePolicy.rollingUpdate({ maxBatchSize: 1, minInstancesInService: 0 }),
    });
    // The subnets and their routes come from FugateVpc; the group must wait for them.
    for (const c of net.node.findAll()) {
      if (c instanceof ec2.CfnRoute || c instanceof ec2.CfnSubnetRouteTableAssociation) {
        asg.node.addDependency(c);
      }
    }
    ack(asg, {
      // The rule cannot read a launch template referenced by intrinsic; the template sets encrypted: true.
      'AwsSolutions-EC26': 'The only volume is the gp3 root volume, encrypted in the launch template',
      'AwsSolutions-AS3': 'No SNS topic (no subscriber to read it); RIPE Atlas emails the host when the probe disconnects',
    });
    // Probe package upgrades (RIPE Atlas terms 5.7) through State Manager, so
    // each run and its output show in Systems Manager. Cron only: a new node is
    // still installing at launch. The OS itself is refreshed by maxInstanceLifetime.
    new ssm.CfnAssociation(this, 'ProbeUpdates', {
      associationName: 'ripe-atlas-probe-updates',
      name: 'AWS-RunShellScript',
      targets: [{ key: 'tag:aws:autoscaling:groupName', values: [ASG_NAME] }],
      scheduleExpression: 'cron(0 14 ? * SUN *)', // Sundays 14:00 UTC
      applyOnlyAtCronInterval: true,
      parameters: { commands: ['dnf -y -q upgrade --refresh ripe-atlas-probe ripe-atlas-common'] },
      complianceSeverity: 'MEDIUM',
    });

    this.addCapacityFallback(launchTemplate, role, props.instanceTypes, props.amiParameter);

    // The account baseline tags log groups it sets retention on; tagging them
    // here too keeps the stack free of drift.
    for (const c of this.node.findAll()) {
      if (c instanceof logs.CfnLogGroup) Tags.of(c).add('fugate:retention', 'baseline');
    }

    // RunInstances needs these exact keys (require-resource-tags SCP); the
    // launch template and ASG copy them to the instance and its volume.
    Tags.of(this).add(tagKeys.environment, props.resourceTags.environment);
    Tags.of(this).add(tagKeys.project, props.resourceTags.project);
  }

  /**
   * Spot first; On-Demand only while Spot is gone; back to Spot when it returns
   * (lambda/ripe_atlas_capacity/capacity.py). Runs every 5 minutes and on each
   * failed launch. The mode lives in the group's OnDemandBaseCapacity, so a
   * deploy that resets it to 0 just means "try Spot again".
   */
  private addCapacityFallback(lt: ec2.LaunchTemplate, nodeRole: iam.Role, instanceTypes: readonly string[],
    amiParameter: string) {
    const logGroup = new logs.LogGroup(this, 'CapacityLogs', {
      logGroupName: '/aws/lambda/ripe-atlas-capacity',
      retention: logs.RetentionDays.INFINITE, // org default from the account baseline
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const fn = new lambda.Function(this, 'Capacity', {
      functionName: 'ripe-atlas-capacity',
      description: 'RIPE Atlas probe: Spot first, On-Demand while Spot is unavailable, then back',
      runtime: lambda.Runtime.PYTHON_3_15,
      architecture: lambda.Architecture.ARM_64,
      handler: 'capacity.handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '..', '..', 'lambda', 'ripe_atlas_capacity'), {
        exclude: ['__pycache__', '*.pyc'],
      }),
      timeout: Duration.seconds(60),
      memorySize: 256,
      // No reserved concurrency: two overlapping runs make the same idempotent
      // change (set the base, terminate the same node).
      logGroup,
      environment: {
        ASG_NAME,
        INSTANCE_TYPES: instanceTypes.join(','),
        FALLBACK_AFTER_MIN: '15',
        ONDEMAND_MIN_MIN: '30',
        SCORE_THRESHOLD: '7',
      },
    });
    ownLogGroupOnly(fn, logGroup);

    const asgArn = `arn:aws:autoscaling:${this.region}:${this.account}:autoScalingGroup:*:autoScalingGroupName/${ASG_NAME}`;
    fn.addToRolePolicy(new iam.PolicyStatement({
      sid: 'Read',
      actions: [
        'autoscaling:DescribeAutoScalingGroups', 'autoscaling:DescribeScalingActivities',
        'ec2:DescribeInstances', 'ec2:GetSpotPlacementScores',
      ],
      resources: ['*'], // these accept no resource-level scoping
    }));
    fn.addToRolePolicy(new iam.PolicyStatement({
      sid: 'SwitchMode',
      actions: ['autoscaling:UpdateAutoScalingGroup', 'autoscaling:TerminateInstanceInAutoScalingGroup'],
      resources: [asgArn],
    }));
    // UpdateAutoScalingGroup with a MixedInstancesPolicy checks the caller may
    // launch from the template (and pass its role).
    fn.addToRolePolicy(new iam.PolicyStatement({
      sid: 'UseLaunchTemplate',
      actions: ['ec2:RunInstances'],
      resources: ['*'],
      conditions: { ArnLike: { 'ec2:LaunchTemplate': `arn:aws:ec2:${this.region}:${this.account}:launch-template/${lt.launchTemplateId}` } },
    }));
    // CreateTags does not support ec2:LaunchTemplate, so tag-on-launch gets
    // its own grant, limited to RunInstances on instances and volumes.
    fn.addToRolePolicy(new iam.PolicyStatement({
      sid: 'TagOnLaunch',
      actions: ['ec2:CreateTags'],
      resources: [
        `arn:aws:ec2:${this.region}:${this.account}:instance/*`,
        `arn:aws:ec2:${this.region}:${this.account}:volume/*`,
      ],
      conditions: { StringEquals: { 'ec2:CreateAction': 'RunInstances' } },
    }));
    // The template's ImageId is resolve:ssm:, which the same check reads.
    fn.addToRolePolicy(new iam.PolicyStatement({
      sid: 'ReadAmiParameter',
      actions: ['ssm:GetParameters'],
      resources: [`arn:aws:ssm:${this.region}::parameter${amiParameter}`],
    }));
    fn.addToRolePolicy(new iam.PolicyStatement({
      sid: 'PassNodeRole',
      actions: ['iam:PassRole'],
      resources: [nodeRole.roleArn],
      conditions: { StringEquals: { 'iam:PassedToService': 'ec2.amazonaws.com' } },
    }));
    ack(fn, {
      'AwsSolutions-IAM5': 'Describe*/GetSpotPlacementScores take no resource ARN; RunInstances is limited to this launch template; CreateTags to instances/volumes at RunInstances; the ASG ARN wildcard is its generated id',
      'AwsSolutions-L1': 'PYTHON_3_15 is the repo-wide runtime',
    });

    new events.Rule(this, 'CapacityEvery5Min', {
      description: 'RIPE Atlas probe: check Spot / On-Demand mode',
      schedule: events.Schedule.rate(Duration.minutes(5)),
      targets: [new targets.LambdaFunction(fn)],
    });
    new events.Rule(this, 'CapacityOnLaunchFailure', {
      description: 'RIPE Atlas probe: a launch failed; check Spot / On-Demand mode now',
      eventPattern: {
        source: ['aws.autoscaling'],
        detailType: ['EC2 Instance Launch Unsuccessful'],
        detail: { AutoScalingGroupName: [ASG_NAME] },
      },
      targets: [new targets.LambdaFunction(fn)],
    });
  }
}

/**
 * Two custom metrics per probe, at 5 minutes: memory and root-disk use. Keyed
 * by the group name only (static dimension, no host), so replacement nodes
 * reuse the same series. Four probes = 8 of the 10 free custom metrics.
 */
export function cloudWatchAgentConfig(region: string, ipv6Only: boolean) {
  const dims = { AutoScalingGroupName: ASG_NAME };
  return {
    agent: {
      region,
      metrics_collection_interval: 300,
      omit_hostname: true,
      run_as_user: 'root',
      ...(ipv6Only ? { use_dualstack_endpoint: true } : {}),
    },
    metrics: {
      namespace: 'CWAgent',
      metrics_collected: {
        mem: { measurement: ['mem_used_percent'], append_dimensions: dims },
        disk: {
          measurement: ['used_percent'],
          resources: ['/'],
          drop_device: true,
          ignore_file_system_types: ['sysfs', 'devtmpfs', 'tmpfs', 'overlay'],
          append_dimensions: dims,
        },
      },
    },
    logs: {
      logs_collected: {
        files: {
          collect_list: [
            { file_path: '/var/log/ripe-atlas-bootstrap.log', log_group_name: NODE_LOG_GROUP, log_stream_name: '{instance_id}/bootstrap' },
            { file_path: '/var/log/probedash.log', log_group_name: NODE_LOG_GROUP, log_stream_name: '{instance_id}/probedash' },
          ],
        },
      },
    },
  };
}
