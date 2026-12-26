import * as path from 'path';
import { CfnOutput, CustomResource, Duration, RemovalPolicy, Stack, StackProps, Tags } from 'aws-cdk-lib';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as cr from 'aws-cdk-lib/custom-resources';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import { Construct } from 'constructs';
import { ack, ackCdkSingletons, ownLogGroupOnly } from '../nag';

/** One station on the dashboard: written to stations.json for the page. */
export interface DashboardStation {
  slug: string;
  label: string;
  region: string;
  /** RIPE probe id, null until the probe is registered. */
  probe: number | null;
  /** Pin used until RIPE reports the probe's own location. */
  lat: number;
  lon: number;
}

export interface ProbeDashboardProps extends StackProps {
  /** Physical bucket name; the probe stacks grant PutObject on it by name. */
  bucketName: string;
  stations: DashboardStation[];
  /**
   * Vanity name under this account's own subdomain of the org zone, e.g.
   * probes.internet-measurements.aws.fugate.dev. The zone is in the
   * management account; `dnsRoleArn` (made by the DNS provisioner) may change
   * only this account's subdomain. No new hosted zone: $0.
   */
  domain: { name: string; zoneId: string; dnsRoleArn: string };
  /**
   * Extra names outside the org zone, e.g. probes.fugate.dev (Cloudflare).
   * Each is a SAN and a CloudFront alias; its validation CNAME is added by hand
   * in that DNS, so a deploy that adds one waits until that record exists.
   */
  externalAliases?: readonly string[];
}

/**
 * Public RIPE Atlas probe dashboard (#93): a static page on S3 behind
 * CloudFront (OAC, private bucket). Each probe pushes probes/<slug>.json
 * every 10 minutes (lib/measurements/probe-dashboard/agent); the page polls it.
 * The deployment never prunes, so it leaves those files alone.
 */
export class ProbeDashboardStack extends Stack {
  constructor(scope: Construct, id: string, props: ProbeDashboardProps) {
    super(scope, id, props);

    // S3 server access logs and CloudFront standard logs (legacy S3 delivery:
    // S3 storage only). 90 days, then gone, so this stays at cents.
    const accessLogs = new s3.Bucket(this, 'AccessLogs', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED, // CloudFront log delivery can't use SSE-KMS
      enforceSSL: true,
      // CloudFront legacy logging writes with an ACL grant.
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_PREFERRED,
      lifecycleRules: [{ expiration: Duration.days(90) }, { abortIncompleteMultipartUploadAfter: Duration.days(1) }],
    });
    ack(accessLogs, {
      'AwsSolutions-S1': 'This is the access-log bucket; logging it into itself would loop',
    });

    const bucket = new s3.Bucket(this, 'Site', {
      bucketName: props.bucketName,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      enforceSSL: true,
      serverAccessLogsBucket: accessLogs,
      serverAccessLogsPrefix: 's3/site/',
      lifecycleRules: [{ abortIncompleteMultipartUploadAfter: Duration.days(1) }],
    });

