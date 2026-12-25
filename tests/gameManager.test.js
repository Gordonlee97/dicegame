const test = require('node:test');
const assert = require('node:assert/strict');

const GameManager = require('../game/GameManager');

function createManager(messageSink, overrides = {}) {
    return new GameManager({
        send: (ws, payload) => {
            messageSink.push({ ws, payload });
        },
        minPlayersToStart: 2,
        maxPlayersPerRoom: 6,
        startingDicePerPlayer: 5,
        rollDice: count => Array.from({ length: count }, () => 2),
        ...overrides
    });
}

test('rematch moves players into same fresh room when they click', () => {
    const sent = [];
    const manager = createManager(sent);

    const wsAlice = { id: 'ws-alice' };
    const wsBob = { id: 'ws-bob' };

    manager.join(wsAlice, { type: 'join', name: 'Alice', roomId: 'lobby' });
    manager.join(wsBob, { type: 'join', name: 'Bob', roomId: 'lobby' });

    const oldGame = manager.games.get('lobby');
    assert.ok(oldGame);
    assert.equal(oldGame.players.length, 2);

    oldGame.round.setGameOver(oldGame.players[0].id);

    manager.handleRematch(wsAlice);

    const rematchRoomId = manager.clientToRoom.get(wsAlice);
    assert.ok(rematchRoomId);
    assert.notEqual(rematchRoomId, 'lobby');

    manager.handleRematch(wsBob);

    assert.equal(manager.clientToRoom.get(wsBob), rematchRoomId);

    const rematchGame = manager.games.get(rematchRoomId);
    assert.ok(rematchGame);
    assert.equal(rematchGame.players.length, 2);
});

test('winner can rematch first without removing rematch path for remaining player', () => {
    const sent = [];
    const manager = createManager(sent);

    const wsAlice = { id: 'ws-alice' };
    const wsBob = { id: 'ws-bob' };

    manager.join(wsAlice, { type: 'join', name: 'Alice', roomId: 'lobby2' });
    manager.join(wsBob, { type: 'join', name: 'Bob', roomId: 'lobby2' });

    const oldGame = manager.games.get('lobby2');
    assert.ok(oldGame);
    oldGame.round.setGameOver(oldGame.players.find(player => player.name === 'Bob').id);

    manager.handleRematch(wsBob);

    const rematchRoomId = manager.clientToRoom.get(wsBob);
    assert.ok(rematchRoomId);
    assert.notEqual(rematchRoomId, 'lobby2');

    const oldRoomAfterWinnerRematch = manager.games.get('lobby2');
    assert.ok(oldRoomAfterWinnerRematch);
    assert.equal(oldRoomAfterWinnerRematch.round.phase, 'game_over');
    assert.equal(oldRoomAfterWinnerRematch.players.length, 1);

    manager.handleRematch(wsAlice);

    assert.equal(manager.clientToRoom.get(wsAlice), rematchRoomId);
    const rematchGame = manager.games.get(rematchRoomId);
    assert.ok(rematchGame);
    assert.equal(rematchGame.players.length, 2);
});

test('manual start_game begins bidding from waiting room', () => {
    const sent = [];
    const manager = createManager(sent);

    const wsAlice = { id: 'ws-alice' };
    const wsBob = { id: 'ws-bob' };

    manager.join(wsAlice, { type: 'join', name: 'Alice', roomId: 'manual-start' });
    manager.join(wsBob, { type: 'join', name: 'Bob', roomId: 'manual-start' });

    const game = manager.games.get('manual-start');
    assert.ok(game);
    assert.equal(game.round.phase, 'waiting');

    manager.handleStartGame(wsAlice);

    assert.equal(game.round.phase, 'bidding');
    assert.equal(game.round.roundNumber, 1);
});

