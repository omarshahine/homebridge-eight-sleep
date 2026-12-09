import { composeLevel, intensityOf, levelFromCelsius, modeOf, pseudoCelsius } from './mapping';
import { Mode, SideState } from './types';

export type CurrentState = 'inactive' | 'idle' | 'heating' | 'cooling';

export interface SideView {
  active: boolean;
  mode: Mode;
  intensity: number;
  currentState: CurrentState;
  currentTemperature: number;
  /** The target level expressed on the same pseudo-temperature scale (HomeKit threshold dial). */
  targetTemperature: number;
}

export interface SideCommands {
  setPower(userId: string, on: boolean): Promise<void>;
  setLevel(userId: string, level: number): Promise<void>;
}

export interface SideControllerOptions {
  userId: string;
  commands: SideCommands;
  onChange: (view: SideView) => void;
  onWritten?: () => void;
  onError?: (err: unknown) => void;
  lastMagnitude?: number;
  debounceMs?: number;
  setTimeoutFn?: typeof setTimeout;
  clearTimeoutFn?: typeof clearTimeout;
}

const DEFAULT_MAGNITUDE = 20;
const DEFAULT_DEBOUNCE_MS = 750;

/**
 * Per-side state machine. Holds the last known state, applies HomeKit writes
 * optimistically, and coalesces slider/mode writes into one setLevel call.
 * No Homebridge types here so it can be unit-tested directly.
 */
export class SideController {
  private boundUserId: string;

  private on = false;
  private targetLevel = 0;
  private currentLevel = 0;
  private mode: Mode = 'cool';
  private magnitude: number;
  private bindingGeneration = 0;
  private pendingBinding?: number;
  private pendingIntensity?: number;
  private pendingMode?: Mode;
  private timer?: ReturnType<typeof setTimeout>;
  private writeTail?: Promise<void>;
  // Counts only this binding; writeTail still serializes requests across rebindings.
  private queuedWrites = 0;
  private revision = 0;
  private confirmed = { on: false, targetLevel: 0, mode: 'cool' as Mode, magnitude: DEFAULT_MAGNITUDE };
  private disposed = false;
  private readonly debounceMs: number;
  private readonly setTimeoutFn: typeof setTimeout;
  private readonly clearTimeoutFn: typeof clearTimeout;

  constructor(private readonly opts: SideControllerOptions) {
    this.boundUserId = opts.userId;
    this.magnitude = opts.lastMagnitude && opts.lastMagnitude > 0 ? opts.lastMagnitude : DEFAULT_MAGNITUDE;
    this.confirmed.magnitude = this.magnitude;
    this.debounceMs = opts.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.setTimeoutFn = opts.setTimeoutFn ?? setTimeout;
    this.clearTimeoutFn = opts.clearTimeoutFn ?? clearTimeout;
  }

  get userId(): string {
    return this.boundUserId;
  }

  set userId(userId: string) {
    if (this.boundUserId !== userId) {
      this.on = this.confirmed.on;
      this.mode = this.confirmed.mode;
      this.magnitude = this.confirmed.magnitude;
      this.targetLevel = this.confirmed.targetLevel;
      this.cancelPending();
      this.revision++;
      this.bindingGeneration++;
      this.queuedWrites = 0;
      this.boundUserId = userId;
    }
  }

  get lastMagnitude(): number {
    return this.magnitude;
  }

  view(): SideView {
    let currentState: CurrentState = 'inactive';
    if (this.on) {
      currentState = this.targetLevel > 0 ? 'heating' : this.targetLevel < 0 ? 'cooling' : 'idle';
    }
    return {
      active: this.on,
      mode: this.mode,
      intensity: intensityOf(this.targetLevel),
      currentState,
      currentTemperature: pseudoCelsius(this.currentLevel),
      targetTemperature: pseudoCelsius(this.targetLevel),
    };
  }

  /**
   * Apply a polled state. currentLevel is always adopted (no HomeKit write ever
   * updates it), but on/targetLevel/mode are skipped while a debounced write is
   * pending or a write is in flight, so the slider doesn't snap back mid-gesture
   * or get overwritten by pre-write server state.
   */
  applyState(s: SideState): void {
    this.currentLevel = s.currentLevel;
    if (this.timer || this.queuedWrites > 0) {
      this.opts.onChange(this.view());
      return;
    }
    this.on = s.on;
    this.targetLevel = s.targetLevel;
    this.mode = modeOf(s.targetLevel, this.mode);
    if (s.targetLevel !== 0) {
      this.magnitude = intensityOf(s.targetLevel);
    }
    // A neutral poll cannot confirm the sign or magnitude of a canceled gesture.
    this.confirmed = {
      on: this.on,
      targetLevel: this.targetLevel,
      mode: s.targetLevel === 0 ? this.confirmed.mode : this.mode,
      magnitude: s.targetLevel === 0 ? this.confirmed.magnitude : this.magnitude,
    };
    this.opts.onChange(this.view());
  }

