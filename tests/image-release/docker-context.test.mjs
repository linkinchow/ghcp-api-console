// node --test tests/image-release/docker-context.test.mjs  (no Docker needed)
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CONTEXT_VARIABLE, DEFAULT_CONTEXT, dockerContextName, isLocalDockerEndpoint, resolveDockerContext,
} from './docker-context.mjs';

test('context name defaults to `default`, as in the phase5/phase7 tests', () => {
  assert.equal(DEFAULT_CONTEXT, 'default');
  assert.equal(dockerContextName({}), 'default');
  assert.equal(dockerContextName({ [CONTEXT_VARIABLE]: '' }), 'default');
  assert.equal(dockerContextName({ [CONTEXT_VARIABLE]: 'desktop-linux' }), 'desktop-linux');
});

test('DOCKER_HOST and DOCKER_CONTEXT are refused, not ignored', () => {
  assert.throws(() => dockerContextName({ DOCKER_HOST: 'tcp://10.0.0.5:2375' }), /remote_docker_refused/);
  assert.throws(() => dockerContextName({ DOCKER_HOST: 'unix:///var/run/docker.sock' }), /remote_docker_refused/);
  assert.throws(() => dockerContextName({ DOCKER_CONTEXT: 'default' }), /remote_docker_refused/);
  assert.throws(() => dockerContextName({ DOCKER_CONTEXT: 'x', [CONTEXT_VARIABLE]: 'x' }), /remote_docker_refused/);
});

test('context names follow Docker’s rule; nothing that could become a CLI flag', () => {
  for (const bad of ['-H', '--host=tcp://x', 'a b', 'a/b', '.hidden', 'ctx;rm']) {
    assert.throws(() => dockerContextName({ [CONTEXT_VARIABLE]: bad }), /invalid context name/, bad);
  }
  for (const good of ['default', 'desktop-linux', 'wsl.engine_1', 'rootless+1']) {
    assert.equal(dockerContextName({ [CONTEXT_VARIABLE]: good }), good);
  }
});

test('only unix sockets and Windows named pipes count as local', () => {
  for (const local of ['unix:///var/run/docker.sock', 'unix:///run/user/1000/docker.sock',
    'npipe:////./pipe/docker_engine', 'npipe:////./pipe/dockerDesktopLinuxEngine']) {
    assert.equal(isLocalDockerEndpoint(local), true, local);
  }
  for (const remote of ['tcp://127.0.0.1:2375', 'tcp://10.0.0.5:2376', 'ssh://user@host', 'unix://relative.sock',
    'npipe:////remote-host/pipe/docker_engine', 'http://localhost:2375', '', undefined, null]) {
    assert.equal(isLocalDockerEndpoint(remote), false, String(remote));
  }
});

test('resolveDockerContext checks the inspected endpoint of the chosen context', () => {
  const seen = [];
  const inspect = (endpoint) => (name) => {
    seen.push(name);
    return endpoint;
  };
  assert.deepEqual(resolveDockerContext({}, inspect('unix:///var/run/docker.sock')),
    { name: 'default', endpoint: 'unix:///var/run/docker.sock' });
  assert.deepEqual(resolveDockerContext({ [CONTEXT_VARIABLE]: 'desktop-linux' },
    inspect('npipe:////./pipe/dockerDesktopLinuxEngine')),
  { name: 'desktop-linux', endpoint: 'npipe:////./pipe/dockerDesktopLinuxEngine' });
  assert.deepEqual(seen, ['default', 'desktop-linux']);
  assert.throws(() => resolveDockerContext({ [CONTEXT_VARIABLE]: 'remote' }, inspect('ssh://ops@build-host')),
    /remote_docker_refused: context remote endpoint ssh:\/\/ops@build-host/);
  assert.throws(() => resolveDockerContext({ [CONTEXT_VARIABLE]: 'tcp' }, inspect('tcp://127.0.0.1:2375')),
    /remote_docker_refused/);
  // The environment is checked before anything is inspected.
  assert.throws(() => resolveDockerContext({ DOCKER_HOST: 'tcp://x:2375' }, () => assert.fail('inspected')),
    /remote_docker_refused/);
});
