import assert from 'node:assert/strict';
import { test } from 'node:test';
import register from '../dist/index.js';
import { SideController } from '../dist/sideController.js';

test('compiled plugin registers without development dependencies', () => {
  let registered = false;
  register({
    registerPlatform(name, platform) {
      assert.equal(typeof name, 'string');
      assert.equal(typeof platform, 'function');
      registered = true;
    },
  });
  assert.equal(registered, true);
});

test('compiled controller applies state and writes power', async () => {
  const calls = [];
  const controller = new SideController({
    userId: 'synthetic-user',
    commands: {
      async setPower(userId, on) { calls.push([userId, on]); },
      async setLevel() { throw new Error('unexpected level write'); },
    },
    onChange() {},
  });
  controller.applyState({ on: true, targetLevel: -40, currentLevel: -20, nowHeating: false });
  assert.equal(controller.view().currentState, 'cooling');
  await controller.setActive(false);
  assert.deepEqual(calls, [['synthetic-user', false]]);
  assert.equal(controller.view().active, false);
  controller.dispose();
});
