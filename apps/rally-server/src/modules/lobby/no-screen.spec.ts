import type { Request, Response } from 'express';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Repository } from 'typeorm';
import { AuthService } from '../auth/auth.service';
import type { Device } from '../auth/device.entity';
import type { Invitation } from '../auth/invitation.entity';
import { ensureSetupToken, setPassword } from '../auth/organiser';
import { PasswordLogins } from '../auth/password-logins';
import { LobbyAuthController } from './lobby-auth.controller';

/** A standalone server without a screen (`NO_SCREEN=1`) and a laptop. */
describe('NO_SCREEN', () => {
  const env = process.env;
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'no-screen-'));
    process.env = { ...env, EVENTS_DIR: dir };
    for (const key of ['DB_PATH', 'LOBBY']) {
      delete process.env[key];
    }
    delete process.env.NO_SCREEN;
  });

  afterEach(() => {
    process.env = env;
    jest.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  describe('start.js', () => {
    /** LOBBY as the server sees it on its first start and after exit code 75. */
    function lobbyOnStarts(): string[] {
      const server = join(dir, 'rally-server/dist');
      mkdirSync(server, { recursive: true });
      cpSync(
        join(__dirname, '../../../../../deploy/standalone/start.js'),
        join(dir, 'start.js'),
      );
      const log = join(dir, 'starts');
      writeFileSync(
        join(server, 'main.js'),
        `const { appendFileSync, readFileSync } = require('node:fs');
         appendFileSync(${JSON.stringify(log)}, (process.env.LOBBY ?? '-') + ' ');
         const starts = readFileSync(${JSON.stringify(log)}, 'utf8').trim().split(' ');
         process.exit(starts.length < 2 ? 75 : 0);`,
      );
      const run = spawnSync(process.execPath, [join(dir, 'start.js')], {
        env: {
          ...process.env,
          // For @rally-gate/shared, and away from this computer's own versions.
          NODE_PATH: join(__dirname, '../../../../../node_modules'),
          LOCALAPPDATA: dir,
          HOME: dir,
        },
      });
      expect(run.status).toBe(0);
      return readFileSync(log, 'utf8').trim().split(' ');
    }

    it('asks for the lobby on a laptop, on the first start only', () => {
      expect(lobbyOnStarts()).toEqual(['1', '-']);
    });

    it('never asks for it without a screen', () => {
      process.env.NO_SCREEN = '1';
      expect(lobbyOnStarts()).toEqual(['-', '-']);
    });
  });

  describe('setup link', () => {
    const lobby = () => new LobbyAuthController(new PasswordLogins());
    const event = () =>
      new AuthService(
        {} as Repository<Invitation>,
        {} as Repository<Device>,
        new PasswordLogins(),
      );

    async function printed(server: LobbyAuthController | AuthService) {
      const log = jest.spyOn(console, 'log').mockImplementation(() => {});
      log.mockClear();
      await server.onApplicationBootstrap();
      return log.mock.calls.join('\n');
    }

    it('is not printed on a laptop', async () => {
      expect(await printed(lobby())).toBe('');
      expect(await printed(event())).toBe('');
    });

    it('is printed without a screen, in the lobby and in an event, until a password is set', async () => {
      process.env.NO_SCREEN = '1';
      const link = `/login?setup=${ensureSetupToken()}`;
      expect(await printed(lobby())).toContain(link);
      expect(await printed(event())).toContain(link);
      setPassword('correct horse');
      expect(await printed(lobby())).toBe('');
      expect(await printed(event())).toBe('');
    });

    it('sets the first password in the lobby, once, and only that logs in', () => {
      const controller = lobby();
      const req = {
        socket: { remoteAddress: '192.168.1.20' },
        headers: {},
      } as Request;
      const res = { cookie: jest.fn() } as unknown as Response;
      const token = ensureSetupToken();
      const refused = (action: () => unknown, status: number) =>
        expect(action).toThrow(expect.objectContaining({ status }) as Error);

      refused(
        () => controller.setup({ token: 'guess', password: 'my own one' }),
        401,
      );
      controller.setup({ token, password: 'correct horse' });
      expect(controller.session(req).role).toBeNull();
      refused(() => controller.setup({ token, password: 'my own one' }), 401);

      const login = (password: string) =>
        controller.login({ password }, req, res);
      expect(login('correct horse')).toMatchObject({
        role: 'ORGANISER',
        lobby: true,
      });
      for (let i = 0; i < 5; i++) refused(() => login('my own one'), 401);
      refused(() => login('correct horse'), 429);
    });
  });
});
