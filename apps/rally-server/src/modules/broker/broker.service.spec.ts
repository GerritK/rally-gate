import { EventEmitter2 } from '@nestjs/event-emitter';
import { connectAsync, MqttClient } from 'mqtt';
import { AddressInfo } from 'net';
import { setTimeout as delay } from 'node:timers/promises';
import { GatePairingService } from '../gates/gate-pairing.service';
import { BrokerService } from './broker.service';

describe('BrokerService acknowledgement', () => {
  let broker: BrokerService;
  let gate: MqttClient | null = null;

  afterEach(async () => {
    await gate?.endAsync(true);
    await broker.onModuleDestroy();
  });

  /** A gate-agent's session: persistent, so a dropped connection resends. */
  async function connectTo(events: EventEmitter2): Promise<MqttClient> {
    process.env.MQTT_PORT = '0';
    broker = new BrokerService(events, {
      allowsAnonymous: true,
    } as unknown as GatePairingService);
    await broker.onModuleInit();
    const { port } = (
      broker as unknown as { server: { address(): AddressInfo } }
    ).server.address();
    return connectAsync(`mqtt://127.0.0.1:${port}`, {
      clientId: 'G1',
      clean: false,
      reconnectPeriod: 100,
    });
  }

  it('withholds the PUBACK until the detection is stored, so the gate sends it again', async () => {
    // The database refused the first delivery.
    const store = jest
      .fn()
      .mockRejectedValueOnce(new Error('SQLITE_BUSY'))
      .mockResolvedValue(undefined);
    const events = new EventEmitter2();
    events.on('mqtt.message', store);
    gate = await connectTo(events);
    await gate.publishAsync('rally/gates/G1/detections', 'e1', { qos: 1 });

    // publishAsync resolves on the PUBACK, which only the second delivery got.
    expect(store).toHaveBeenCalledTimes(2);
    expect(
      (store.mock.calls[1] as [{ payload: Buffer }])[0].payload.toString(),
    ).toBe('e1');
  });

  it('withholds the PUBACK while nothing listens yet', async () => {
    const events = new EventEmitter2();
    gate = await connectTo(events);
    const acknowledged = gate.publishAsync('rally/gates/G1/detections', 'e1', {
      qos: 1,
    });
    await new Promise((resolve) => gate!.once('close', resolve));
    const store = jest.fn().mockResolvedValue(undefined);
    events.on('mqtt.message', store);
    await acknowledged;
    expect(store).toHaveBeenCalledTimes(1);
  });

  it('on closing, acknowledges what is being stored and takes nothing new', async () => {
    let stored = () => {};
    const store = jest
      .fn()
      .mockImplementation(
        () => new Promise<void>((resolve) => (stored = resolve)),
      );
    const events = new EventEmitter2();
    events.on('mqtt.message', store);
    gate = await connectTo(events);
    const publish = (id: string) =>
      gate!.publishAsync('rally/gates/G1/detections', id, { qos: 1 });
    const first = publish('e1');
    while (store.mock.calls.length === 0) await delay(5);

    const closed = broker.onModuleDestroy();
    let second = false;
    publish('e2').then(
      () => (second = true),
      () => {},
    );
    stored();
    await Promise.all([first, closed]);
    expect(store).toHaveBeenCalledTimes(1);
    expect(second).toBe(false);
  });
});