test('start_game returns error when already started', () => {
    const sent = [];
    const manager = createManager(sent);

    const wsAlice = { id: 'ws-alice' };
    const wsBob = { id: 'ws-bob' };

    manager.join(wsAlice, { type: 'join', name: 'Alice', roomId: 'manual-start-error' });
    manager.join(wsBob, { type: 'join', name: 'Bob', roomId: 'manual-start-error' });

    manager.handleStartGame(wsAlice);
    manager.handleStartGame(wsBob);

    const latestError = sent.findLast(entry => entry.ws === wsBob && entry.payload.type === 'error');
    assert.ok(latestError);
    assert.match(latestError.payload.message, /already in progress|Cannot manually start/i);
});

test('end_game resets room to clean waiting state and restores starting dice', () => {
    const sent = [];
    const manager = createManager(sent);

    const wsAlice = { id: 'ws-alice' };
    const wsBob = { id: 'ws-bob' };

    manager.join(wsAlice, { type: 'join', name: 'Alice', roomId: 'reset-room' });
    manager.join(wsBob, { type: 'join', name: 'Bob', roomId: 'reset-room' });

    const game = manager.games.get('reset-room');
    assert.ok(game);

    manager.handleStartGame(wsAlice);
    game.players[0].diceCount = 2;
    game.players[1].diceCount = 1;

    manager.handleEndGame(wsAlice);

    assert.equal(game.round.phase, 'waiting');
    assert.equal(game.round.roundNumber, 0);
    assert.equal(game.round.lastBid, null);
    assert.equal(game.round.winnerPlayerId, null);

    assert.equal(game.players.every(player => player.diceCount === 5), true);
    assert.equal(game.players.every(player => Array.isArray(player.currentDice) && player.currentDice.length === 0), true);

    assert.deepEqual(game.actionLog, [
        'Room created. Waiting for players.',
        'Alice reset the game.'
    ]);

    const roomSettings = manager.getRoomUiSettings('reset-room');
    assert.equal(roomSettings.turnTimerEnabled, false);
});

test('join_game promotes mid-game spectator to active player', () => {
    const sent = [];
    const manager = createManager(sent);

    const wsAlice = { id: 'ws-alice' };
    const wsBob = { id: 'ws-bob' };
    const wsCara = { id: 'ws-cara' };

    manager.join(wsAlice, { type: 'join', name: 'Alice', roomId: 'spectator-room' });
    manager.join(wsBob, { type: 'join', name: 'Bob', roomId: 'spectator-room' });
    manager.handleStartGame(wsAlice);

    manager.join(wsCara, { type: 'join', name: 'Cara', roomId: 'spectator-room' });

    const game = manager.games.get('spectator-room');
    const cara = game.players.find(player => player.name === 'Cara');
    assert.ok(cara);
    assert.equal(cara.isSpectator, true);
    assert.equal(cara.diceCount, 0);

    manager.handleJoinGame(wsCara);

    assert.equal(cara.isSpectator, false);
    assert.equal(cara.diceCount, 5);
    assert.equal(cara.currentDice.length, 5);
});

test('seventh joiner is rejected when room already has six players', () => {
    const sent = [];
    const manager = createManager(sent);

    const sockets = Array.from({ length: 7 }, (_, index) => ({ id: `ws-${index + 1}` }));
    for (let index = 0; index < 6; index += 1) {
        manager.join(sockets[index], { type: 'join', name: `Player${index + 1}`, roomId: 'cap-room' });
    }

    const game = manager.games.get('cap-room');
    assert.ok(game);
    assert.equal(game.players.length, 6);

    manager.join(sockets[6], { type: 'join', name: 'Player7', roomId: 'cap-room' });

    assert.equal(game.players.length, 6);
    assert.equal(manager.clientToRoom.has(sockets[6]), false);
    const latestError = sent.findLast(entry => entry.ws === sockets[6] && entry.payload.type === 'error');
    assert.ok(latestError);
    assert.match(latestError.payload.message, /room is full|max 6/i);
});

