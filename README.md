# RIPE Atlas probes on AWS

Always-on [RIPE Atlas](https://atlas.ripe.net/) software probes, one per US
AWS Region, on single-node Spot Auto Scaling groups, plus a public status
dashboard: [probes.fugate.dev](https://probes.fugate.dev).

Everything is AWS CDK (TypeScript) with two small Python Lambdas. It costs
cents a month per probe at list price: IPv6-only, no NAT, no public IPv4.

## Architecture

![RIPE Atlas probe fleet: live architecture](https://github.com/Fugate-Labs/ripe-atlas-probes/raw/stats/architecture.svg)

Rebuilt every hour by `.github/workflows/diagram.yml` from `config/probes.ts`
and the public RIPE Atlas API, and published to the `stats` branch
(`just diagram` renders it locally).

## Stacks

| Stack | Region | Slug | RIPE probe |
|---|---|---|---|
| `RipeAtlasProbe` | us-east-2 | `use2` | [1019936](https://atlas.ripe.net/probes/1019936/) |
| `RipeAtlasProbeUse1` | us-east-1 | `use1` | [1020049](https://atlas.ripe.net/probes/1020049/) |
| `RipeAtlasProbeUsw1` | us-west-1 | `usw1` | [1020050](https://atlas.ripe.net/probes/1020050/) |
| `RipeAtlasProbeUsw2` | us-west-2 | `usw2` | [1020051](https://atlas.ripe.net/probes/1020051/) |
| `ProbeDashboard` | us-east-1 | | S3 + CloudFront |

Every probe is IPv6-only (`ipv6Only: false` in `config/probes.ts` gives a
dual-stack probe with one public IPv4). See
`lib/measurements/ripe-atlas-probe-stack.ts` for the design and
`lib/measurements/ripe-atlas/bootstrap.sh` for what a node does at boot.

Each node also runs:

- the CloudWatch agent: `mem_used_percent` and `disk_used_percent` for `/`,
  5-minute, keyed by `AutoScalingGroupName` only; bootstrap and
  dashboard-agent logs in `/measurements/ripe-atlas/node`.
- the dashboard agent (`lib/measurements/probe-dashboard/agent`): per-peer
  nftables counters, named with RIPEstat, pushed to `probes/<slug>.json`
  every 10 minutes.

### Recovery

| Event | What happens |
|---|---|
| Spot interruption | ASG launches a new node in any AZ/pool; it restores the key from SSM |
| Probe keeps crashing | systemd gives up after 5 starts in 15 min and powers off; the node is replaced |
| Boot fails before the probe starts | the node powers off after 10 min and is replaced |
| CloudWatch or dashboard agent fails | logged as a WARNING; the probe keeps running |
| Node is 14 days old | replaced with the newest AL2023 minimal AMI and probe package |
| No Spot capacity for 15 min | `ripe-atlas-capacity` sets OnDemandBaseCapacity=1; the next launch is On-Demand |
| On-Demand node 30+ min old, Spot placement score >= 7 | sets it back to 0 and terminates the On-Demand node; a Spot node replaces it |
| Sunday 14:00 UTC | State Manager association `ripe-atlas-probe-updates` upgrades the probe package |

The probe identity is `/measurements/ripe-atlas/probe-identity` (SecureString)
in each Region. It is not in CloudFormation and survives stack deletion.
Deleting it makes the next node a new, unregistered probe.

## Probe dashboard

Private S3 bucket `fugate-probe-dashboard-<account>` behind CloudFront (OAC).
The page (`lib/measurements/probe-dashboard/site`) reads `stations.json`
(made from config at deploy) and each `probes/<slug>.json`. The deploy never
prunes, so it leaves the probe files alone. The public files hold no IPs,
instance types, purchase model or zones; Region and uptime are shown.

Globe styling is inspired by the SecKC MHN dashboard (ax0n and Wintel, 2017);
all code here is original, with credit in the page's info drawer.

## Config

| File | Holds | In git |
|---|---|---|
| `config/probes.ts` | probes, instance types, dashboard names | yes |
| `config/network-regions.ts` | AZ IDs (the same in every account) | yes |
| `config/env.json` | account id, log buckets, DNS zone and role, tag values | **no** |
| `config/env.example.json` | fake values with the same shape | yes |

The schema and its checks are in `config/env.ts`.

## Deploy into your own account

What the stacks expect to exist already:

- an S3 bucket per Region for VPC flow logs and Route 53 query logs
  (`logBucketNames`);
- a Route 53 hosted zone (`dns.zoneId`, any account) and an IAM role
  (`dns.roleArn`) the nodes and the dashboard can assume to write records
  under `<label>.<domain>`;
- CDK bootstrap in each Region.

Then:

```sh
npm ci
cp config/env.example.json config/env.json   # fill in your values
scripts/ci/run.sh                            # local checks, uses the example config
npx cdk deploy --all --profile <your-profile>
```

The org that runs these probes publishes `config/env.json` as one SSM
parameter; `scripts/fetch-env.sh --profile <your-profile>` writes it.

### Register each probe (once per Region)

1. After the first deploy, read the public key the node stored:

   ```sh
   aws ssm get-parameter --profile <your-profile> --region <region> \
     --name /measurements/ripe-atlas/probe-key-pub --query Parameter.Value --output text
   ```

2. Register it at <https://atlas.ripe.net/register/swprobe> with the Region's
   location. Turn on disconnect emails.
3. Put the new probe id in `config/probes.ts` (`probes[].probeId`) so the
   dashboard links it.

## CI and deploys

- `ci.yml`: every PR and push, GitHub-hosted, no secrets, no AWS.
- `deploy.yml`: pushes to `main` only, in the `production` environment, on
  the owner's self-hosted runners, through one OIDC role. See `SECURITY.md`.

## License

See [LICENSE.md](LICENSE.md).
