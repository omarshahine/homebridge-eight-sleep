import { describe, expect, it, vi } from 'vitest';
// @ts-expect-error The live smoke helper is intentionally plain JavaScript.
import { exerciseWrite, selectTarget, writeOptions } from '../scripts/smoke-write.mjs';

function setup() {
  return {
    client: { setLevel: vi.fn(async () => undefined), setPower: vi.fn(async () => undefined) },
    target: { userId: 'synthetic' }, prior: { on: false, targetLevel: 0 }, level: -20,
    read: vi.fn(async () => ({ on: false, targetLevel: 0 })),
    sleep: vi.fn(async () => undefined), report: vi.fn(),
  };
}

describe('live smoke safety', () => {
  it('refuses to redirect an unassigned requested side', () => {
    expect(() => selectTarget([{ side: 'right', userId: 'synthetic' }], 'left')).toThrow('no assignment');
  });
  it.each([['--side'], ['--side', 'invalid'], ['--side', '--write']])('rejects invalid side %j', (...args) => {
    expect(() => writeOptions(args)).toThrow();
  });
  it('restores even when the first potentially mutating command fails', async () => {
    const opts = setup();
    opts.client.setLevel.mockRejectedValueOnce(new Error('write failed'));
    await expect(exerciseWrite(opts)).rejects.toThrow('write failed');
    expect(opts.client.setPower).toHaveBeenCalledWith('synthetic', false);
  });
  it('restores after a failed verification read', async () => {
    const opts = setup();
    opts.read.mockRejectedValueOnce(new Error('read failed'));
    await expect(exerciseWrite(opts)).rejects.toThrow('read failed');
    expect(opts.client.setPower).toHaveBeenCalledWith('synthetic', false);
  });
  it('fails write verification after finishing restoration', async () => {
    const opts = setup();
    await expect(exerciseWrite(opts)).rejects.toThrow('WRITE MISMATCH');
    expect(opts.client.setPower).toHaveBeenCalled();
  });
  it('reports restoration errors while preserving the original failure', async () => {
    const opts = setup();
    opts.client.setLevel.mockRejectedValueOnce(new Error('write failed'));
    opts.client.setPower.mockRejectedValueOnce(new Error('restore failed'));
    await expect(exerciseWrite(opts)).rejects.toThrow('write failed');
    expect(opts.report).toHaveBeenCalledWith(expect.stringContaining('RESTORE FAILED'));
  });
  it('fails restoration verification', async () => {
    const opts = setup();
    opts.read.mockResolvedValue({ on: true, targetLevel: -20 });
    await expect(exerciseWrite(opts)).rejects.toThrow('RESTORE MISMATCH');
  });
});
