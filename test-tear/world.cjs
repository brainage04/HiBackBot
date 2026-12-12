const fs = require('node:fs/promises');
const path = require('node:path');
const assert = require('node:assert/strict');

process.env.DATA_DIR = path.join(__dirname, '.data', String(process.pid));
process.env.LOG_LEVEL = 'error';
const { createInteractionHandler } = require('../src/handler');
const { loadBackup, deleteBackup } = require('../src/backupStore');
const { fakeGuild, interactionFactory } = require('../test/fakes');

const TTL = 300_000;
const ADMIN = '1002';
const IDS = ['2001', '2002', '2003'];
let sequence = 0;

class World {
  constructor() {
    this.time = 0;
    this.world = fakeGuild({ members: [
      { id: '1001', nickname: 'owner' },
      { id: '2001', nickname: 'Alice' },
      { id: '2002', nickname: null },
      { id: '2003', nickname: 'back' },
      { id: '3000', nickname: 'high', position: 10 },
    ] });
    this.world.guild.id = String(9000 + ++sequence);
    this.discord = interactionFactory(this.world, { now: () => this.time });
    this.handler = createInteractionHandler({ now: () => this.time, confirmTtlMs: TTL, rollbackRetryDelaysMs: [0, 0] });
    this.nicks = new Map([['2001', 'Alice'], ['2002', null], ['2003', 'back']]);
    this.backup = new Map();
    this.exists = false;
    this.pending = null;
    this.lastButton = null;
    this.expectedFetches = [];
    this.expectedEdits = [];
    this.expectedText = null;
  }

  async command(command) {
    const start = this.discord.responses.length;
    await this.handler.handle(this.discord.command(ADMIN, command));
    const hasTargets = command === 'setallback'
      ? [...this.nicks.values()].some(nick => nick !== 'back')
      : this.backup.size > 0;
    const response = this.discord.responses.slice(start).find(r => r.components?.length);
    if (hasTargets) {
      if (!response) throw new Error('Expected a confirmation prompt');
      this.lastButton = this.discord.buttonId('Confirm');
      this.pending = { command, at: this.time, id: this.lastButton };
    } else if (response) {
      throw new Error('Unexpected confirmation without targets');
    }
    this.expectedText = hasTargets ? 'Confirm within' : command === 'setallback' ? 'Nobody needs renaming' : 'No backup found';
  }

  async click({ intent = 'confirm', stranger = false, failures = 0, failEdit = false } = {}) {
    if (!this.lastButton) return;
    const pending = this.pending;
    const valid = pending && this.time - pending.at <= TTL;
    const customId = intent === 'cancel' ? this.lastButton.replace(/^confirm:/, 'cancel:') : this.lastButton;
    if (!valid) {
      this.pending = null;
      this.expectedText = 'expired or was already used';
    } else if (stranger) {
      this.expectedText = 'Only the person';
    } else if (intent === 'cancel') {
      this.pending = null;
      this.expectedText = 'Cancelled';
    } else {
      this.pending = null;
      const targetId = '2001';
      this.world.fetchFailures.set(targetId, failures);
      if (failEdit) this.world.failEditIds.add(targetId);
      if (pending.command === 'setallback') {
        let renamed = 0;
        for (const [id, nick] of [...this.nicks].sort(([a], [b]) => a.localeCompare(b))) {
          if (nick === 'back') continue;
          const ok = !(failEdit && id === targetId);
          this.expectedEdits.push({ userId: id, nick: 'back', ok });
          if (ok) {
            this.backup.set(id, nick);
            this.nicks.set(id, 'back');
            renamed++;
          }
        }
        this.exists = true;
        this.expectedText = `Done. Renamed ${renamed} member`;
      } else {
        let restored = 0;
        for (const [id, original] of this.backup) {
          const attempts = id === targetId ? Math.min(failures + 1, 3) : 1;
          for (let n = 0; n < attempts; n++) this.expectedFetches.push(id);
          if (id === targetId && failures >= 3) continue;
          if (this.nicks.has(id) && this.nicks.get(id) === 'back') {
            const ok = !(failEdit && id === targetId);
            this.expectedEdits.push({ userId: id, nick: original, ok });
            if (!ok) continue;
            this.nicks.set(id, original);
            restored++;
          }
          this.backup.delete(id);
        }
        this.exists = this.backup.size > 0;
        this.expectedText = `Done. Restored ${restored} nickname`;
      }
    }
    await this.handler.handle(this.discord.button(stranger ? '1003' : ADMIN, customId));
    this.world.failEditIds.clear();
    this.world.fetchFailures.clear();
    const snapshot = await this.snapshot();
    assert.deepEqual(snapshot.actualNicks, snapshot.expectedNicks, 'intermediate nicknames');
    assert.deepEqual(snapshot.actualBackup, snapshot.expectedBackup, 'intermediate backup');
    assert.deepEqual(snapshot.actualFetches, snapshot.expectedFetches, 'intermediate fetch retries');
    assert.deepEqual(snapshot.actualEdits, snapshot.expectedEdits, 'intermediate edits');
    assert.ok(snapshot.textMatches, 'intermediate handler response');
  }

