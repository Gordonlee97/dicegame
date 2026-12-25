const test = require('node:test');
const assert = require('node:assert/strict');

async function setup(t) {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const { createReconnector } = await import('../client/reconnect.js');
    const calls = { connect: 0, giveUp: 0 };
    const reconnector = createReconnector({
        connect: () => { calls.connect += 1; },
        giveUp: () => { calls.giveUp += 1; }
    });
    return { reconnector, calls };
}

test('reconnector retries with growing delays until connected', async t => {
    const { reconnector, calls } = await setup(t);

    reconnector.lost();
    assert.equal(reconnector.active, true);
    t.mock.timers.tick(500);
    assert.equal(calls.connect, 1);

    reconnector.lost();
    t.mock.timers.tick(999);
    assert.equal(calls.connect, 1);
    t.mock.timers.tick(1);
    assert.equal(calls.connect, 2);

    reconnector.stop();
    t.mock.timers.tick(120000);
    assert.equal(reconnector.active, false);
    assert.equal(calls.connect, 2);
    assert.equal(calls.giveUp, 0);
});

test('reconnector retries an attempt that hangs', async t => {
    const { reconnector, calls } = await setup(t);
    reconnector.lost();
    t.mock.timers.tick(500);
    t.mock.timers.tick(8000);
    t.mock.timers.tick(1000);
    assert.equal(calls.connect, 2);
});

test('reconnector gives up once after the window passes', async t => {
    const { reconnector, calls } = await setup(t);
    reconnector.lost();
    for (let second = 0; second < 290; second += 1) {
        t.mock.timers.tick(1000);
    }
    assert.equal(calls.giveUp, 0);
    for (let second = 0; second < 40; second += 1) {
        t.mock.timers.tick(1000);
    }
    assert.equal(calls.giveUp, 1);
    assert.equal(reconnector.active, false);
});

test('waking up retries at once and restarts the window', async t => {
    const { reconnector, calls } = await setup(t);
    reconnector.lost();
    t.mock.timers.setTime(10 * 60 * 1000); // phone slept: the clock moved on
    const before = calls.connect;
    reconnector.retryNow();
    assert.equal(calls.connect, before + 1);
    reconnector.lost();
    assert.equal(calls.giveUp, 0);
    assert.equal(reconnector.active, true);
});
