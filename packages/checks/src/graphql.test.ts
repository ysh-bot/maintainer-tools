import assert from 'node:assert/strict';
import test from 'node:test';

import type { graphql } from '@octokit/graphql';

import { describeFailure, type Page, readConnection, requireAnswerData } from './graphql.js';

// A stub of the GraphQL client that answers each request with the next older
// page of `pages`, and records the cursor that each request sent.
function pagedStub(field: string, pages: Page<number>[]) {
  const cursors: Array<string | undefined> = [];
  const gql = async (_query: string, vars: { cursor?: string }) => {
    cursors.push(vars.cursor);
    const page = pages[cursors.length - 1];
    return { node: page ? { [field]: page } : null };
  };
  return { gql: gql as unknown as typeof graphql, cursors };
}

const SPEC = { field: 'comments', nodeFields: 'id' };
const HOLDER = { type: 'PullRequest' as const, id: 'PR_1' };

test('readConnection sends no request when the newest page is the oldest', async () => {
  const { gql, cursors } = pagedStub('comments', []);
  const newestPage: Page<number> = {
    totalCount: 2,
    pageInfo: { hasPreviousPage: false, startCursor: 'c0' },
    nodes: [1, 2],
  };
  assert.deepEqual(await readConnection(gql, HOLDER, SPEC, newestPage), [1, 2]);
  assert.deepEqual(cursors, []);
});

test('readConnection reads older pages back to the oldest, keeping chronological order', async () => {
  // Each request asks for the page before the start cursor of the last page.
  const pages: Page<number>[] = [
    { totalCount: 7, pageInfo: { hasPreviousPage: true, startCursor: 'c2' }, nodes: [4, 5] },
    { totalCount: 7, pageInfo: { hasPreviousPage: false, startCursor: 'c3' }, nodes: [1, 2, 3] },
  ];
  const { gql, cursors } = pagedStub('comments', pages);
  const newestPage: Page<number> = {
    totalCount: 7,
    pageInfo: { hasPreviousPage: true, startCursor: 'c1' },
    nodes: [6, 7],
  };
  assert.deepEqual(await readConnection(gql, HOLDER, SPEC, newestPage), [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(cursors, ['c1', 'c2']);
});

test('readConnection fails when the holder is absent, so no list is read as complete', async () => {
  const { gql } = pagedStub('comments', []);
  const newestPage: Page<number> = {
    totalCount: 2,
    pageInfo: { hasPreviousPage: true, startCursor: 'c0' },
    nodes: [1],
  };
  await assert.rejects(readConnection(gql, HOLDER, SPEC, newestPage), /no comments for PR_1/);
});

test('readConnection fails when GitHub reports an older page without a cursor', async () => {
  const { gql, cursors } = pagedStub('comments', []);
  const newestPage: Page<number> = {
    totalCount: 2,
    pageInfo: { hasPreviousPage: true, startCursor: null },
    nodes: [1],
  };
  await assert.rejects(readConnection(gql, HOLDER, SPEC, newestPage), /without a cursor/);
  assert.deepEqual(cursors, []);
});

test('readConnection fails when the nodes it reads are fewer than GitHub counts', async () => {
  // GitHub counts three nodes but reports no older page, so a node is missing.
  const { gql } = pagedStub('comments', []);
  const newestPage: Page<number> = {
    totalCount: 3,
    pageInfo: { hasPreviousPage: false, startCursor: 'c0' },
    nodes: [2, 3],
  };
  await assert.rejects(readConnection(gql, HOLDER, SPEC, newestPage), /counts 3 nodes/);
});

test('describeFailure names the request and the answer that GitHub gave', () => {
  const error = Object.assign(new Error('HTTP 502: Bad Gateway'), {
    status: 502,
    response: {
      status: 502,
      headers: { 'x-github-request-id': 'ABCD:1234' },
      data: { message: 'Bad Gateway' },
    },
  });
  assert.equal(
    describeFailure(
      {
        query: '\n  query ListPRs($owner: String!) {\n    repository { id }\n  }',
        variables: { owner: 'jaegertracing' },
      },
      error,
    ),
    'GraphQL request failed: HTTP 502: Bad Gateway; status 502, request id ABCD:1234, ' +
      'query "query ListPRs($owner: String!) {", variables {"owner":"jaegertracing"}, ' +
      'body {"message":"Bad Gateway"}',
  );
});

test('describeFailure keeps the body that an error carries without an answer', () => {
  const error = Object.assign(new Error('Something went wrong'), { data: { errors: [{}] } });
  assert.match(
    describeFailure({ query: 'query { viewer { login } }' }, error),
    /status -, request id -, .*body \{"errors":\[\{\}\]\}$/,
  );
});

test('requireAnswerData reports an answer with neither data nor errors as a failure', () => {
  assert.throws(
    () => requireAnswerData({ status: 200, headers: {}, data: { message: 'rate limited' } }),
    (error: Error & { status?: number }) =>
      error.message === 'the answer has neither data nor errors' && error.status === 200,
  );
  const answer = { status: 200, headers: {}, data: { data: { viewer: { login: 'a' } } } };
  assert.equal(requireAnswerData(answer), answer);
});