test('chat message is broadcast only to players in same room and included in history for new joiner', () => {
    const sent = [];
    const manager = createManager(sent);

    const wsAlice = { id: 'ws-alice' };
    const wsBob = { id: 'ws-bob' };
    const wsClara = { id: 'ws-clara' };
    const wsDerek = { id: 'ws-derek' };

    manager.join(wsAlice, { type: 'join', name: 'Alice', roomId: 'chat-room-a' });
    manager.join(wsBob, { type: 'join', name: 'Bob', roomId: 'chat-room-a' });
    manager.join(wsClara, { type: 'join', name: 'Clara', roomId: 'chat-room-b' });

    sent.length = 0;
    manager.handleChatMessage(wsAlice, { type: 'chat_message', message: 'hello room a' });

    const roomChatEvents = sent.filter(entry => entry.payload.type === 'chat');
    assert.equal(roomChatEvents.length, 2);
    assert.equal(roomChatEvents.every(entry => entry.payload.roomId === 'chat-room-a'), true);
    assert.equal(roomChatEvents.some(entry => entry.ws === wsClara), false);

    manager.join(wsDerek, { type: 'join', name: 'Derek', roomId: 'chat-room-a' });

    const historyMessage = sent.findLast(
        entry => entry.ws === wsDerek && entry.payload.type === 'chat_history'
    );
    assert.ok(historyMessage);
    assert.equal(Array.isArray(historyMessage.payload.messages), true);
    assert.equal(historyMessage.payload.messages.some(item => item.message === 'hello room a'), true);
});

test('telemetry store records chat, match history, and account win/loss', async () => {
    const sent = [];
    const telemetryCalls = {
        chats: [],
        matches: [],
        stats: []
    };

    const telemetryStore = {
        async recordChatMessage(entry) {
            telemetryCalls.chats.push(entry);
        },
        async upsertMatchHistory(match) {
            telemetryCalls.matches.push(match);
        },
        async incrementUserRecord(record) {
            telemetryCalls.stats.push(record);
        }
    };

    const manager = createManager(sent, { telemetryStore });

    const wsAlice = { id: 'ws-alice' };
    const wsBob = { id: 'ws-bob' };

    manager.join(wsAlice, {
        type: 'join',
        roomId: 'telemetry-room',
        name: 'Alice',
        authToken: '',
        authType: 'account'
    });
    manager.join(wsBob, {
        type: 'join',
        roomId: 'telemetry-room',
        name: 'Bob',
        authToken: '',
        authType: 'account'
    });

    const game = manager.games.get('telemetry-room');
    game.players[0].authType = 'account';
    game.players[0].accountUsername = 'alice';
    game.players[0].accountUserId = 'alice';
    game.players[1].authType = 'account';
    game.players[1].accountUsername = 'bob';
    game.players[1].accountUserId = 'bob';

    manager.handleChatMessage(wsAlice, { type: 'chat_message', message: 'hello telemetry' });
    manager.handleStartGame(wsAlice);
    game.round.setGameOver(game.players[0].id);
    manager.handleRematch(wsAlice);

    await new Promise(resolve => setTimeout(resolve, 0));

    assert.equal(telemetryCalls.chats.length >= 1, true);
    assert.equal(telemetryCalls.chats.some(item => item.message === 'hello telemetry'), true);

    assert.equal(telemetryCalls.matches.length >= 1, true);
    const latestMatch = telemetryCalls.matches[telemetryCalls.matches.length - 1];
    assert.equal(latestMatch.status, 'completed');
    assert.equal(Array.isArray(latestMatch.actions), true);
    assert.equal(latestMatch.actions.some(action => action.type === 'chat_message'), true);

    assert.equal(telemetryCalls.stats.length >= 2, true);
    const accountStats = telemetryCalls.stats.filter(item => item.username === 'alice' || item.username === 'bob');
    assert.equal(accountStats.length >= 2, true);
    assert.equal(accountStats.some(item => item.isWin === true), true);
    assert.equal(accountStats.some(item => item.isWin === false), true);
});