    // Certificate (free) validated by a record in the management account's
    // zone. CloudFormation cannot write it across accounts, so ValidationRecord
    // does, in parallel with the certificate's wait.
    const cert = new acm.Certificate(this, 'Cert', {
      domainName: props.domain.name,
      subjectAlternativeNames: [...(props.externalAliases ?? [])],
      validation: acm.CertificateValidation.fromDns(),
    });
    const fnLogs = new logs.LogGroup(this, 'DnsLogs', {
      logGroupName: '/aws/lambda/probe-dashboard-dns',
      retention: logs.RetentionDays.INFINITE, // org default from the account baseline
      removalPolicy: RemovalPolicy.DESTROY,
    });
    Tags.of(fnLogs).add('fugate:retention', 'baseline');
    const fn = new lambda.Function(this, 'Dns', {
      functionName: 'probe-dashboard-dns',
      description: 'Probe dashboard: ACM validation record in the org zone (cross-account)',
      runtime: lambda.Runtime.PYTHON_3_15,
      architecture: lambda.Architecture.ARM_64,
      handler: 'dns.handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '..', '..', 'lambda', 'probe_dashboard_dns'), {
        exclude: ['__pycache__', '*.pyc'],
      }),
      timeout: Duration.minutes(14),
      memorySize: 128,
      logGroup: fnLogs,
      environment: { DNS_ROLE_ARN: props.domain.dnsRoleArn, ZONE_ID: props.domain.zoneId },
    });
    ownLogGroupOnly(fn, fnLogs);
    fn.addToRolePolicy(new iam.PolicyStatement({
      sid: 'FindCertificate',
      actions: ['acm:ListCertificates', 'acm:DescribeCertificate'],
      resources: ['*'], // ListCertificates takes no resource; the ARN is not known before the certificate exists
    }));
    fn.addToRolePolicy(new iam.PolicyStatement({
      sid: 'OrgZoneSubdomain', actions: ['sts:AssumeRole'], resources: [props.domain.dnsRoleArn],
    }));
    ack(fn, {
      'AwsSolutions-IAM5': 'acm:ListCertificates/DescribeCertificate: the certificate ARN is unknown until it exists; read-only',
      'AwsSolutions-L1': 'PYTHON_3_15 is the repo-wide runtime',
    });
    const provider = new cr.Provider(this, 'DnsProvider', { onEventHandler: fn });
    ack(provider, {
      'AwsSolutions-IAM4': 'aws-cdk-lib Provider framework role (CDK-owned)',
      'AwsSolutions-IAM5': 'aws-cdk-lib Provider framework: invoke the onEvent function and its versions',
      'AwsSolutions-L1': 'aws-cdk-lib picks the Provider framework runtime',
    });
    new CustomResource(this, 'ValidationRecord', {
      serviceToken: provider.serviceToken,
      properties: { DomainName: props.domain.name },
    });

    const cdn = new cloudfront.Distribution(this, 'Cdn', {
      comment: 'RIPE Atlas probe dashboard',
      domainNames: [props.domain.name, ...(props.externalAliases ?? [])],
      certificate: cert,
      minimumProtocolVersion: cloudfront.SecurityPolicyProtocol.TLS_V1_2_2021,
      priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
      defaultRootObject: 'index.html',
      enableIpv6: true,
      enableLogging: true,
      logBucket: accessLogs,
      logFilePrefix: 'cloudfront/',
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(bucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        // Objects set their own Cache-Control (probe files: max-age=60).
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        responseHeadersPolicy: cloudfront.ResponseHeadersPolicy.SECURITY_HEADERS,
      },
    });
    ack(cdn, {
      'AwsSolutions-CFR1': 'Public dashboard for anyone; nothing to geo-fence',
      'AwsSolutions-CFR2': 'No WAF: a web ACL is $5+/mo pay-as-you-go, and the $0 CloudFront Free plan that '
        + 'includes WAF does not allow access logs. Static public files, served read-only from cache',
    });

    new s3deploy.BucketDeployment(this, 'Deploy', {
      sources: [
        s3deploy.Source.asset(path.join(__dirname, 'probe-dashboard', 'site')),
        s3deploy.Source.jsonData('stations.json', props.stations),
      ],
      destinationBucket: bucket,
      // Short cache: a deploy shows up within a minute even without the invalidation.
      cacheControl: [s3deploy.CacheControl.maxAge(Duration.minutes(1))],
      distribution: cdn,
      distributionPaths: ['/index.html', '/stations.json', '/dots.json', '/'],
      // probes/*.json belong to the probes; never delete them on deploy.
      prune: false,
    });
    ackCdkSingletons(this, 'Custom::CDKBucketDeployment', {
      'AwsSolutions-IAM4': 'aws-cdk-lib BucketDeployment handler role (CDK-owned)',
      'AwsSolutions-IAM5': 'aws-cdk-lib BucketDeployment policy: s3 object actions on the asset and site buckets, '
        + 'CloudFront invalidation (no resource-level scoping)',
      'AwsSolutions-L1': 'aws-cdk-lib picks the BucketDeployment runtime; it moves with CDK upgrades',
    });

    // A and AAAA aliases in the org zone, through the same subdomain-only role.
    const change = (action: string) => ({
      service: 'Route53',
      action: 'changeResourceRecordSets',
      assumedRoleArn: props.domain.dnsRoleArn,
      parameters: {
        HostedZoneId: props.domain.zoneId,
        ChangeBatch: {
          Changes: ['A', 'AAAA'].map((type) => ({
            Action: action,
            ResourceRecordSet: {
              Name: props.domain.name, Type: type,
              // Z2FDTNDATAQYW2: the fixed hosted zone id of every CloudFront distribution.
              AliasTarget: { DNSName: cdn.distributionDomainName, HostedZoneId: 'Z2FDTNDATAQYW2', EvaluateTargetHealth: false },
            },
          })),
        },
      },
      physicalResourceId: cr.PhysicalResourceId.of(`alias-${props.domain.name}`),
    });
    new cr.AwsCustomResource(this, 'Alias', {
      onCreate: change('UPSERT'),
      onUpdate: change('UPSERT'),
      onDelete: change('DELETE'),
      policy: cr.AwsCustomResourcePolicy.fromStatements([
        new iam.PolicyStatement({ actions: ['sts:AssumeRole'], resources: [props.domain.dnsRoleArn] }),
      ]),
      installLatestAwsSdk: false,
    });
    ackCdkSingletons(this, 'AWS679f53fac002430cb0da5b7982bd2287', {
      'AwsSolutions-IAM4': 'aws-cdk-lib AwsCustomResource handler role (CDK-owned)',
      'AwsSolutions-L1': 'aws-cdk-lib picks the AwsCustomResource runtime',
    });

    new CfnOutput(this, 'Url', { value: `https://${props.domain.name}/` });
    new CfnOutput(this, 'CloudFrontUrl', { value: `https://${cdn.distributionDomainName}/` });
  }
}
