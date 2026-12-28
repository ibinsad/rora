import { expect, test } from 'bun:test';
import { T1ConcurrencyGuard, type T1Lease } from '../src/core/3-router/t1-concurrency';

test('T1ConcurrencyGuard inFlight/isSaturated/snapshot', () => {
  const guard = new T1ConcurrencyGuard({ maxConcurrentT1: 1 });
  expect(guard.inFlight()).toBe(0);
  expect(guard.isSaturated()).toBe(false);
  expect(guard.snapshot()).toEqual({ inFlight: 0, maxConcurrent: 1, saturated: false });
});

test('T1ConcurrencyGuard tryAcquire returns null when saturated', () => {
  const guard = new T1ConcurrencyGuard({ maxConcurrentT1: 1 });
  const lease1 = guard.tryAcquire()!;
  expect(guard.inFlight()).toBe(1);
  expect(guard.isSaturated()).toBe(true);
  const lease2 = guard.tryAcquire();
  expect(lease2).toBeNull();
});

test('T1ConcurrencyGuard tryAcquire releases and resets', () => {
  const guard = new T1ConcurrencyGuard({ maxConcurrentT1: 1 });
  const lease = guard.tryAcquire()!;
  expect(guard.inFlight()).toBe(1);
  lease.release();
  expect(guard.inFlight()).toBe(0);
  expect(guard.isSaturated()).toBe(false);
  const lease2 = guard.tryAcquire()!;
  expect(guard.inFlight()).toBe(1);
});

test('T1ConcurrencyGuard double release does not underflow', () => {
  const guard = new T1ConcurrencyGuard({ maxConcurrentT1: 1 });
  const lease = guard.tryAcquire()!;
  lease.release();
  lease.release();
  expect(guard.inFlight()).toBe(0);
});

test('T1ConcurrencyGuard watchdog expiry finalizes lease', async () => {
  const guard = new T1ConcurrencyGuard({ maxConcurrentT1: 1, leaseTtlMs: 20, onLeaseExpired: () => {} });
  const lease = guard.tryAcquire()!;
  // wait for watchdog expiry (20ms TTL)
  await new Promise(resolve => setTimeout(resolve, 30));
  expect(guard.inFlight()).toBe(0);
  expect(lease.released).toBe(true);
});

test('T1ConcurrencyGuard tryAcquire with default maxConcurrentT1=1 returns null after one lease', () => {
  const guard = new T1ConcurrencyGuard({});
  const lease = guard.tryAcquire()!;
  expect(guard.inFlight()).toBe(1);
  expect(guard.isSaturated()).toBe(true);
  const lease2 = guard.tryAcquire();
  expect(lease2).toBeNull();
});