test('disconnect holds seat during grace window and reconnect restores same player id', () => {
    const sent = [];
    const manager = createManager(sent, { reconnectGraceMs: 120 });

    const wsAlice = { id: 'ws-alice' };
    const wsBob = { id: 'ws-bob' };

    manager.join(wsAlice, { type: 'join', name: 'Alice', roomId: 'reconnect-room' });
    manager.join(wsBob, { type: 'join', name: 'Bob', roomId: 'reconnect-room' });

    const firstJoin = sent.find(entry => entry.ws === wsAlice && entry.payload.type === 'joined');
    assert.ok(firstJoin);
    const reconnectToken = firstJoin.payload.reconnectToken;
    const originalPlayerId = firstJoin.payload.playerId;
    assert.ok(reconnectToken);

    sent.length = 0;
    manager.removeBySocket(wsAlice);

    const game = manager.games.get('reconnect-room');
    const disconnectedAlice = game.players.find(player => player.id === originalPlayerId);
    assert.ok(disconnectedAlice);
    assert.equal(disconnectedAlice.isDisconnected, true);

    const wsAliceReconnect = { id: 'ws-alice-reconnect' };
    manager.join(wsAliceReconnect, {
        type: 'join',
        name: 'Alice',
        roomId: 'reconnect-room',
        reconnectToken
    });

    const rejoined = sent.find(entry => entry.ws === wsAliceReconnect && entry.payload.type === 'joined');
    assert.ok(rejoined);
    assert.equal(rejoined.payload.playerId, originalPlayerId);

    const restoredAlice = game.players.find(player => player.id === originalPlayerId);
    assert.ok(restoredAlice);
    assert.equal(restoredAlice.isDisconnected, false);
});

test('join without a name is rejected', () => {
    const sent = [];
    const manager = createManager(sent);
    const ws = { id: 'ws-noname' };

    manager.join(ws, { type: 'join', name: '  ', roomId: 'abcd' });

    const last = sent[sent.length - 1];
    assert.deepEqual(last.payload, { type: 'error', message: 'Enter a name to join.' });
    assert.equal(manager.games.has('abcd'), false);
});

test('join without a room code is rejected', () => {
    const sent = [];
    const manager = createManager(sent);
    const ws = { id: 'ws-nocode' };

    manager.join(ws, { type: 'join', name: 'Ann', roomId: '' });

    const last = sent[sent.length - 1];
    assert.deepEqual(last.payload, { type: 'error', message: 'Enter a room code.' });
    assert.equal(manager.games.has('lobby'), false);
});

test('create_room puts the player in a fresh 4-char room', () => {
    const sent = [];
    const manager = createManager(sent);
    const wsAnn = { id: 'ws-ann' };
    const wsBen = { id: 'ws-ben' };

    manager.createRoom(wsAnn, { type: 'create_room', name: 'Ann' });
    manager.createRoom(wsBen, { type: 'create_room', name: 'Ben' });

    const roomA = manager.clientToRoom.get(wsAnn);
    const roomB = manager.clientToRoom.get(wsBen);
    assert.match(roomA, /^[a-z0-9]{4}$/);
    assert.match(roomB, /^[a-z0-9]{4}$/);
    assert.notEqual(roomA, roomB);

    const game = manager.games.get(roomA);
    assert.equal(game.players.length, 1);
    assert.equal(game.players[0].name, 'Ann');
});

function joinRoom(manager, name, roomId) {
    const ws = { id: `ws-${name}` };
    manager.join(ws, { type: 'join', name, roomId });
    return ws;
}

test('add_bot seats a named computer player', () => {
    const sent = [];
    const manager = createManager(sent);
    const wsAnn = joinRoom(manager, 'Ann', 'r1');

    manager.handleAddBot(wsAnn);
    manager.handleAddBot(wsAnn);

    const game = manager.games.get('r1');
    assert.equal(game.players.length, 3);
    const bots = game.players.filter(player => player.isBot);
    assert.equal(bots.length, 2);
    assert.ok(bots.every(bot => bot.name && bot.ws === null && bot.authType === 'bot'));
    assert.notEqual(bots[0].name, bots[1].name);

    const lastState = sent.findLast(entry => entry.ws === wsAnn && entry.payload.type === 'state').payload;
    const stateBots = lastState.players.filter(player => player.isBot);
    assert.equal(stateBots.length, 2);
    assert.equal(lastState.players.find(player => player.name === 'Ann').isBot, false);
});

