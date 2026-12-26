# Security

Please report security problems privately through
[GitHub security advisories](https://github.com/Fugate-Labs/ripe-atlas-probes/security/advisories/new),
not in a public issue.

How this repo is protected:

- Pull requests run on GitHub-hosted runners with no secrets and no AWS access.
- Deploys run only on pushes to `main` in this repo, in the `production`
  environment. The AWS role trusts only that environment.
- The self-hosted runners refuse jobs from forks, from pull requests, from
  other branches and from untrusted actors.
- Account ids, the DNS zone and role ARNs are not in the repo. CI reads them
  from SSM at deploy time and masks them in logs.
