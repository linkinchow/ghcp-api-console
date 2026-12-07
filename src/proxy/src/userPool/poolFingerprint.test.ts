import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import type { PoolConnection } from 'mysql2/promise';
import type { PoolConfig } from './config.js';
import {
  legacyPoolConfigFingerprints,
  poolConfigFingerprint,
  singleEnterprisePoolConfigFingerprint,
  upgradePoolConfigFingerprint,
} from './mysqlMigrations.js';

// These tests run without MySQL and never access any network.
const options: PoolConfig = {
  enabled: true, accountDomain: 'synthetic.example.test', idleTarget: 2, maxAccounts: 50,
  leaseSeconds: 3600, provisionalSeconds: 300, pollMs: 5000, prewarmConcurrency: 2,
  retryAfterSeconds: 30, warmupModel: 'synthetic-new', requestTimeoutMs: 120000,
};

/** The enterprise-v1/08 formula of earlier images, written out independently. */
function earlierImageFingerprint(config: PoolConfig): string {
  const { idleTarget: _i, maxAccounts: _m, leaseSeconds: _l, enabled: _e, callerDomain: _c, accountDomain: _d,
    ...invariants } = { loginMaxPending: 5, ...config };
  return createHash('sha256')
    .update(JSON.stringify(Object.entries(invariants).sort(([a], [b]) => a.localeCompare(b))))
    .digest('hex');
}

/** One `user_pool_settings` row behind a connection that implements the two statements the step issues. */
function settings(stored: string | undefined) {
  const state = { stored, updates: 0, beforeUpdate: undefined as (() => void) | undefined };
  const connection = {
    async query(sql: string, values?: unknown[]): Promise<unknown[]> {
      if (/^\s*SELECT config_fingerprint/.test(sql)) {
        return [state.stored === undefined ? [] : [{ config_fingerprint: state.stored }]];
      }
      assert.match(sql, /UPDATE user_pool_settings\s+SET config_fingerprint = \?\s+WHERE id = 1\s+AND config_fingerprint = \?/);
      state.beforeUpdate?.();
      const [next, expected] = values as [string, string];
      if (state.stored !== expected) return [{ affectedRows: 0 }];
      state.stored = next;
      state.updates++;
      return [{ affectedRows: 1 }];
    },
  } as unknown as PoolConnection;
  return { state, connection };
}

test('the pool fingerprint no longer covers the warmup model or POOL_WARMUP_MODEL_PREVIOUS', () => {
  const current = poolConfigFingerprint(options);
  assert.equal(poolConfigFingerprint({ ...options, warmupModel: 'synthetic-other' }), current);
  assert.equal(poolConfigFingerprint({ ...options, warmupModel: 'a,b' }), current);
  assert.equal(poolConfigFingerprint({ ...options, previousWarmupModels: ['synthetic-old'] }), current);
  assert.equal(poolConfigFingerprint({ ...options, accountDomain: 'other.example.test' }), current);
  assert.notEqual(poolConfigFingerprint({ ...options, pollMs: 6000 }), current, 'other invariants still count');
  assert.notEqual(current, earlierImageFingerprint(options));
});

test('legacy fingerprints equal the earlier formula for the configured value, each entry and each previous model', () => {
  const config = { ...options, warmupModel: 'synthetic-new, synthetic-old', previousWarmupModels: ['synthetic-older'] };
  assert.deepEqual(legacyPoolConfigFingerprints(config), ['synthetic-new, synthetic-old', 'synthetic-new',
    'synthetic-old', 'synthetic-older'].map((warmupModel) => earlierImageFingerprint({ ...options, warmupModel })));
  assert.deepEqual(legacyPoolConfigFingerprints(options), [earlierImageFingerprint(options)]);
  assert.equal(singleEnterprisePoolConfigFingerprint(options), createHash('sha256').update(JSON.stringify(
    Object.entries({ ...options, loginMaxPending: 5 }).filter(([key]) =>
      !['idleTarget', 'maxAccounts', 'leaseSeconds', 'enabled'].includes(key))
      .sort(([a], [b]) => a.localeCompare(b)))).digest('hex'));
});

test('a stored current fingerprint or a fresh pool is left alone', async () => {
  for (const stored of [poolConfigFingerprint(options), undefined]) {
    const f = settings(stored);
    await upgradePoolConfigFingerprint(f.connection, options);
    assert.equal(f.state.updates, 0);
    assert.equal(f.state.stored, stored);
  }
});

test('the legacy fingerprint of the configured warmup model is rewritten to the current one', async () => {
  const f = settings(earlierImageFingerprint(options));
  await upgradePoolConfigFingerprint(f.connection, options);
  assert.equal(f.state.stored, poolConfigFingerprint(options));
  assert.equal(f.state.updates, 1);
});

test('POOL_WARMUP_MODEL_PREVIOUS lets one rollout change the model and upgrade the fingerprint', async () => {
  const stored = earlierImageFingerprint({ ...options, warmupModel: 'synthetic-old' });
  const changed = { ...options, warmupModel: 'synthetic-new' };
  await assert.rejects(upgradePoolConfigFingerprint(settings(stored).connection, changed),
    /Pool configuration differs between Proxy replicas/, 'without the previous model it is a mismatch');
  const f = settings(stored);
  await upgradePoolConfigFingerprint(f.connection, { ...changed, previousWarmupModels: ['synthetic-older', 'synthetic-old'] });
  assert.equal(f.state.stored, poolConfigFingerprint(changed));
  // The old model listed after the new one in POOL_WARMUP_MODEL is accepted too.
  const listed = settings(stored);
  await upgradePoolConfigFingerprint(listed.connection, { ...options, warmupModel: 'synthetic-new,synthetic-old' });
  assert.equal(listed.state.stored, poolConfigFingerprint(changed));
});

test('any other difference still refuses to start and changes nothing', async () => {
  for (const stored of [
    earlierImageFingerprint({ ...options, pollMs: 6000 }),
    earlierImageFingerprint({ ...options, warmupModel: 'synthetic-unlisted' }),
    poolConfigFingerprint({ ...options, pollMs: 6000 }),
    singleEnterprisePoolConfigFingerprint(options),
    '0'.repeat(64),
  ]) {
    const f = settings(stored);
    await assert.rejects(upgradePoolConfigFingerprint(f.connection, { ...options, previousWarmupModels: ['synthetic-old'] }),
      /Pool configuration differs between Proxy replicas/);
    assert.equal(f.state.stored, stored);
    assert.equal(f.state.updates, 0);
  }
});

test('concurrent rolling starts: the second replica finds the rewritten value; a lost CAS never overwrites', async () => {
  const f = settings(earlierImageFingerprint({ ...options, warmupModel: 'synthetic-old' }));
  const replica = { ...options, previousWarmupModels: ['synthetic-old'] };
  // The migration lock serializes replicas; the second one sees the first one's result and is a no-op.
  await upgradePoolConfigFingerprint(f.connection, replica);
  await upgradePoolConfigFingerprint(f.connection, replica);
  await upgradePoolConfigFingerprint(f.connection, options);
  assert.equal(f.state.updates, 1);
  assert.equal(f.state.stored, poolConfigFingerprint(options));

  // A writer outside the lock changing the row between read and write: the compare-and-set fails closed.
  const raced = settings(earlierImageFingerprint(options));
  raced.state.beforeUpdate = () => { raced.state.stored = 'f'.repeat(64); };
  await assert.rejects(upgradePoolConfigFingerprint(raced.connection, options),
    /Pool configuration differs between Proxy replicas/);
  assert.equal(raced.state.stored, 'f'.repeat(64));
});