test('add_bot is rejected once the game started', () => {
    const sent = [];
    const manager = createManager(sent);
    const wsAnn = joinRoom(manager, 'Ann', 'r1');
    manager.handleAddBot(wsAnn);
    manager.handleStartGame(wsAnn);

    sent.length = 0;
    manager.handleAddBot(wsAnn);

    assert.deepEqual(sent[sent.length - 1].payload, {
        type: 'error',
        message: 'Computer players can only be changed before the game starts.'
    });
    assert.equal(manager.games.get('r1').players.length, 2);
});

test('add_bot is rejected when 6 seats are full', () => {
    const sent = [];
    const manager = createManager(sent);
    const wsAnn = joinRoom(manager, 'Ann', 'r1');
    for (let index = 0; index < 5; index += 1) {
        manager.handleAddBot(wsAnn);
    }
    assert.equal(manager.games.get('r1').players.length, 6);

    sent.length = 0;
    manager.handleAddBot(wsAnn);

    assert.equal(sent[sent.length - 1].payload.type, 'error');
    assert.match(sent[sent.length - 1].payload.message, /full/i);
    assert.equal(manager.games.get('r1').players.length, 6);
});

test('spectators cannot add computer players', () => {
    const sent = [];
    const manager = createManager(sent);
    const wsAnn = joinRoom(manager, 'Ann', 'r1');
    manager.handleAddBot(wsAnn);
    manager.handleStartGame(wsAnn);
    const wsLate = joinRoom(manager, 'Late', 'r1');

    sent.length = 0;
    manager.handleAddBot(wsLate);

    assert.deepEqual(sent[sent.length - 1].payload, {
        type: 'error',
        message: 'Spectators cannot add computer players.'
    });
});

test('spectators cannot remove computer players', () => {
    const sent = [];
    const manager = createManager(sent);
    const wsAnn = joinRoom(manager, 'Ann', 'r1');
    manager.handleAddBot(wsAnn);
    manager.handleStartGame(wsAnn);
    const wsLate = joinRoom(manager, 'Late', 'r1');
    const bot = manager.games.get('r1').players.find(player => player.isBot);

    sent.length = 0;
    manager.handleRemoveBot(wsLate, { playerId: bot.id });

    assert.deepEqual(sent[sent.length - 1].payload, {
        type: 'error',
        message: 'Spectators cannot change computer players.'
    });
});

test('failed rematch transfer does not leave a bots-only room behind', () => {
    const sent = [];
    const manager = createManager(sent);
    const wsAnn = joinRoom(manager, 'Ann', 'r1');
    manager.handleAddBot(wsAnn);
    const oldGame = manager.games.get('r1');
    oldGame.round.setGameOver(oldGame.players[0].id);
    manager.transferPlayerToRoom = () => false;

    manager.handleRematch(wsAnn);

    const targetRoomId = oldGame.rematchRoomId;
    assert.ok(targetRoomId);
    assert.equal(manager.games.has(targetRoomId), false);
    assert.equal(sent[sent.length - 1].payload.message, 'Failed to join rematch room.');
});

test('failed rematch transfer keeps a target room that already has humans', () => {
    const sent = [];
    const manager = createManager(sent);
    const wsAnn = joinRoom(manager, 'Ann', 'r1');
    const wsBob = joinRoom(manager, 'Bob', 'r1');
    manager.handleAddBot(wsAnn);
    const oldGame = manager.games.get('r1');
    oldGame.round.setGameOver(oldGame.players[0].id);
    manager.handleRematch(wsAnn);
    const targetRoomId = manager.clientToRoom.get(wsAnn);
    manager.transferPlayerToRoom = () => false;

    manager.handleRematch(wsBob);

    assert.equal(manager.games.has(targetRoomId), true);
});

