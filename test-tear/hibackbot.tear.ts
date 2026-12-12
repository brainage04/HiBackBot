import { assert, choice, expect, host, test, type Choice } from '@anomaly/tear/mbt';
import { World } from './world.cjs';

type Action =
  | { op: 'set' | 'rollback' }
  | { op: 'click'; intent: 'confirm' | 'cancel'; stranger: boolean; failures: number; failEdit: boolean }
  | { op: 'tick'; ms: number }
  | { op: 'ttl'; ms: number }
  | { op: 'drift'; id: string; nick: string | null }
  | { op: 'leave'; id: string }
  | { op: 'cycle'; failures: number; failEdit: boolean };

const discordHost = host({
  open: () => new World(),
  act: (world: World, action: Action) => world.act(action),
  observe: (world: World) => world.snapshot(),
  close: world => world.close(),
});

export const nicknameSuite = test<Action, undefined, { discord: typeof discordHost }>({
  id: 'hibackbot-confirm-merge-rollback',
  maxSteps: 24,
  hosts: { discord: discordHost },
  choices() {
    const actions: Choice<Action>[] = [choice({ op: 'set' }), choice({ op: 'rollback' })];
    for (const failures of [0, 1, 2, 3]) {
      for (const failEdit of [false, true]) {
        actions.push(choice({ op: 'click', intent: 'confirm', stranger: false, failures, failEdit }));
        actions.push(choice({ op: 'cycle', failures, failEdit }));
      }
    }
    actions.push(choice({ op: 'click', intent: 'cancel', stranger: false, failures: 0, failEdit: false }));
    for (const ms of [299_999, 300_000, 300_001]) actions.push(choice({ op: 'ttl', ms }));
    actions.push(choice({ op: 'click', intent: 'confirm', stranger: true, failures: 0, failEdit: false }));
    for (const ms of [1, 299_999, 300_000, 300_001]) actions.push(choice({ op: 'tick', ms }));
    for (const id of ['2001', '2002', '2003']) {
      actions.push(choice({ op: 'leave', id }));
      for (const nick of [null, 'back', 'changed']) actions.push(choice({ op: 'drift', id, nick }));
    }
    return actions;
  },
  act(world, action) { world.hosts.discord.send(action); },
  check(world) {
    const s = world.snapshots.discord;
    expect(s.actualNicks, 'nicknames-match-independent-model').toEqual(s.expectedNicks);
    expect(s.actualBackup, 'backup-survives-repeated-runs-and-failed-rollback').toEqual(s.expectedBackup);
    expect(s.actualFetches, 'fetch-retries-are-bounded-and-exact').toEqual(s.expectedFetches);
    expect(s.actualEdits, 'only-confirmed-eligible-members-are-edited').toEqual(s.expectedEdits);
    assert(s.textMatches, 'handler-reports-command-result');
    assert(s.protectedUntouched, 'owner-bot-and-higher-role-never-renamed');
    assert(s.unlocked, 'guild-lock-released-after-every-run');
  },
});
