import * as fs from 'fs';
import * as path from 'path';
import { regions } from './probes';

/**
 * Account-specific settings, kept out of git. CI writes config/env.json from
 * one SSM parameter that the org's infra repo publishes (scripts/fetch-env.sh).
 * To deploy into your own account, copy config/env.example.json and fill it in.
 */
export interface EnvConfig {
  schema: 1;
  /** Account the probes and dashboard run in. */
  account: string;
  /** Region of the dashboard (S3 + CloudFront certificate). */
  homeRegion: string;
  /** Existing S3 bucket per Region for VPC flow logs and Route 53 query logs. */
  logBucketNames: Record<string, string>;
  /**
   * DNS: <host>.<label>.<domain> names live in `zoneId`, another account's
   * hosted zone. `roleArn` may change only this account's subdomain.
   */
  dns: { domain: string; label: string; zoneId: string; roleArn: string };
  /** Tag values (keys: lib/tags.ts). */
  tags: { project: string; environment: string; owner: string };
}

export const ENV_FILE = process.env.PROBES_ENV_FILE
  ?? path.join(__dirname, 'env.json');

const fail = (file: string, why: string): never => {
  throw new Error(`${file}: ${why}. Copy config/env.example.json to config/env.json, `
    + 'or run scripts/fetch-env.sh, or point PROBES_ENV_FILE at a filled-in copy.');
};

const str = (file: string, v: unknown, name: string): string => {
  if (typeof v !== 'string' || v === '') fail(file, `${name} must be a non-empty string`);
  return v as string;
};

export function parseEnv(raw: unknown, file = 'env.json'): EnvConfig {
  const c = raw as EnvConfig;
  if (!c || typeof c !== 'object') fail(file, 'not a JSON object');
  if (c.schema !== 1) fail(file, `schema must be 1, got ${JSON.stringify(c.schema)}`);
  if (!/^\d{12}$/.test(str(file, c.account, 'account'))) fail(file, 'account must be 12 digits');
  str(file, c.homeRegion, 'homeRegion');
  for (const r of regions) str(file, c.logBucketNames?.[r], `logBucketNames.${r}`);
  for (const k of ['domain', 'label', 'zoneId', 'roleArn'] as const) str(file, c.dns?.[k], `dns.${k}`);
  for (const k of ['project', 'environment', 'owner'] as const) str(file, c.tags?.[k], `tags.${k}`);
  return c;
}

export function loadEnv(file = ENV_FILE): EnvConfig {
  if (!fs.existsSync(file)) fail(file, 'not found');
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    fail(file, `not valid JSON (${(e as Error).message})`);
  }
  return parseEnv(raw, file);
}
