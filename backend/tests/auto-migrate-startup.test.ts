import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { applyPendingMigrations } from '../src/lib/auto-migrate';

jest.mock('node:child_process', () => ({ spawn: jest.fn() }));
jest.mock('../src/lib/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const spawnMock = jest.mocked(spawn);
const lockTimeout = 'Error: P1002\nTimed out trying to acquire a postgres advisory lock (SELECT pg_advisory_lock(72707369)).';

function queueResult(code: number, output: string) {
  spawnMock.mockImplementationOnce(() => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: jest.fn(),
    });
    void Promise.resolve().then(() => {
      child.stdout.emit('data', Buffer.from(output));
      child.emit('close', code);
    });
    return child as unknown as ChildProcess;
  });
}

beforeEach(() => {
  jest.useFakeTimers();
  spawnMock.mockReset();
});

afterEach(() => {
  jest.useRealTimers();
});

it('retries a migration lock timeout and allows startup after it clears', async () => {
  queueResult(1, lockTimeout);
  queueResult(0, 'No pending migrations to apply.');
  const result = applyPendingMigrations({ force: true });
  await jest.runAllTimersAsync();
  await expect(result).resolves.toBe(true);
  expect(spawnMock).toHaveBeenCalledTimes(2);
});

it('refuses startup when the migration lock remains busy after all retries', async () => {
  for (let attempt = 0; attempt < 4; attempt++) queueResult(1, lockTimeout);
  const result = applyPendingMigrations({ force: true });
  await jest.runAllTimersAsync();
  await expect(result).resolves.toBe(false);
  expect(spawnMock).toHaveBeenCalledTimes(4);
});

it.each([
  'Error: P1002\nConnection timed out.',
  'Error: P3018\nA migration failed to apply.',
])('refuses startup without retrying other failures: %s', async (output) => {
  queueResult(1, output);
  const result = applyPendingMigrations({ force: true });
  await jest.runAllTimersAsync();
  await expect(result).resolves.toBe(false);
  expect(spawnMock).toHaveBeenCalledTimes(1);
});