  async setActive(on: boolean): Promise<void> {
    this.cancelPending();
    const revision = ++this.revision;
    const userId = this.userId;
    const binding = this.bindingGeneration;
    this.on = on;
    this.opts.onChange(this.view());
    try {
      await this.enqueue(binding, () => this.opts.commands.setPower(userId, on));
      if (binding !== this.bindingGeneration) {
        throw new Error('Write canceled because the side binding changed');
      }
      if (this.isCurrentBinding(binding)) {
        this.confirmed.on = on;
      }
    } catch (err) {
      if (this.isCurrentBinding(binding)) {
        this.rollback(revision);
        this.opts.onError?.(err);
      }
      throw err;
    } finally {
      if (this.isCurrentBinding(binding)) {
        this.opts.onWritten?.();
      }
    }
  }

  /** Optimistic: the tile flips sign immediately; the write happens after the debounce. */
  setMode(mode: Mode): void {
    this.beginPendingLevel();
    this.revision++;
    this.pendingMode = mode;
    this.mode = mode;
    this.targetLevel = composeLevel(mode, intensityOf(this.targetLevel) || this.magnitude);
    this.opts.onChange(this.view());
    this.schedule();
  }

  /** Optimistic: the slider stays where the user put it; the write happens after the debounce. */
  setIntensity(intensity: number): void {
    this.beginPendingLevel();
    this.revision++;
    const v = Math.max(0, Math.min(100, Math.round(intensity)));
    this.pendingIntensity = v;
    if (v > 0) {
      this.magnitude = v;
    }
    this.targetLevel = composeLevel(this.mode, v);
    this.opts.onChange(this.view());
    this.schedule();
  }

  /**
   * HomeKit's threshold dial: a temperature on the pseudo scale becomes a level,
   * which sets both mode (sign) and intensity (magnitude). Shares the debounce
   * with the slider so a dial drag is one write.
   */
  setTargetTemperature(celsius: number): void {
    this.beginPendingLevel();
    this.revision++;
    const level = levelFromCelsius(celsius);
    const mode = modeOf(level, this.mode);
    const intensity = intensityOf(level);
    this.pendingMode = mode;
    this.pendingIntensity = intensity;
    this.mode = mode;
    if (intensity > 0) {
      this.magnitude = intensity;
    }
    this.targetLevel = level;
    this.opts.onChange(this.view());
    this.schedule();
  }

  dispose(): void {
    this.disposed = true;
    this.cancelPending();
  }

  private beginPendingLevel(): void {
    this.pendingBinding ??= this.bindingGeneration;
  }

  private cancelPending(): void {
    if (this.timer) {
      this.clearTimeoutFn(this.timer);
      this.timer = undefined;
    }
    this.pendingBinding = undefined;
    this.pendingIntensity = undefined;
    this.pendingMode = undefined;
  }

  private schedule(): void {
    if (this.timer) {
      this.clearTimeoutFn(this.timer);
    }
    this.timer = this.setTimeoutFn(() => {
      this.timer = undefined;
      void this.flush();
    }, this.debounceMs);
  }

  /**
   * Sends the coalesced write. If a previous flush's setLevel call is still in
   * flight, re-schedules rather than overlapping two writes (the pending
   * intensity/mode from this call are left in place for the retry).
   */
  private async flush(): Promise<void> {
    if (this.disposed || this.pendingBinding !== this.bindingGeneration) {
      return;
    }
    if (this.queuedWrites > 0) {
      this.schedule();
      return;
    }

    const binding = this.pendingBinding;
    const userId = this.userId;
    this.pendingBinding = undefined;
    const mode = this.pendingMode ?? this.mode;
    const intensity = this.pendingIntensity ?? (intensityOf(this.targetLevel) || this.magnitude);
    this.pendingIntensity = undefined;
    this.pendingMode = undefined;

    const level = composeLevel(mode, intensity);

    if (level === 0 && !this.on) {
      // A zero level on a powered-off side is a no-op; writing it would force "smart" and turn the side on.
      this.targetLevel = 0;
      this.opts.onChange(this.view());
      return;
    }

    this.mode = mode;
    this.targetLevel = level;
    this.on = true; // setLevel implies "smart"
    this.opts.onChange(this.view());

    const revision = this.revision;
    try {
      await this.enqueue(binding, () => this.opts.commands.setLevel(userId, level));
      if (this.isCurrentBinding(binding)) {
        this.confirmed = { on: true, targetLevel: level, mode, magnitude: intensity || this.confirmed.magnitude };
      }
    } catch (err) {
      if (this.isCurrentBinding(binding)) {
        this.rollback(revision);
        this.opts.onError?.(err);
      }
    } finally {
      if (this.isCurrentBinding(binding)) {
        this.opts.onWritten?.();
      }
    }
  }

  private isCurrentBinding(binding: number): boolean {
    return !this.disposed && binding === this.bindingGeneration;
  }

  private enqueue(binding: number, command: () => Promise<void>): Promise<void> {
    this.queuedWrites++;
    const run = async () => {
      if (!this.isCurrentBinding(binding)) {
        throw new Error('Write canceled because the side binding changed');
      }
      return command();
    };
    const request = this.writeTail ? this.writeTail.then(run) : run();
    const settled = request.finally(() => {
      if (binding === this.bindingGeneration) {
        this.queuedWrites--;
      }
    });
    this.writeTail = settled.catch(() => undefined);
    return settled;
  }

  private rollback(revision: number): void {
    if (revision !== this.revision) {
      return;
    }
    this.on = this.confirmed.on;
    this.targetLevel = this.confirmed.targetLevel;
    this.mode = this.confirmed.mode;
    this.magnitude = this.confirmed.magnitude;
    this.opts.onChange(this.view());
  }
}
