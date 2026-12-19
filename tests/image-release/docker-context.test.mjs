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

// The runners only put snake_case fixture failures in their reports.
const refused = { message: 'remote_docker_refused', fixtureFailure: true };

test('DOCKER_HOST and DOCKER_CONTEXT are refused, not ignored', () => {
  assert.throws(() => dockerContextName({ DOCKER_HOST: 'tcp://10.0.0.5:2375' }), { ...refused, detail: /DOCKER_HOST/ });
  assert.throws(() => dockerContextName({ DOCKER_HOST: 'unix:///var/run/docker.sock' }), refused);
  assert.throws(() => dockerContextName({ DOCKER_CONTEXT: 'default' }), { ...refused, detail: /DOCKER_CONTEXT/ });
  assert.throws(() => dockerContextName({ DOCKER_CONTEXT: 'x', [CONTEXT_VARIABLE]: 'x' }), refused);
});

test('context names follow Docker’s rule; nothing that could become a CLI flag', () => {
  for (const bad of ['-H', '--host=tcp://x', 'a b', 'a/b', '.hidden', 'ctx;rm']) {
    assert.throws(() => dockerContextName({ [CONTEXT_VARIABLE]: bad }),
      { message: 'docker_context_invalid', fixtureFailure: true }, bad);
  }
  for (const good of ['default', 'desktop-linux', 'wsl.engine_1', 'rootless+1']) {
    assert.equal(dockerContextName({ [CONTEXT_VARIABLE]: good }), good);
  }
});

test('local means a unix socket on Linux/macOS and a local named pipe on Windows', () => {
  for (const socket of ['unix:///var/run/docker.sock', 'unix:///run/user/1000/docker.sock']) {
    assert.equal(isLocalDockerEndpoint(socket, 'linux'), true, socket);
    assert.equal(isLocalDockerEndpoint(socket, 'win32'), false, socket);
  }
  for (const pipe of ['npipe:////./pipe/docker_engine', 'npipe:////./pipe/dockerDesktopLinuxEngine']) {
    assert.equal(isLocalDockerEndpoint(pipe, 'win32'), true, pipe);
    // Docker Desktop's context left behind in WSL: a pipe means nothing on Linux.
    assert.equal(isLocalDockerEndpoint(pipe, 'linux'), false, pipe);
  }
  for (const remote of ['tcp://127.0.0.1:2375', 'tcp://10.0.0.5:2376', 'ssh://user@host', 'unix://relative.sock',
    'npipe:////remote-host/pipe/docker_engine', 'http://localhost:2375', '', undefined, null]) {
    assert.equal(isLocalDockerEndpoint(remote, 'linux'), false, String(remote));
    assert.equal(isLocalDockerEndpoint(remote, 'win32'), false, String(remote));
  }
});

test('resolveDockerContext checks the inspected endpoint of the chosen context', () => {
  const seen = [];
  const inspect = (endpoint) => (name) => {
    seen.push(name);
    return endpoint;
  };
  assert.deepEqual(resolveDockerContext({}, inspect('unix:///var/run/docker.sock'), 'linux'),
    { name: 'default', endpoint: 'unix:///var/run/docker.sock' });
  const desktop = { [CONTEXT_VARIABLE]: 'desktop-linux' };
  assert.deepEqual(resolveDockerContext(desktop, inspect('npipe:////./pipe/dockerDesktopLinuxEngine'), 'win32'),
    { name: 'desktop-linux', endpoint: 'npipe:////./pipe/dockerDesktopLinuxEngine' });
  assert.deepEqual(seen, ['default', 'desktop-linux']);
  assert.throws(() => resolveDockerContext(desktop, inspect('npipe:////./pipe/dockerDesktopLinuxEngine'), 'linux'),
    { ...refused,
      detail: 'context desktop-linux has endpoint npipe:////./pipe/dockerDesktopLinuxEngine, not a local unix socket' });
  assert.throws(() => resolveDockerContext({ [CONTEXT_VARIABLE]: 'remote' }, inspect('ssh://ops@build-host'), 'linux'),
    { ...refused, detail: /ssh:\/\/ops@build-host/ });
  assert.throws(() => resolveDockerContext({ [CONTEXT_VARIABLE]: 'tcp' }, inspect('tcp://127.0.0.1:2375'), 'win32'),
    refused);
  // The environment is checked before anything is inspected.
  assert.throws(() => resolveDockerContext({ DOCKER_HOST: 'tcp://x:2375' }, () => assert.fail('inspected')), refused);
});
