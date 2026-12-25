const test = require('node:test');
const assert = require('node:assert/strict');

const GameManager = require('../game/GameManager');
const Bid = require('../game/Bid');

const TURN_MS = 30000;
const AWAY_MS = 10000;
const REVEAL_CAP_MS = 15000;

// Three humans, no computer players, on a mocked clock. It is Ann's turn.
function setup(t, { timer = false } = {}) {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const sent = [];
    const manager = new GameManager({
        send: (ws, payload) => sent.push({ ws, payload }),
        minPlayersToStart: 2,
        maxPlayersPerRoom: 6,
        startingDicePerPlayer: 5,
        rollDice: count => Array.from({ length: count }, () => 2),
        bot: { delayMinMs: 1000, delayMaxMs: 1000, turnTimerMs: TURN_MS, awayTurnMs: AWAY_MS, revealWaitCapMs: REVEAL_CAP_MS }
    });
    const sockets = {};
    const tokens = {};
    for (const name of ['Ann', 'Bob', 'Cat']) {
        sockets[name] = { name, close() {} };
        manager.join(sockets[name], { type: 'join', name, roomId: 'humans' });
        tokens[name] = sent.findLast(entry => entry.ws === sockets[name] && entry.payload.type === 'joined').payload.reconnectToken;
    }
    manager.handleStartGame(sockets.Ann);
    const game = manager.games.get('humans');
    const player = name => game.players.find(candidate => candidate.name === name);
    game.players.sort((a, b) => a.name.localeCompare(b.name));
    game.round.turnIndex = 0;
    if (timer) {
        manager.handleTurnTimerSetting(sockets.Ann, { enabled: true });
    } else {
        manager.broadcastState(game);
    }
    t.after(() => manager.deleteRoom('humans'));

    return {
        manager, game, sockets, player,
        tick: ms => t.mock.timers.tick(ms),
        turn: () => game.getCurrentTurnPlayer().name,
        drop: name => manager.removeBySocket(sockets[name]),
        rejoin(name) {
            sockets[name] = { name, close() {} };
            manager.join(sockets[name], { type: 'join', name, roomId: 'humans', reconnectToken: tokens[name], resume: true });
        },
        lastState: name => sent.findLast(entry => entry.ws === sockets[name] && 'phase' in entry.payload).payload
    };
}

test('the computer plays a turn that runs out of time', t => {
    const { game, player, tick, turn } = setup(t, { timer: true });

    tick(TURN_MS - 1);
    assert.equal(turn(), 'Ann');
    tick(1);

    assert.equal(game.round.lastBid.playerId, player('Ann').id);
    assert.equal(turn(), 'Bob');
    assert.equal(game.actionLog.filter(line => line === 'Ann ran out of time. The computer played this turn.').length, 1);
});

test('a connected player is never rushed while the timer is off', t => {
    const { game, tick, turn, lastState } = setup(t);

    tick(TURN_MS * 20);

    assert.equal(turn(), 'Ann');
    assert.equal(game.round.lastBid, null);
    assert.equal(lastState('Bob').turnRemainingMs, null);
});

test('unrelated broadcasts do not extend the turn', t => {
    const { manager, game, tick, turn, lastState } = setup(t, { timer: true });
    assert.equal(lastState('Bob').turnRemainingMs, TURN_MS);
    assert.equal(lastState('Bob').turnTimerMs, TURN_MS);

    tick(20000);
    manager.broadcastState(game);
    assert.equal(lastState('Bob').turnRemainingMs, TURN_MS - 20000);
    tick(10000);

    assert.equal(turn(), 'Bob');
});

test('playing in time cancels the timeout and gives the next player a full turn', t => {
    const { manager, sockets, tick, turn, lastState } = setup(t, { timer: true });
    tick(TURN_MS - 1000);

    manager.handleBid(sockets.Ann, { quantity: 1, face: 2 });
    assert.equal(lastState('Bob').turnRemainingMs, TURN_MS);
    tick(TURN_MS - 1);

    assert.equal(turn(), 'Bob');
});

test('switching the timer on starts a full turn and switching it off cancels it', t => {
    const { manager, sockets, tick, turn, lastState } = setup(t);
    tick(60000);

    manager.handleTurnTimerSetting(sockets.Bob, { enabled: true });
    assert.equal(lastState('Ann').turnRemainingMs, TURN_MS);
    tick(TURN_MS - 1);
    manager.handleTurnTimerSetting(sockets.Bob, { enabled: false });
    assert.equal(lastState('Ann').turnRemainingMs, null);
    tick(TURN_MS * 5);

    assert.equal(turn(), 'Ann');
});

