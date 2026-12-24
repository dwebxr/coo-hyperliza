import { describe, expect, it } from 'vitest';
import { AgentActivityLock } from './guards';

describe('AgentActivityLock', () => {
  it('is active only while run() is in progress, even when it throws', async () => {
    const lock = new AgentActivityLock();
    let seenActive = false;
    await lock.run(async () => {
      seenActive = lock.isActive();
    });
    expect(seenActive).toBe(true);
    expect(lock.isActive()).toBe(false);

    await expect(lock.run(async () => {
      throw new Error('boom');
    })).rejects.toThrow('boom');
    expect(lock.isActive()).toBe(false);
  });

  it('remembers when activity last ended', async () => {
    let t = 1000;
    const lock = new AgentActivityLock(() => t);
    expect(lock.lastActivityAt()).toBe(Number.NEGATIVE_INFINITY);
    await lock.run(async () => {
      t = 2000;
      expect(lock.lastActivityAt()).toBe(2000);
      t = 3000;
    });
    t = 5000;
    expect(lock.lastActivityAt()).toBe(3000);
  });

  it('counts a turn until it is cancelled when that comes before it settles, and only once', async () => {
    let t = 1000;
    const lock = new AgentActivityLock(() => t);
    const [stuck, other] = [new AbortController(), new AbortController()];
    let finish!: () => void;
    const first = lock.run(() => new Promise<void>((resolve) => (finish = resolve)), stuck.signal);
    let finishOther!: () => void;
    const second = lock.run(() => new Promise<void>((resolve) => (finishOther = resolve)), other.signal);
    stuck.abort();
    // The other one is still in progress
    expect(lock.isActive()).toBe(true);
    t = 2000;
    finishOther();
    await second;
    expect([lock.isActive(), lock.lastActivityAt()]).toEqual([false, 2000]);

    // The cancelled one settles later: nothing is counted for it again, also while a new one runs
    const third = lock.run(() => new Promise<void>((resolve) => (finishOther = resolve)));
    t = 3000;
    finish();
    await first;
    expect(lock.isActive()).toBe(true);
    finishOther();
    await third;
    // Nor when the signal of a turn that has settled fires
    t = 4000;
    other.abort();
    expect([lock.isActive(), lock.lastActivityAt()]).toEqual([false, 3000]);
  });

  it('does not count a turn that was cancelled before it began, and still runs it and hands on what it returns', async () => {
    const lock = new AgentActivityLock();
    let seenActive: boolean | undefined;
    expect(await lock.run(async () => ((seenActive = lock.isActive()), 'result'), AbortSignal.abort())).toBe('result');
    expect([seenActive, lock.isActive()]).toEqual([false, false]);
  });

  it('never goes negative', () => {
    const lock = new AgentActivityLock();
    lock.exit();
    lock.enter();
    expect(lock.isActive()).toBe(true);
    lock.exit();
    expect(lock.isActive()).toBe(false);
  });
});
