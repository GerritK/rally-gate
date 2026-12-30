import { AccessRole } from '@rally-gate/shared';
import type { Request, Response } from 'express';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DataSource } from 'typeorm';
import { ChangeRecord } from '../changes/change-record.entity';
import { ChangesController } from '../changes/changes.controller';
import { recordChange } from '../changes/record-change';
import { LobbyAuthController } from '../lobby/lobby-auth.controller';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { Device } from './device.entity';
import { Invitation } from './invitation.entity';
import { ensureSetupToken, organiserFile, setPassword } from './organiser';
import { PasswordLogins } from './password-logins';

const PASSWORD = 'correct horse';

/** One phone: keeps the cookie the way a browser does. */
class Phone {
  cookie = '';
  readonly res = {
    cookie: (name: string, value: string) => {
      this.cookie = `${name}=${value}`;
    },
    clearCookie: () => {
      this.cookie = '';
    },
  } as unknown as Response;

  get req() {
    return {
      socket: { remoteAddress: '192.168.1.20' },
      headers: { cookie: this.cookie },
    } as Request;
  }

  get token() {
    return this.cookie.split('=')[1] ?? '';
  }
}

describe('password logins', () => {
  const env = process.env;
  let dir: string;
  let open: DataSource[];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'password-logins-'));
    process.env = { ...env, EVENTS_DIR: dir };
    open = [];
    setPassword(PASSWORD);
  });

  afterEach(async () => {
    for (const db of open) await db.destroy();
    process.env = env;
    rmSync(dir, { recursive: true, force: true });
  });

  /** What a boot into an event makes, with nothing left from the one before. */
  async function event(name: string) {
    const db = await new DataSource({
      type: 'better-sqlite3',
      database: join(dir, `${name}.rallygate`),
      entities: [Device, Invitation, ChangeRecord],
      synchronize: true,
    }).initialize();
    open.push(db);
    const logins = new PasswordLogins();
    const auth = new AuthService(
      db.getRepository(Invitation),
      db.getRepository(Device),
      logins,
    );
    const changes = new ChangesController(
      db.getRepository(ChangeRecord),
      db.getRepository(Device),
      db.getRepository(Invitation),
    );
    return { db, auth, changes, controller: new AuthController(auth, logins) };
  }
  const lobby = () => new LobbyAuthController(new PasswordLogins());
  const login = (phone: Phone, controller = lobby()) =>
    controller.login({ password: PASSWORD }, phone.req, phone.res);

  it('is the organiser in the lobby and in every event', async () => {
    const phone = new Phone();
    expect(login(phone)).toMatchObject({ role: 'ORGANISER', lobby: true });
    for (const name of ['a', 'b']) {
      const { auth } = await event(name);
      expect(await auth.principalForToken(phone.token)).toMatchObject({
        role: AccessRole.ORGANISER,
        device: { number: 1 },
      });
    }
    expect(lobby().session(phone.req).role).toBe('ORGANISER');
    expect(readFileSync(organiserFile(), 'utf8')).not.toContain(phone.token);
  });

  it('is one device in an event, also when its first requests come together', async () => {
    const [one, two] = [new Phone(), new Phone()];
    login(one);
    login(two);
    const { auth } = await event('a');
    const principals = await Promise.all(
      [one, one, two, one].map((p) => auth.principalForToken(p.token)),
    );
    const numbers = principals.map((p) => p?.device?.number);
    expect(new Set(numbers)).toEqual(new Set([1, 2]));
    expect(numbers[0]).toBe(numbers[1]);
    expect(await auth.listDevices()).toHaveLength(2);
  });

  it("is named in an event's history without its hash or the server's file", async () => {
    const phone = new Phone();
    login(phone);
    const { db, auth, changes } = await event('a');
    const principal = await auth.principalForToken(phone.token);
    await recordChange(db.manager, principal!.device!.id, {
      action: 'VOID' as ChangeRecord['action'],
      entryId: 'e1',
      stageId: 'ss1',
      subjectId: 'r1',
    });
    rmSync(organiserFile());
    expect(await changes.findForEntry('e1')).toMatchObject([
      { by: { role: 'ORGANISER', label: null, number: 1 } },
    ]);
    expect(await db.getRepository(Device).find()).toMatchObject([
      { tokenHash: null },
    ]);
    expect(await auth.principalForToken(phone.token)).toBeNull();
  });

  it("doesn't come from the event file", async () => {
    const { db, auth } = await event('a');
    const phone = new Phone();
    login(phone);
    const { tokenHash } = new PasswordLogins().list()[0];
    rmSync(organiserFile());
    await db.getRepository(Device).insert({
      invitationId: null,
      number: 1,
      tokenHash,
      createdAt: new Date(),
    });
    expect(await auth.principalForToken(phone.token)).toBeNull();
  });

  it('stays blocked in every event and the lobby, until unblocked', async () => {
    const phone = new Phone();
    login(phone);
    const a = await event('a');
    const [{ id }] = await a.auth.listDevices();
    await a.auth.setDeviceBlocked(id, true);
    expect(await a.auth.principalForToken(phone.token)).toBeNull();
    expect(lobby().session(phone.req).role).toBeNull();
    // Logging out must not take it off the list.
    lobby().logout(phone.req, new Phone().res);
    const b = await event('b');
    expect(await b.auth.principalForToken(phone.token)).toBeNull();
    expect(await b.auth.listDevices()).toMatchObject([{ id, blocked: true }]);
    await b.auth.setDeviceBlocked(id, false);
    expect(await a.auth.principalForToken(phone.token)).not.toBeNull();
  });

  it('ends with Log out, for a copy of the cookie too', async () => {
    const phone = new Phone();
    login(phone);
    const { token } = phone;
    const { auth, controller } = await event('a');
    controller.logout(phone.req, phone.res);
    expect(phone.cookie).toBe('');
    expect(await auth.principalForToken(token)).toBeNull();
    expect(await auth.listDevices()).toEqual([]);
  });

  it('ends when the same browser redeems an invitation, which stays with its event', async () => {
    const phone = new Phone();
    login(phone);
    const { token } = phone;
    const a = await event('a');
    const { code } = await a.auth.createInvitation({
      label: 'Anna',
      role: AccessRole.STAGE_MARSHAL,
      stageIds: ['ss1'],
    });
    await a.controller.redeem({ code }, null, phone.req, phone.res);
    expect(await a.auth.principalForToken(token)).toBeNull();
    expect(await a.auth.principalForToken(phone.token)).toMatchObject({
      role: AccessRole.STAGE_MARSHAL,
    });
    expect(lobby().session(phone.req).role).toBeNull();
    const b = await event('b');
    expect(await b.auth.principalForToken(phone.token)).toBeNull();
  });

  it('a new password ends every login but the one that set it, a reset all', async () => {
    const [mine, other] = [new Phone(), new Phone()];
    login(mine);
    login(other);
    const { auth, controller } = await event('a');
    const principal = await auth.principalForToken(mine.token);
    controller.password({ password: 'my own one' }, principal!);
    expect(await auth.principalForToken(mine.token)).not.toBeNull();
    expect(await auth.principalForToken(other.token)).toBeNull();
    ensureSetupToken(true);
    expect(await auth.principalForToken(mine.token)).toBeNull();
  });
});
