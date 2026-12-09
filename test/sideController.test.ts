import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SideController, SideView } from '../src/sideController';

function make(opts: Partial<ConstructorParameters<typeof SideController>[0]> = {}) {
  const commands = { setPower: vi.fn(async () => undefined), setLevel: vi.fn(async () => undefined) };
  const views: SideView[] = [];
  const onWritten = vi.fn();
  const ctl = new SideController({
    userId: 'L',
    commands,
    onChange: v => views.push(v),
    onWritten,
    debounceMs: 750,
    ...opts,
  });
  return { ctl, commands, views, onWritten };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('applyState -> view', () => {
  it('maps a polled cooling state', () => {
    const { ctl } = make();
    ctl.applyState({ on: true, targetLevel: -40, currentLevel: -31, nowHeating: false });
    expect(ctl.view()).toEqual({
      active: true, mode: 'cool', intensity: 40, currentState: 'cooling', currentTemperature: 23.3, targetTemperature: 21.9,
    });
  });

  it('off is inactive; on at level 0 is idle; positive is heating', () => {
    const { ctl } = make();
    ctl.applyState({ on: false, targetLevel: 0, currentLevel: 0, nowHeating: false });
    expect(ctl.view().currentState).toBe('inactive');
    ctl.applyState({ on: true, targetLevel: 0, currentLevel: 0, nowHeating: false });
    expect(ctl.view().currentState).toBe('idle');
    ctl.applyState({ on: true, targetLevel: 15, currentLevel: 3, nowHeating: true });
    expect(ctl.view().currentState).toBe('heating');
    expect(ctl.view().mode).toBe('heat');
  });

  it('level 0 keeps the last chosen mode (default cool)', () => {
    const { ctl } = make();
    expect(ctl.view().mode).toBe('cool');
    ctl.applyState({ on: true, targetLevel: 20, currentLevel: 0, nowHeating: false });
    ctl.applyState({ on: true, targetLevel: 0, currentLevel: 0, nowHeating: false });
    expect(ctl.view().mode).toBe('heat');
  });
});

describe('writes', () => {
  it.each([false, true])('keeps the confirmed fallback through a neutral poll after canceling input (mode=%s)', async (changeMode) => {
    const { ctl, commands } = make({ lastMagnitude: 20 });
    ctl.applyState({ on: true, targetLevel: 0, currentLevel: 0, nowHeating: false });
    if (changeMode) {
      ctl.setMode('heat');
    }
    ctl.setIntensity(60);
    await ctl.setActive(false);
    await vi.advanceTimersByTimeAsync(750);
    expect(commands.setLevel).not.toHaveBeenCalled();
    ctl.applyState({ on: false, targetLevel: 0, currentLevel: 0, nowHeating: false });

    ctl.userId = 'replacement';
    ctl.applyState({ on: false, targetLevel: 0, currentLevel: 0, nowHeating: false });
    expect(ctl.view()).toMatchObject({ active: false, mode: 'cool', intensity: 0 });
    expect(ctl.lastMagnitude).toBe(20);
    ctl.setMode('heat');
    await vi.advanceTimersByTimeAsync(750);
    expect(commands.setLevel).toHaveBeenCalledExactlyOnceWith('replacement', 20);
  });

  it('keeps newer user input when an older power command fails', async () => {
    let fail!: (err: Error) => void;
    const { ctl, commands } = make();
    commands.setPower.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => {
      fail = reject;
    }));
    const first = ctl.setActive(true);
    const rejection = expect(first).rejects.toThrow('rejected');
    ctl.setIntensity(65);
    fail(new Error('rejected'));
    await rejection;
    expect(ctl.view().intensity).toBe(65);
    await vi.advanceTimersByTimeAsync(750);
    expect(commands.setLevel).toHaveBeenCalledWith('L', -65);
  });
  it('rejects power failures and requests reconciliation', async () => {
    const { ctl, commands, onWritten } = make();
    commands.setPower.mockRejectedValueOnce(new Error('rejected'));
    await expect(ctl.setActive(true)).rejects.toThrow('rejected');
    expect(onWritten).toHaveBeenCalledTimes(1);
  });

  it('reconciles failed level writes', async () => {
    const { ctl, commands, onWritten } = make();
    commands.setLevel.mockRejectedValueOnce(new Error('rejected'));
    ctl.setIntensity(40);
    await vi.advanceTimersByTimeAsync(750);
    expect(onWritten).toHaveBeenCalledTimes(1);
  });

  it('queues Off after the entire in-flight level command', async () => {
    let finish!: () => void;
    const { ctl, commands } = make();
    commands.setLevel.mockImplementationOnce(() => new Promise<void>(r => {
      finish = r;
    }));
    ctl.setIntensity(40);
    await vi.advanceTimersByTimeAsync(750);
    const off = ctl.setActive(false);
    expect(commands.setPower).not.toHaveBeenCalled();
    finish();
    await off;
    expect(commands.setPower).toHaveBeenCalledWith('L', false);
    expect(ctl.view().active).toBe(false);
  });
  it('setActive writes immediately and updates optimistically', async () => {
    const { ctl, commands, views, onWritten } = make();
    await ctl.setActive(true);
    expect(commands.setPower).toHaveBeenCalledWith('L', true);
    expect(views.at(-1)?.active).toBe(true);
    expect(onWritten).toHaveBeenCalledTimes(1);
    await ctl.setActive(false);
    expect(commands.setPower).toHaveBeenLastCalledWith('L', false);
    expect(views.at(-1)?.currentState).toBe('inactive');
  });

  it('coalesces a burst of slider moves into one setLevel', async () => {
    const { ctl, commands, onWritten } = make();
    ctl.setMode('cool');
    for (const v of [10, 20, 30, 35]) {
      ctl.setIntensity(v);
      vi.advanceTimersByTime(100);
    }
    expect(commands.setLevel).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(750);
    expect(commands.setLevel).toHaveBeenCalledTimes(1);
    expect(commands.setLevel).toHaveBeenCalledWith('L', -35);
    expect(onWritten).toHaveBeenCalledTimes(1);
    expect(ctl.view()).toMatchObject({ active: true, mode: 'cool', intensity: 35, currentState: 'cooling' });
  });

  it('mode flip keeps magnitude', async () => {
    const { ctl, commands } = make();
    ctl.applyState({ on: true, targetLevel: -40, currentLevel: -40, nowHeating: false });
    ctl.setMode('heat');
    await vi.advanceTimersByTimeAsync(750);
    expect(commands.setLevel).toHaveBeenCalledWith('L', 40);
  });

  it('mode flip with magnitude 0 uses lastMagnitude (default 20)', async () => {
    const { ctl, commands } = make();
    ctl.applyState({ on: true, targetLevel: 0, currentLevel: 0, nowHeating: false });
    ctl.setMode('cool');
    await vi.advanceTimersByTimeAsync(750);
    expect(commands.setLevel).toHaveBeenCalledWith('L', -20);
  });

  it('remembers the last non-zero magnitude across a zero', async () => {
    const { ctl, commands } = make();
    ctl.setMode('heat');
    ctl.setIntensity(60);
    await vi.advanceTimersByTimeAsync(750);
    ctl.setIntensity(0);
    await vi.advanceTimersByTimeAsync(750);
    expect(commands.setLevel).toHaveBeenLastCalledWith('L', 0);
    expect(ctl.lastMagnitude).toBe(60);
    ctl.setMode('cool');
    await vi.advanceTimersByTimeAsync(750);
    expect(commands.setLevel).toHaveBeenLastCalledWith('L', -60);
  });

  it('restores lastMagnitude from options', async () => {
    const { ctl, commands } = make({ lastMagnitude: 45 });
    ctl.setMode('heat');
    await vi.advanceTimersByTimeAsync(750);
    expect(commands.setLevel).toHaveBeenCalledWith('L', 45);
  });

  it('ignores polled state while a write is pending, then accepts it', async () => {
    const { ctl } = make();
    ctl.setIntensity(50);
    ctl.applyState({ on: false, targetLevel: 0, currentLevel: 0, nowHeating: false });
    expect(ctl.view().intensity).toBe(50);
    await vi.advanceTimersByTimeAsync(750);
    ctl.applyState({ on: true, targetLevel: -50, currentLevel: -10, nowHeating: false });
    expect(ctl.view()).toMatchObject({ active: true, intensity: 50, mode: 'cool' });
  });

  it('reports command failures through onError and keeps running', async () => {
    const onError = vi.fn();
    const { ctl, commands } = make({ onError });
    commands.setLevel.mockRejectedValueOnce(new Error('boom'));
    ctl.setIntensity(30);
    await vi.advanceTimersByTimeAsync(750);
    expect(onError).toHaveBeenCalledTimes(1);
    ctl.setIntensity(31);
    await vi.advanceTimersByTimeAsync(750);
    expect(commands.setLevel).toHaveBeenCalledTimes(2);
  });

  it('dispose cancels a pending write', async () => {
    const { ctl, commands } = make();
    ctl.setIntensity(30);
    ctl.dispose();
    await vi.advanceTimersByTimeAsync(2000);
    expect(commands.setLevel).not.toHaveBeenCalled();
  });

  it('setActive(false) cancels a pending level write', async () => {
    const { ctl, commands } = make();
    ctl.setIntensity(40);
    await ctl.setActive(false);
    await vi.advanceTimersByTimeAsync(2000);
    expect(commands.setLevel).not.toHaveBeenCalled();
    expect(commands.setPower).toHaveBeenCalledWith('L', false);
    expect(ctl.view().active).toBe(false);
  });

  it('ignores polled target state while a write is in flight, then accepts it', async () => {
    let resolve!: () => void;
    const { ctl, commands } = make();
    commands.setLevel.mockImplementationOnce(() => new Promise<void>(r => {
      resolve = r;
    }));
    ctl.setMode('cool');
    ctl.setIntensity(50);
    await vi.advanceTimersByTimeAsync(750);
    expect(commands.setLevel).toHaveBeenCalledTimes(1);
    ctl.applyState({ on: false, targetLevel: 0, currentLevel: 0, nowHeating: false });
    expect(ctl.view()).toMatchObject({ active: true, intensity: 50, mode: 'cool' });
    resolve();
    await vi.advanceTimersByTimeAsync(0);
    ctl.applyState({ on: true, targetLevel: -50, currentLevel: -20, nowHeating: false });
    expect(ctl.view()).toMatchObject({ active: true, intensity: 50, currentTemperature: 25 });
  });

  it('still tracks currentLevel from polls while a write is pending', () => {
    const { ctl } = make();
    ctl.setIntensity(50);
    ctl.applyState({ on: false, targetLevel: 0, currentLevel: -20, nowHeating: false });
    expect(ctl.view().currentTemperature).toBe(25);
    expect(ctl.view().intensity).toBe(50);
  });

  it('dispose during an in-flight write suppresses callbacks', async () => {
    let resolve!: () => void;
    const { ctl, commands, onWritten } = make();
    commands.setLevel.mockImplementationOnce(() => new Promise<void>(r => {
      resolve = r;
    }));
    ctl.setIntensity(30);
    await vi.advanceTimersByTimeAsync(750);
    ctl.dispose();
    resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(onWritten).not.toHaveBeenCalled();
  });

  it.each([
    ['power', false], ['power', true], ['level', false], ['level', true],
  ] as const)('isolates replacement state from an old %s write (failure=%s)', async (kind, fails) => {
    let settleOld!: () => void;
    let rejectNew!: (err: Error) => void;
    const onError = vi.fn();
    const { ctl, commands, onWritten } = make({ onError });
    const oldCommand = kind === 'power' ? commands.setPower : commands.setLevel;
    oldCommand.mockImplementationOnce(() => new Promise<void>((resolve, reject) => {
      settleOld = () => fails ? reject(new Error('old write failed')) : resolve();
    }));
    ctl.applyState({ on: true, targetLevel: -20, currentLevel: 0, nowHeating: false });
    let oldResult: Promise<unknown> = Promise.resolve();
    if (kind === 'power') {
      oldResult = expect(ctl.setActive(false)).rejects.toThrow();
    } else {
      ctl.setIntensity(30);
      await vi.advanceTimersByTimeAsync(750);
    }

    ctl.userId = 'replacement';
    ctl.applyState({ on: true, targetLevel: 40, currentLevel: 20, nowHeating: true });
    expect(ctl.view()).toMatchObject({ active: true, mode: 'heat', intensity: 40 });
    expect(ctl.lastMagnitude).toBe(40);
    commands.setLevel.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => {
      rejectNew = reject;
    }));
    ctl.setIntensity(60);
    await vi.advanceTimersByTimeAsync(750);
    ctl.applyState({ on: false, targetLevel: 10, currentLevel: 0, nowHeating: false });
    expect(ctl.view()).toMatchObject({ active: true, mode: 'heat', intensity: 60 });

    settleOld();
    await oldResult;
    await vi.advanceTimersByTimeAsync(0);
    expect(onWritten).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(commands.setLevel).toHaveBeenLastCalledWith('replacement', 60);
    ctl.applyState({ on: false, targetLevel: 10, currentLevel: 0, nowHeating: false });
    expect(ctl.view()).toMatchObject({ active: true, mode: 'heat', intensity: 60 });

    rejectNew(new Error('replacement write failed'));
    await vi.advanceTimersByTimeAsync(0);
    expect(ctl.view()).toMatchObject({ active: true, mode: 'heat', intensity: 40 });
    expect(onWritten).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
    ctl.applyState({ on: true, targetLevel: 25, currentLevel: 0, nowHeating: true });
    expect(ctl.view().intensity).toBe(25);
  });

  it.each([[false, false], [false, true], [true, false], [true, true]])(
    'restores confirmed level fallback for a neutral replacement (failure=%s, newer gesture=%s)', async (fails, newerGesture) => {
      let settle!: () => void;
      const onError = vi.fn();
      const { ctl, commands, onWritten } = make({ onError });
      commands.setLevel.mockImplementationOnce(() => new Promise<void>((resolve, reject) => {
        settle = () => fails ? reject(new Error('old level failed')) : resolve();
      }));
      ctl.applyState({ on: true, targetLevel: -20, currentLevel: 0, nowHeating: false });
      ctl.setMode('heat');
      ctl.setIntensity(60);
      await vi.advanceTimersByTimeAsync(750);
      expect(commands.setLevel).toHaveBeenLastCalledWith('L', 60);
      if (newerGesture) {
        // A second gesture must not replace the fallback with the first optimistic write.
        ctl.setIntensity(70);
      }
      ctl.userId = 'replacement';
      ctl.applyState({ on: false, targetLevel: 0, currentLevel: 0, nowHeating: false });
      expect(ctl.view()).toMatchObject({ active: false, mode: 'cool', intensity: 0 });
      expect(ctl.lastMagnitude).toBe(20);
      settle();
      await vi.advanceTimersByTimeAsync(750);
      expect(onWritten).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();
      expect(ctl.view()).toMatchObject({ active: false, mode: 'cool', intensity: 0 });
      expect(ctl.lastMagnitude).toBe(20);
      ctl.setIntensity(40);
      await vi.advanceTimersByTimeAsync(750);
      expect(commands.setLevel).toHaveBeenCalledTimes(2);
      expect(commands.setLevel).toHaveBeenLastCalledWith('replacement', -40);
    });

  it('cancels queued writes from an earlier generation even after rebinding back', async () => {
    let finish!: () => void;
    const { ctl, commands, onWritten } = make();
    commands.setPower.mockImplementationOnce(() => new Promise<void>(resolve => {
      finish = resolve;
    }));
    const first = expect(ctl.setActive(true)).rejects.toThrow('binding changed');
    const queued = ctl.setActive(false);
    const canceled = expect(queued).rejects.toThrow('binding changed');
    ctl.userId = 'replacement';
    ctl.userId = 'L';
    ctl.applyState({ on: true, targetLevel: 40, currentLevel: 0, nowHeating: true });
    finish();
    await first;
    await canceled;
    expect(commands.setPower).toHaveBeenCalledTimes(1);
    expect(onWritten).not.toHaveBeenCalled();
    expect(ctl.view()).toMatchObject({ active: true, mode: 'heat', intensity: 40 });
  });

  it('cancels a deferred slider retry when the side changes occupants', async () => {
    let finish!: () => void;
    const { ctl, commands } = make();
    commands.setPower.mockImplementationOnce(() => new Promise<void>(resolve => {
      finish = resolve;
    }));
    ctl.applyState({ on: false, targetLevel: -20, currentLevel: 0, nowHeating: false });
    const power = expect(ctl.setActive(true)).rejects.toThrow('binding changed');
    ctl.setMode('heat');
    ctl.setIntensity(30);
    await vi.advanceTimersByTimeAsync(750);
    expect(commands.setLevel).not.toHaveBeenCalled();

    ctl.userId = 'replacement';
    expect(ctl.view().mode).toBe('cool');
    expect(ctl.view().intensity).toBe(20);
    expect(ctl.lastMagnitude).toBe(20);
    finish();
    await power;
    await vi.advanceTimersByTimeAsync(750);
    expect(commands.setLevel).not.toHaveBeenCalled();

    ctl.applyState({ on: false, targetLevel: 0, currentLevel: 0, nowHeating: false });
    expect(ctl.view().mode).toBe('cool');
    expect(ctl.lastMagnitude).toBe(20);
    ctl.setIntensity(60);
    await vi.advanceTimersByTimeAsync(750);
    expect(commands.setLevel).toHaveBeenCalledExactlyOnceWith('replacement', -60);
  });

  it('keeps slider writes coalesced while a power write is pending', async () => {
    let finish!: () => void;
    const { ctl, commands } = make();
    commands.setPower.mockImplementationOnce(() => new Promise<void>(resolve => {
      finish = resolve;
    }));
    const power = ctl.setActive(true);
    ctl.setIntensity(30);
    await vi.advanceTimersByTimeAsync(750);
    ctl.setIntensity(60);
    await vi.advanceTimersByTimeAsync(750);
    expect(commands.setLevel).not.toHaveBeenCalled();
    finish();
    await power;
    await vi.advanceTimersByTimeAsync(750);
    expect(commands.setLevel).toHaveBeenCalledTimes(1);
    expect(commands.setLevel).toHaveBeenCalledWith('L', -60);
  });

  it('serializes overlapping flushes', async () => {
    let resolve!: () => void;
    const { ctl, commands } = make();
    commands.setLevel.mockImplementationOnce(() => new Promise<void>(r => {
      resolve = r;
    }));
    ctl.setIntensity(30);
    await vi.advanceTimersByTimeAsync(750);
    ctl.setIntensity(60);
    await vi.advanceTimersByTimeAsync(750);
    expect(commands.setLevel).toHaveBeenCalledTimes(1);
    resolve();
    await vi.advanceTimersByTimeAsync(750);
    expect(commands.setLevel).toHaveBeenCalledTimes(2);
    expect(commands.setLevel).toHaveBeenLastCalledWith('L', -60);
  });

  it('slider to 0 on an off side does not power it on', async () => {
    const { ctl, commands, onWritten } = make();
    await ctl.setActive(false);
    ctl.setIntensity(0);
    await vi.advanceTimersByTimeAsync(750);
    expect(commands.setLevel).not.toHaveBeenCalled();
    expect(commands.setPower).toHaveBeenCalledTimes(1);
    expect(onWritten).toHaveBeenCalledTimes(1);
    expect(ctl.view()).toMatchObject({ active: false, intensity: 0, currentState: 'inactive' });
  });
});

