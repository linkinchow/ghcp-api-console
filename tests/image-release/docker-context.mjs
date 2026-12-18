// Docker context for the release-qualification scripts. Every Docker command passes `--context <name>` explicitly.
//
// The name comes from RELEASE_QUALIFICATION_DOCKER_CONTEXT and defaults to `default`, as in tests/enterprise-phase5
// and tests/enterprise-phase7: on Linux/WSL that is the local Docker Engine (unix:///var/run/docker.sock); on Windows
// with Docker Desktop it is npipe:////./pipe/docker_engine, which Docker Desktop also serves. To keep using Docker
// Desktop's own context, set RELEASE_QUALIFICATION_DOCKER_CONTEXT=desktop-linux.
//
// Only a local engine is accepted: DOCKER_HOST and DOCKER_CONTEXT in the caller's environment are refused (not just
// ignored), and the chosen context's endpoint must be a unix socket or a Windows named pipe — never tcp://, ssh://
// or anything else. `default` cannot be redefined through DOCKER_CONFIG, and with DOCKER_HOST refused it always means
// the platform's local socket or pipe.
import { spawnSync } from 'node:child_process';

export const CONTEXT_VARIABLE = 'RELEASE_QUALIFICATION_DOCKER_CONTEXT';
export const DEFAULT_CONTEXT = 'default';
// Docker's own rule for context names.
const NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.+-]*$/;

/** The context name to use; throws when the caller's environment could point Docker elsewhere. */
export function dockerContextName(env = process.env) {
  if (env.DOCKER_HOST) throw new Error('remote_docker_refused: unset DOCKER_HOST');
  if (env.DOCKER_CONTEXT) throw new Error(`remote_docker_refused: unset DOCKER_CONTEXT (use ${CONTEXT_VARIABLE})`);
  const name = env[CONTEXT_VARIABLE] || DEFAULT_CONTEXT;
  if (!NAME_PATTERN.test(name)) throw new Error(`${CONTEXT_VARIABLE}: invalid context name`);
  return name;
}

/** True for a local unix socket (unix:///path) or Windows named pipe (npipe:////./pipe/name). */
export function isLocalDockerEndpoint(host) {
  if (typeof host !== 'string') return false;
  return /^unix:\/\/\/[^\s]+$/.test(host) || /^npipe:\/\/\/\/\.\/pipe\/[A-Za-z0-9_.-]+$/.test(host);
}

/** Reads the context's Docker endpoint with `docker context inspect` (no daemon connection). */
export function inspectDockerEndpoint(name, env = process.env) {
  const result = spawnSync('docker', ['context', 'inspect', name, '--format', '{{json .Endpoints.docker.Host}}'], {
    encoding: 'utf8', timeout: 30_000, shell: false, env,
  });
  if (result.status !== 0) {
    throw new Error(`docker_context_unavailable: ${name}: ${(result.stderr || result.stdout || '').trim().slice(0, 300)}`);
  }
  return JSON.parse(result.stdout.trim());
}

/**
 * Validates the environment and the context's endpoint; returns { name, endpoint }. `inspect` is injectable for tests.
 */
export function resolveDockerContext(env = process.env, inspect = inspectDockerEndpoint) {
  const name = dockerContextName(env);
  const endpoint = inspect(name, env);
  if (!isLocalDockerEndpoint(endpoint)) {
    throw new Error(`remote_docker_refused: context ${name} endpoint ${endpoint} is not a local socket or pipe`);
  }
  return { name, endpoint };
}