test('remove_bot removes only bots', () => {
    const sent = [];
    const manager = createManager(sent);
    const wsAnn = joinRoom(manager, 'Ann', 'r1');
    manager.handleAddBot(wsAnn);
    const game = manager.games.get('r1');
    const ann = game.players.find(player => !player.isBot);
    const bot = game.players.find(player => player.isBot);

    sent.length = 0;
    manager.handleRemoveBot(wsAnn, { playerId: ann.id });
    assert.deepEqual(sent[sent.length - 1].payload, {
        type: 'error',
        message: 'That player is not a computer player.'
    });
    assert.equal(game.players.length, 2);

    manager.handleRemoveBot(wsAnn, { playerId: bot.id });
    assert.equal(game.players.length, 1);
    assert.equal(game.players[0].id, ann.id);
});

test('room with only bots is deleted when the last human leaves', () => {
    const sent = [];
    const manager = createManager(sent);
    const wsAnn = joinRoom(manager, 'Ann', 'r1');
    manager.handleAddBot(wsAnn);
    manager.handleAddBot(wsAnn);

    manager.handleLeave(wsAnn);

    assert.equal(manager.games.has('r1'), false);
});

test('disconnected human still counts as human', () => {
    const sent = [];
    const manager = createManager(sent, { reconnectGraceMs: 5000 });
    const wsAnn = joinRoom(manager, 'Ann', 'r1');
    manager.handleAddBot(wsAnn);

    manager.removeBySocket(wsAnn);

    assert.equal(manager.games.has('r1'), true);
    manager.clearPendingReconnectTokensForRoom('r1');
});

test('rematch carries bots', () => {
    const sent = [];
    const manager = createManager(sent);
    const wsAnn = joinRoom(manager, 'Ann', 'r1');
    const wsBob = joinRoom(manager, 'Bob', 'r1');
    manager.handleAddBot(wsAnn);
    const oldGame = manager.games.get('r1');
    const oldBot = oldGame.players.find(player => player.isBot);
    oldGame.round.setGameOver(oldGame.players[0].id);

    manager.handleRematch(wsAnn);

    const newRoomId = manager.clientToRoom.get(wsAnn);
    const newGame = manager.games.get(newRoomId);
    assert.equal(newGame.players.length, 2);
    const newBot = newGame.players.find(player => player.isBot);
    assert.ok(newBot);
    assert.equal(newBot.name, oldBot.name);
    assert.notEqual(newBot.id, oldBot.id);

    manager.handleRematch(wsBob);

    assert.equal(manager.clientToRoom.get(wsBob), newRoomId);
    assert.equal(newGame.players.length, 3);
    assert.equal(newGame.players.filter(player => player.isBot).length, 1);
    assert.equal(manager.games.has('r1'), false);
});

test('bot names come from the fixed list and are unique within a room', () => {
    const sent = [];
    const manager = createManager(sent);
    const wsAnn = joinRoom(manager, 'Ann', 'r1');
    for (let index = 0; index < 5; index += 1) {
        manager.handleAddBot(wsAnn);
    }

    const names = manager.games.get('r1').players.filter(player => player.isBot).map(player => player.name);
    const allowed = ['Pedro', 'Lucía', 'Mateo', 'Valentina', 'Diego', 'Camila'];
    assert.equal(names.length, 5);
    assert.ok(names.every(name => allowed.includes(name)));
    assert.equal(new Set(names).size, 5);
});

function joinWithToken(manager, sent, name, roomId, extra = {}) {
    const ws = { closedWith: null, close(code) { this.closedWith = code; } };
    manager.join(ws, { type: 'join', name, roomId, ...extra });
    const joined = sent.find(entry => entry.ws === ws && entry.payload.type === 'joined');
    return { ws, joined: joined && joined.payload };
}

