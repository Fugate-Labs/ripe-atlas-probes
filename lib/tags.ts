/** Tag keys used on every stack and on the resources an org tag policy checks. */
export const tagKeys = {
  project: 'Project',
  environment: 'Environment',
  component: 'Component',
  owner: 'Owner',
} as const;

/** Tag values; they come from config/env.json (see config/env.ts). */
export interface ResourceTags {
  project: string;
  environment: string;
  owner: string;
}