describe('target temperature (HomeKit threshold dial)', () => {
  it('view exposes the target as a pseudo temperature', () => {
    const { ctl } = make();
    ctl.applyState({ on: true, targetLevel: -40, currentLevel: -35, nowHeating: false });
    expect(ctl.view().targetTemperature).toBe(21.9);
  });

  it('setTargetTemperature writes the mapped level after the debounce', async () => {
    const { ctl, commands } = make();
    ctl.setTargetTemperature(25);
    expect(ctl.view()).toMatchObject({ mode: 'cool', intensity: 20, targetTemperature: 25 });
    await vi.advanceTimersByTimeAsync(750);
    expect(commands.setLevel).toHaveBeenCalledWith('L', -20);
    expect(ctl.view().active).toBe(true);
  });

  it('a warm target flips a cooling side to heat', async () => {
    const { ctl, commands } = make();
    ctl.applyState({ on: true, targetLevel: -40, currentLevel: -40, nowHeating: false });
    ctl.setTargetTemperature(35);
    expect(ctl.view().mode).toBe('heat');
    await vi.advanceTimersByTimeAsync(750);
    expect(commands.setLevel).toHaveBeenCalledWith('L', 45);
    expect(ctl.lastMagnitude).toBe(45);
  });

  it('dial and slider coalesce into one write', async () => {
    const { ctl, commands } = make();
    ctl.setTargetTemperature(25);
    ctl.setIntensity(30);
    await vi.advanceTimersByTimeAsync(750);
    expect(commands.setLevel).toHaveBeenCalledTimes(1);
    expect(commands.setLevel).toHaveBeenCalledWith('L', -30);
  });
});