test('resume takes over a seat whose old socket still looks open', () => {
    const sent = [];
    const manager = createManager(sent);
    const old = joinWithToken(manager, sent, 'Ann', 'r1');
    joinWithToken(manager, sent, 'Bob', 'r1');

    const next = joinWithToken(manager, sent, 'Ann', 'r1', { resume: true, reconnectToken: old.joined.reconnectToken });

    assert.equal(next.joined.playerId, old.joined.playerId);
    assert.equal(next.joined.recovered, true);
    assert.equal(old.ws.closedWith, 4001);

    manager.removeBySocket(old.ws);
    const game = manager.games.get('r1');
    assert.equal(game.players.length, 2);
    assert.equal(Boolean(game.findPlayerById(old.joined.playerId).isDisconnected), false);
    assert.equal(manager.pendingReconnectByToken.size, 0);
});

test('a plain join with a token does not take over a connected seat', () => {
    const sent = [];
    const manager = createManager(sent);
    const first = joinWithToken(manager, sent, 'Ann', 'r1');

    const second = joinWithToken(manager, sent, 'Bob', 'r1', { reconnectToken: first.joined.reconnectToken });

    assert.notEqual(second.joined.playerId, first.joined.playerId);
    assert.equal(first.ws.closedWith, null);
});

test('resume cannot take an account seat without that account', () => {
    const sent = [];
    const manager = createManager(sent);
    const ann = joinWithToken(manager, sent, 'Ann', 'r1');
    Object.assign(manager.games.get('r1').players[0], { authType: 'account', accountUsername: 'ann' });

    const thief = joinWithToken(manager, sent, 'Ann', 'r1', { resume: true, reconnectToken: ann.joined.reconnectToken });

    assert.equal(thief.joined, undefined);
    assert.equal(ann.ws.closedWith, null);
});

test('failed resume returns a coded error and creates no room', () => {
    const sent = [];
    const manager = createManager(sent);

    const { ws, joined } = joinWithToken(manager, sent, 'Ann', 'gone', { resume: true, reconnectToken: 'stale' });

    assert.equal(joined, undefined);
    assert.equal(sent.find(entry => entry.ws === ws).payload.code, 'resume_failed');
    assert.equal(manager.games.has('gone'), false);
});

test('ending the game keeps the removal timer of a disconnected player', t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const sent = [];
    const manager = createManager(sent, { reconnectGraceMs: 1000 });
    const ann = joinWithToken(manager, sent, 'Ann', 'r1');
    const bob = joinWithToken(manager, sent, 'Bob', 'r1');
    manager.handleStartGame(ann.ws);
    manager.removeBySocket(bob.ws);

    manager.handleEndGame(ann.ws);
    t.mock.timers.tick(1000);

    const game = manager.games.get('r1');
    assert.deepEqual(game.players.map(player => player.name), ['Ann']);
    assert.equal(game.round.phase, 'waiting');
});

test('leaving the lobby before the first round does not hand the last player a win', () => {
    const sent = [];
    const manager = createManager(sent);
    const ann = joinWithToken(manager, sent, 'Ann', 'r1');
    const bob = joinWithToken(manager, sent, 'Bob', 'r1');

    manager.handleLeave(bob.ws);
    const game = manager.games.get('r1');
    assert.equal(game.round.phase, 'waiting');

    manager.handleAddBot(ann.ws);
    manager.handleRemoveBot(ann.ws, { playerId: game.players.find(player => player.isBot)?.id });
    assert.equal(game.players.length, 1);
    assert.equal(game.round.phase, 'waiting');
});

test('reveal ids stay unique in a room after the game is reset', () => {
    const sent = [];
    const manager = createManager(sent);
    const ann = joinWithToken(manager, sent, 'Ann', 'r1');
    joinWithToken(manager, sent, 'Bob', 'r1');
    const game = manager.games.get('r1');
    const playOneReveal = () => {
        manager.handleStartGame(ann.ws);
        manager.handleBid(game.getCurrentTurnPlayer().ws, { quantity: 1, face: 2 });
        manager.handleDudo(game.getCurrentTurnPlayer().ws);
        return game.round.lastResolution.eventId;
    };

    const first = playOneReveal();
    manager.handleEndGame(ann.ws);

    assert.notEqual(playOneReveal(), first);
});
