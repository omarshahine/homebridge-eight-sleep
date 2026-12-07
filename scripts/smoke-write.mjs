export function writeOptions(args) {
  const index = args.indexOf('--side');
  const side = index < 0 ? 'left' : args[index + 1];
  const levelIndex = args.indexOf('--level');
  const level = Number(levelIndex < 0 ? '-20' : args[levelIndex + 1]);
  if (!['left', 'right'].includes(side)) {
    throw new Error('--side must be left or right');
  }
  if (!Number.isInteger(level) || level < -100 || level > 100) {
    throw new Error('--level must be an integer from -100 to 100');
  }
  return { side, level };
}

export function selectTarget(assignments, side) {
  const target = assignments.find(a => a.side === side);
  if (!target) {
    throw new Error('Requested side has no assignment; refusing to write');
  }
  return target;
}

export async function exerciseWrite({ client, target, prior, level, read, sleep, report }) {
  let failure;
  try {
    await client.setLevel(target.userId, level);
    await sleep();
    const got = await read('after write');
    if (!got.on || got.targetLevel !== level) {
      throw new Error('WRITE MISMATCH');
    }
    report('WRITE OK');
  } catch (err) {
    failure = err;
  } finally {
    try {
      if (prior.on) {
        await client.setLevel(target.userId, prior.targetLevel);
      } else {
        await client.setPower(target.userId, false);
      }
      await sleep();
      const restored = await read('after restore');
      if (restored.on !== prior.on || (prior.on && restored.targetLevel !== prior.targetLevel)) {
        throw new Error('RESTORE MISMATCH');
      }
      report('RESTORE OK');
    } catch (err) {
      report(`RESTORE FAILED: ${String(err)}. Check the bed manually in the Eight Sleep app.`);
      failure ??= err;
    }
  }
  if (failure) {
    throw failure;
  }
}
