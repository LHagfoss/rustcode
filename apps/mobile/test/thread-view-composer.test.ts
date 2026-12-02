/**
 * The three ways to send decide what Send means; the composer may not guess.
 * `submit` on a running turn is refused by the host (`busy`), and `steer` is
 * only allowed when the snapshot's `can_steer` said so.
 */
import { describe, expect, it } from 'vitest';

import { type ComposerInput, composerPlan } from '@/features/thread/composer';

const idle: ComposerInput = {
  connected: true,
  live: false,
  canSteer: false,
  queueInstead: false,
  text: 'fix the parser',
};

describe('composer plan', () => {
  it('submits a prompt when no turn runs', () => {
    expect(composerPlan(idle)).toEqual({
      mode: 'submit',
      canSend: true,
      sendLabel: 'Send',
      steerAvailable: false,
      showQueueToggle: false,
      stopAvailable: false,
    });
  });

  it('steers a running turn the host said takes a steer', () => {
    const plan = composerPlan({ ...idle, live: true, canSteer: true });
    expect(plan.mode).toBe('steer');
    expect(plan.sendLabel).toBe('Steer');
    expect(plan.showQueueToggle).toBe(true);
    expect(plan.stopAvailable).toBe(true);
  });

  it('queues instead of steering when the user flipped the toggle', () => {
    const plan = composerPlan({ ...idle, live: true, canSteer: true, queueInstead: true });
    expect(plan.mode).toBe('queue');
    expect(plan.sendLabel).toBe('Queue');
  });

  it('queues a running turn that takes no steer rather than sending a steer', () => {
    const plan = composerPlan({ ...idle, live: true, canSteer: false });
    expect(plan.mode).toBe('queue');
    expect(plan.showQueueToggle).toBe(false);
  });

  it('will not send to a host it is not connected to', () => {
    const plan = composerPlan({ ...idle, connected: false });
    expect(plan.canSend).toBe(false);
    expect(plan.blocked).toBe('Not connected to a host.');
    expect(plan.stopAvailable).toBe(false);
  });

  it('will not send empty text', () => {
    expect(composerPlan({ ...idle, text: '   ' }).canSend).toBe(false);
    expect(composerPlan({ ...idle, text: '  x ' }).canSend).toBe(true);
  });

  it('holds the second send while one is in flight', () => {
    const plan = composerPlan({ ...idle, sending: true });
    expect(plan.canSend).toBe(false);
    expect(plan.blocked).toBe('Sending…');
  });
});
