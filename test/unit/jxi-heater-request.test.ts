// Jandy JXi / JXiQ 0x0C request forms and the fallback between them (discussion #1128).
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fx = vi.hoisted(() => ({
    sent: [] as any[],
    answers: (_payload: number[]) => true as boolean,
    units: 'F',
    bodies: new Map<number, any>(),
    sheater: {} as any,
}));

// Heater.ts imports its timers from the node module; polls are driven by hand here.
vi.mock('timers', () => ({ setTimeout: () => ({}), clearTimeout: () => {} }));
vi.mock('../../logger/Logger', () => ({ logger: {
    error: () => {}, warn: () => {}, info: () => {}, verbose: () => {}, debug: () => {}, silly: () => {},
} }));
vi.mock('../../controller/nixie/NixieEquipment', () => ({
    NixieEquipment: class { constructor(public controlPanel: any) {} }, NixieChildEquipment: class {}, NixieEquipmentCollection: class extends Array {},
}));
vi.mock('../../controller/nixie/Nixie', () => ({ NixieControlPanel: class {} }));
vi.mock('../../web/Server', () => ({ webApp: {}, InterfaceServerResponse: class {} }));
vi.mock('../../controller/comms/Comms', () => ({ conn: {} }));
vi.mock('../../controller/Lockouts', () => ({ delayMgr: {} }));
vi.mock('../../controller/Equipment', () => ({ sys: { board: { valueMaps: {
    tempUnits: { getName: () => fx.units }, equipmentCommStatus: { getValue: () => 1 },
} } }, Heater: class {}, HeaterCollection: class {}, Body: class {} }));
vi.mock('../../controller/State', () => ({ state: {
    temps: { units: 0, bodies: { getItemById: (id: number) => fx.bodies.get(id) } },
    heaters: { getItemById: () => fx.sheater },
    equipment: { messages: { setMessageByCode: () => {}, removeItemByCode: () => {} } },
}, HeaterState: class {}, BodyTempState: class {} }));
vi.mock('../../controller/comms/messages/Messages', () => ({
    Protocol: { Jandy: 'jandy' }, Response: { create: (o: any) => o }, Inbound: class {},
    Outbound: { create: (o: any) => ({ ...o, sendAsync: async () => {
        if (o.action === 0x0C) fx.sent.push(o.payload);
        if (!fx.answers(o.payload)) throw new Error('Message aborted');
        return true;
    } }) },
}));

import { buildJxiPayload, NixieJxiHeater } from '../../controller/nixie/heaters/Heater';

const SHORT_IDLE = [0x00];
const make = async () => {
    const h: any = new NixieJxiHeater({} as any, { id: 256, name: 'Heater', address: 104 } as any);
    await new Promise(resolve => setImmediate(resolve)); // first poll starts in the constructor
    return h;
};
const poll = (h: any) => h.pollEquipmentAsync();

beforeEach(() => {
    fx.sent.length = 0;
    fx.units = 'F';
    fx.answers = () => true;
    fx.sheater = { id: 256, name: 'Heater', bodyId: 1, startupDelay: false };
    fx.bodies = new Map([[1, { isOn: true, heatSetpoint: 85, temp: 79 }], [2, { isOn: false, heatSetpoint: 102 }]]);
});

describe('buildJxiPayload', () => {
    const base = { full: true, heating: false, spa: false, bodyOn: true, poolSetpoint: 85, spaSetpoint: 102, waterTemp: 79 };
    it('matches the AquaLink RS captures documented in AqualinkD', () => {
        expect(buildJxiPayload(base)).toEqual([0x11, 0x55, 0x66, 0x4f]);
        expect(buildJxiPayload({ ...base, heating: true })).toEqual([0x19, 0x55, 0x66, 0x4f]);
    });
    it('uses the spa modes', () => {
        expect(buildJxiPayload({ ...base, spa: true })[0]).toBe(0x12);
        expect(buildJxiPayload({ ...base, spa: true, heating: true })[0]).toBe(0x1A);
    });
    it('sends mode 0 and an unknown temp when no body is on', () => {
        expect(buildJxiPayload({ ...base, bodyOn: false, waterTemp: undefined })).toEqual([0x00, 85, 102, 0xFF]);
    });
    it('keeps the short request unchanged', () => {
        expect(buildJxiPayload({ ...base, full: false })).toEqual([0x00]);
        expect(buildJxiPayload({ ...base, full: false, heating: true })).toEqual([0xE9]);
        expect(buildJxiPayload({ ...base, full: false, heating: true, spa: true })).toEqual([0xEE]);
    });
});

describe('NixieJxiHeater request fallback', () => {
    it('stays on the short request for a heater that answers it, even after a dropout', async () => {
        const h = await make();
        fx.answers = () => false;
        await poll(h); await poll(h);
        fx.answers = () => true;
        await poll(h);
        expect(fx.sent).toEqual([SHORT_IDLE, SHORT_IDLE, SHORT_IDLE, SHORT_IDLE]);
    });
    it('moves to the full request when only that is answered, then keeps it', async () => {
        fx.answers = p => p.length === 4;
        const h = await make();
        await poll(h); await poll(h);
        expect(fx.sent).toEqual([SHORT_IDLE, [0x11, 85, 102, 79], [0x11, 85, 102, 79]]);
        h.isOn = true;
        await poll(h);
        expect(fx.sent[3]).toEqual([0x19, 85, 102, 79]);
    });
    it('alternates while nothing answers', async () => {
        fx.answers = () => false;
        const h = await make();
        await poll(h); await poll(h); await poll(h);
        expect(fx.sent.map(p => p.length)).toEqual([1, 4, 1, 4]);
    });
    it('sends Fahrenheit when njsPC runs in Celsius', async () => {
        fx.units = 'C';
        fx.bodies.set(1, { isOn: true, heatSetpoint: 30, temp: 26 });
        fx.bodies.set(2, { isOn: false, heatSetpoint: 39 });
        fx.answers = p => p.length === 4;
        const h = await make();
        await poll(h);
        expect(fx.sent[1]).toEqual([0x11, 86, 102, 79]);
    });
    it('drops the heat call when the heater is closed', async () => {
        fx.answers = p => p.length === 4;
        const h = await make();
        await poll(h);
        h.isOn = true;
        await h.closeAsync();
        expect(fx.sent.at(-1)[0]).toBe(0x11);
    });
});
