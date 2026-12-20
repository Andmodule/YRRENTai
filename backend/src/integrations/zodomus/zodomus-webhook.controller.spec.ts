import { ForbiddenException, Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { ZodomusSyncService } from './zodomus-sync.service';
import { ZodomusWebhookController } from './zodomus-webhook.controller';

// The real sync service pulls in the whole persistence layer; the controller only needs its DI token.
jest.mock('./zodomus-sync.service', () => ({ ZodomusSyncService: class {} }));

const SECRET = 'whk-secret-0123456789';

describe('ZodomusWebhookController logging', () => {
  let logged: string[];
  const processWebhookEvent = jest.fn();

  const controller = new ZodomusWebhookController(
    { processWebhookEvent } as unknown as ZodomusSyncService,
    { get: () => SECRET } as unknown as ConfigService,
  );

  beforeEach(() => {
    logged = [];
    processWebhookEvent.mockReset();
    for (const level of ['log', 'warn', 'error'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation((message: unknown) => {
        logged.push(String(message));
      });
    }
  });

  afterEach(() => jest.restoreAllMocks());

  it.each(['webhookKey', 'token'])('masks %s when required fields are missing', async (field) => {
    const body = { [field]: SECRET, channelId: 1, propertyId: '123' };

    await expect(controller.handleWebhook(body)).resolves.toEqual({ ok: true });

    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain(`"${field}":"***"`);
    expect(logged[0]).toContain('"propertyId":"123"');
    expect(logged[0]).not.toContain(SECRET);
    expect(processWebhookEvent).not.toHaveBeenCalled();
  });

  it('masks both fields at once, including the one not used for the key check', async () => {
    await controller.handleWebhook({ webhookKey: SECRET, token: 'other-token-value' });

    expect(logged[0]).not.toContain(SECRET);
    expect(logged[0]).not.toContain('other-token-value');
  });

  it('writes no part of a wrong key to the log and still answers 403', async () => {
    await expect(controller.handleWebhook({ token: `${SECRET}-typo` })).rejects.toThrow(ForbiddenException);

    expect(logged).toEqual(['Zodomus webhook: invalid key — received=***']);
  });

  it('keeps the secret out of the log of an accepted delivery', async () => {
    const body = { webhookKey: SECRET, channelId: 1, propertyId: '123', reservationId: '456' };

    await expect(controller.handleWebhook(body)).resolves.toEqual({ ok: true });

    expect(logged.join('\n')).not.toContain(SECRET);
    expect(processWebhookEvent).toHaveBeenCalledWith('123', 1, '456', 1);
  });
});