test('a disconnected player is played for after a short wait, even with the timer off', t => {
    const { game, drop, tick, turn } = setup(t);
    drop('Ann');

    tick(AWAY_MS - 1);
    assert.equal(turn(), 'Ann');
    tick(1);

    assert.equal(turn(), 'Bob');
    assert.ok(game.actionLog.includes('Ann is disconnected. The computer played this turn.'));
});

test('a player who has been away for a while does not hold up later turns', t => {
    const { manager, sockets, drop, tick, turn } = setup(t);
    drop('Bob');
    tick(AWAY_MS);
    manager.handleBid(sockets.Ann, { quantity: 1, face: 2 });

    tick(999);
    assert.equal(turn(), 'Bob');
    tick(1);

    assert.notEqual(turn(), 'Bob');
});

test('coming back in time cancels the away move', t => {
    const { drop, rejoin, tick, turn } = setup(t);
    drop('Ann');
    tick(AWAY_MS - 1);
    rejoin('Ann');

    tick(TURN_MS * 2);

    assert.equal(turn(), 'Ann');
});

test('dropping and coming back does not buy extra time', t => {
    const { drop, rejoin, tick, turn, lastState } = setup(t, { timer: true });
    tick(15000);
    drop('Ann');
    tick(5000);
    rejoin('Ann');
    assert.equal(lastState('Ann').turnRemainingMs, TURN_MS - 20000);

    tick(9999);
    assert.equal(turn(), 'Ann');
    tick(1);
    assert.equal(turn(), 'Bob');
});

test('the clock starts when everyone has closed the reveal', t => {
    const { manager, game, sockets, player, tick, turn, lastState } = setup(t, { timer: true });
    game.round.lastBid = new Bid(1, 2, player('Cat').id);
    manager.handleDudo(sockets.Ann); // a correct bid, so Ann loses a die and opens the next round
    const { eventId } = game.round.lastResolution;
    const opener = turn();
    assert.equal(lastState('Bob').turnRemainingMs, null);

    tick(10000);
    for (const name of ['Ann', 'Bob', 'Cat']) {
        manager.handleRevealDone(sockets[name], { eventId });
    }
    assert.equal(lastState('Bob').turnRemainingMs, TURN_MS);
    tick(TURN_MS - 1);
    assert.equal(turn(), opener);
    tick(1);
    assert.notEqual(turn(), opener);
});

test('nothing is played while everyone is disconnected', t => {
    const { game, drop, tick } = setup(t, { timer: true });
    drop('Ann');
    drop('Bob');
    drop('Cat');

    tick(45000);

    assert.equal(game.round.lastBid, null);
});

test('a seat is held for 5 minutes during a game and 1 minute in the lobby', t => {
    const { manager, game, sockets, player, drop, tick } = setup(t);
    drop('Cat');
    tick(5 * 60000 - 1);
    assert.ok(player('Cat'));
    tick(1);
    assert.equal(player('Cat'), undefined);

    manager.handleEndGame(sockets.Ann);
    drop('Bob');
    tick(60000);
    assert.equal(player('Bob'), undefined);
    assert.equal(game.players.length, 1);
});

test('a pause with nobody connected keeps the time that was left', t => {
    const { drop, rejoin, tick, turn, lastState } = setup(t, { timer: true });
    drop('Bob');
    drop('Cat');
    tick(25000);
    drop('Ann');
    tick(20000);
    rejoin('Ann');
    assert.equal(lastState('Ann').turnRemainingMs, TURN_MS - 25000);

    tick(4999);
    assert.equal(turn(), 'Ann');
    tick(1);
    assert.notEqual(turn(), 'Ann');
});

test('the seat hold follows the game when it starts or ends', t => {
    const { manager, sockets, player, drop, tick } = setup(t);
    drop('Cat');
    tick(30000);
    manager.handleEndGame(sockets.Ann);
    tick(29999);
    assert.ok(player('Cat'));
    tick(1);
    assert.equal(player('Cat'), undefined);

    drop('Bob');
    tick(30000);
    manager.handleAddBot(sockets.Ann);
    manager.handleStartGame(sockets.Ann);
    tick(4 * 60000);
    assert.ok(player('Bob'));
    tick(30000);
    assert.equal(player('Bob'), undefined);
});

test('the reconnect reply already carries the right time left', t => {
    const { manager, drop, rejoin, tick } = setup(t, { timer: true });
    const replies = [];
    const send = manager.send;
    manager.send = (ws, payload) => {
        if (payload.type === 'joined') {
            replies.push(payload.turnRemainingMs);
        }
        send(ws, payload);
    };
    tick(2000);
    drop('Ann');
    tick(6000);
    rejoin('Ann');

    assert.deepEqual(replies, [TURN_MS - 8000]);
});