  async act(action) {
    this.expectedText = null;
    switch (action.op) {
      case 'set': await this.command('setallback'); break;
      case 'rollback': await this.command('rollbackback'); break;
      case 'click': await this.click(action); break;
      case 'tick': this.time += action.ms; break;
      case 'ttl':
        this.nicks.set('2001', 'before-confirmation');
        this.world.addMember({ id: '2001', nickname: 'before-confirmation' });
        await this.command('setallback');
        await this.click({ stranger: true });
        this.time += action.ms;
        await this.click();
        await this.click();
        break;
      case 'drift':
        this.nicks.set(action.id, action.nick);
        this.world.addMember({ id: action.id, nickname: action.nick });
        break;
      case 'leave':
        this.nicks.delete(action.id);
        this.world.removeMember(action.id);
        break;
      case 'cycle':
        await this.command('setallback');
        await this.click();
        this.nicks.set('2003', 'new-name');
        this.world.addMember({ id: '2003', nickname: 'new-name' });
        await this.command('setallback');
        await this.click();
        await this.command('rollbackback');
        await this.click({ failures: action.failures, failEdit: action.failEdit });
        await this.command('rollbackback');
        await this.click();
        break;
      default: throw new Error(`Unknown action ${action.op}`);
    }
    return this.snapshot();
  }

  async snapshot() {
    const disk = await loadBackup(this.world.guild.id);
    const actualNicks = Object.fromEntries(IDS.map(id => [id, this.world.nick(id) === undefined ? '<left>' : this.world.nick(id)]));
    const expectedNicks = Object.fromEntries(IDS.map(id => [id, this.nicks.has(id) ? this.nicks.get(id) : '<left>']));
    return {
      actualNicks, expectedNicks,
      actualBackup: disk?.entries.map(e => [e.userId, e.previousNickname]).sort(),
      expectedBackup: this.exists ? [...this.backup].sort() : undefined,
      actualFetches: [...this.world.fetches], expectedFetches: [...this.expectedFetches],
      actualEdits: [...this.world.edits], expectedEdits: [...this.expectedEdits],
      textMatches: this.expectedText === null || this.discord.lastText().includes(this.expectedText),
      protectedUntouched: this.world.nick('1001') === 'owner' && this.world.nick('3000') === 'high' && this.world.nick('100') === null,
      unlocked: this.handler.busyGuilds.size === 0,
    };
  }

  async close() {
    await deleteBackup(this.world.guild.id);
    await fs.rmdir(process.env.DATA_DIR).catch(error => {
      if (error.code !== 'ENOTEMPTY' && error.code !== 'ENOENT') throw error;
    });
  }
}
module.exports = { World };
