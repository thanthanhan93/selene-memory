import { test } from 'node:test';
import assert from 'node:assert/strict';
import { groupOfProject } from './lib/groups.mjs';

const groups = [{ name: 'team', repos: ['/work/alpha', '/work/beta/'], bots: [] }, { name: 'other', repos: ['/x/gamma'], bots: [] }];

test('a project belongs to the group that lists a repo folder of that name, else to none', () => {
  assert.equal(groupOfProject('alpha', groups), 'team');
  assert.equal(groupOfProject('gamma', groups), 'other');
  assert.equal(groupOfProject('delta', groups), '');
  assert.equal(groupOfProject('alpha', []), '');
});
