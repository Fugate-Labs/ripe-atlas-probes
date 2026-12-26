import * as fs from 'fs';
import * as path from 'path';
import { loadEnv, parseEnv } from '../../config/env';

const EXAMPLE = path.join(__dirname, '../../config/env.example.json');
const example = () => JSON.parse(fs.readFileSync(EXAMPLE, 'utf8'));

test('the example config is valid', () => {
  expect(loadEnv(EXAMPLE).account).toBe('111111111111');
});

test('a missing file says how to make one', () => {
  expect(() => loadEnv('/nonexistent/env.json')).toThrow(/env\.example\.json/);
});

test.each([
  ['schema', (c: any) => { c.schema = 2; }, /schema must be 1/],
  ['account', (c: any) => { c.account = '123'; }, /12 digits/],
  ['log bucket', (c: any) => { delete c.logBucketNames['us-west-1']; }, /logBucketNames\.us-west-1/],
  ['dns role', (c: any) => { c.dns.roleArn = ''; }, /dns\.roleArn/],
  ['owner tag', (c: any) => { delete c.tags.owner; }, /tags\.owner/],
])('rejects a bad %s', (_name, mutate, msg) => {
  const c = example();
  mutate(c);
  expect(() => parseEnv(c)).toThrow(msg);
});

test('no real account id is committed', () => {
  // The example and the code use fake ids only; real ones live in env.json.
  const fakes = new Set(['111111111111', '222222222222', '333333333333']);
  const ids = fs.readFileSync(EXAMPLE, 'utf8').match(/\d{12}/g) ?? [];
  for (const id of ids) expect(fakes.has(id)).toBe(true);
});
