import assert from 'node:assert/strict';
import test from 'node:test';

import type { graphql } from '@octokit/graphql';

import {
  checkGraphqlAnswer,
  createGraphqlClient,
  describeFailure,
  type Page,
  readConnection,
} from './graphql.js';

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
    'HTTP 502: Bad Gateway; status 502, request id ABCD:1234, ' +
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

test('checkGraphqlAnswer throws for an answer with neither data nor errors, and logs nothing itself', () => {
  for (const data of [{ message: 'rate limited' }, { data: null }]) {
    const loggedLines: string[] = [];
    assert.throws(
      () =>
        checkGraphqlAnswer(
          { query: 'query { viewer { login } }' },
          { status: 200, headers: {}, data },
          (line) => loggedLines.push(line),
        ),
      (error: Error & { status?: number }) =>
        error.message === 'the answer has neither data nor errors' && error.status === 200,
    );
    assert.deepEqual(loggedLines, []);
  }
});

test('checkGraphqlAnswer logs an answer with errors and returns it, with or without data', () => {
  for (const data of [
    { data: null, errors: [{ message: 'Could not resolve to a Repository' }] },
    { data: { repository: null }, errors: [{ message: 'Field is missing' }] },
  ]) {
    const loggedLines: string[] = [];
    const answer = { status: 200, headers: {}, data };
    assert.equal(
      checkGraphqlAnswer({ query: 'query { repository { id } }' }, answer, (line) =>
        loggedLines.push(line),
      ),
      answer,
    );
    assert.equal(loggedLines.length, 1);
    assert.match(loggedLines[0]!, /^GraphQL answer has errors: /);
    assert.match(
      loggedLines[0]!,
      /status 200, request id -, query "query \{ repository \{ id \} \}"/,
    );
    assert.match(loggedLines[0]!, /body \{"data":/);
  }
});

test('checkGraphqlAnswer names every error of an answer, in order', () => {
  const loggedLines: string[] = [];
  const answer = {
    status: 200,
    headers: {},
    data: {
      data: null,
      errors: [
        { type: 'NOT_FOUND', message: 'Could not resolve to an issue' },
        { type: 'FORBIDDEN', message: 'Resource not accessible' },
        { type: 'RATE_LIMITED', message: 'API rate limit exceeded' },
      ],
    },
  };
  checkGraphqlAnswer({ query: 'query { repository { id } }' }, answer, (line) =>
    loggedLines.push(line),
  );
  assert.equal(loggedLines.length, 1);
  assert.match(
    loggedLines[0]!,
    /^GraphQL answer has errors: Could not resolve to an issue; Resource not accessible; API rate limit exceeded; status 200/,
  );
});

test('checkGraphqlAnswer logs an answer with an empty list of errors, which Octokit throws for', () => {
  const loggedLines: string[] = [];
  const answer = {
    status: 200,
    headers: {},
    data: { data: { viewer: { login: 'a' } }, errors: [] },
  };
  checkGraphqlAnswer({ query: 'query { viewer { login } }' }, answer, (line) =>
    loggedLines.push(line),
  );
  assert.equal(loggedLines.length, 1);
  assert.match(loggedLines[0]!, /GraphQL answer has errors: no message/);
});

test('checkGraphqlAnswer treats errors: null as no errors', () => {
  const loggedLines: string[] = [];
  const answer = {
    status: 200,
    headers: {},
    data: { data: { viewer: { login: 'a' } }, errors: null },
  };
  assert.equal(
    checkGraphqlAnswer({ query: 'query { viewer { login } }' }, answer, (line) =>
      loggedLines.push(line),
    ),
    answer,
  );
  assert.deepEqual(loggedLines, []);
});

test('a client logs the answer of a GraphQL request that GitHub answers with errors', async (t) => {
  t.mock.method(
    globalThis,
    'fetch',
    async () =>
      new Response(
        JSON.stringify({
          data: null,
          errors: [{ type: 'FORBIDDEN', message: 'Resource not accessible by integration' }],
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json', 'x-github-request-id': 'R:1' },
        },
      ),
  );
  const loggedLines: string[] = [];
  await assert.rejects(
    createGraphqlClient('test-token', (line) => loggedLines.push(line)).fetchViewerLogin(),
  );
  assert.equal(loggedLines.length, 1);
  assert.match(
    loggedLines[0]!,
    /^GraphQL answer has errors: Resource not accessible by integration/,
  );
  assert.match(loggedLines[0]!, /request id R:1/);
  assert.match(loggedLines[0]!, /"type":"FORBIDDEN"/);
});

test('checkGraphqlAnswer does not log NOT_FOUND for a request that accepts a partial answer', () => {
  const loggedLines: string[] = [];
  const answer = {
    status: 200,
    headers: {},
    data: {
      data: { repository: { issue: null } },
      errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to an issue' }],
    },
  };
  assert.equal(
    checkGraphqlAnswer(
      { query: 'query { repository { issue } }', request: { acceptsNotFound: true } },
      answer,
      (line) => loggedLines.push(line),
    ),
    answer,
  );
  assert.deepEqual(loggedLines, []);
});

test('checkGraphqlAnswer logs NOT_FOUND for a request that does not accept a partial answer', () => {
  const loggedLines: string[] = [];
  const answer = {
    status: 200,
    headers: {},
    data: {
      data: { repository: null },
      errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to a Repository' }],
    },
  };
  checkGraphqlAnswer({ query: 'query { repository { id } }' }, answer, (line) =>
    loggedLines.push(line),
  );
  assert.equal(loggedLines.length, 1);
  assert.match(loggedLines[0]!, /^GraphQL answer has errors: Could not resolve to a Repository/);
});

test('checkGraphqlAnswer logs NOT_FOUND when the partial answer has no data', () => {
  const loggedLines: string[] = [];
  const answer = {
    status: 200,
    headers: {},
    data: {
      data: null,
      errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to an issue' }],
    },
  };
  checkGraphqlAnswer(
    { query: 'query { repository { issue } }', request: { acceptsNotFound: true } },
    answer,
    (line) => loggedLines.push(line),
  );
  assert.equal(loggedLines.length, 1);
  assert.match(loggedLines[0]!, /^GraphQL answer has errors: Could not resolve to an issue/);
});

test('checkGraphqlAnswer logs another error of a partial answer', () => {
  const loggedLines: string[] = [];
  const answer = {
    status: 200,
    headers: {},
    data: {
      data: { repository: { issue: null } },
      errors: [
        { type: 'NOT_FOUND', message: 'Could not resolve to an issue' },
        { type: 'FORBIDDEN', message: 'Resource not accessible by integration' },
      ],
    },
  };
  checkGraphqlAnswer(
    { query: 'query { repository { issue } }', request: { acceptsNotFound: true } },
    answer,
    (line) => loggedLines.push(line),
  );
  assert.equal(loggedLines.length, 1);
  assert.match(
    loggedLines[0]!,
    /GraphQL answer has errors: Resource not accessible by integration/,
  );
});

test('checkGraphqlAnswer passes an answer with data and no errors without logging', () => {
  const loggedLines: string[] = [];
  const answer = { status: 200, headers: {}, data: { data: { viewer: { login: 'a' } } } };
  assert.equal(
    checkGraphqlAnswer({ query: 'query { viewer { login } }' }, answer, (line) =>
      loggedLines.push(line),
    ),
    answer,
  );
  assert.deepEqual(loggedLines, []);
});
