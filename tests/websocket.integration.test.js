const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const net = require('net');
const { spawn } = require('node:child_process');
const WebSocket = require('ws');

const projectRoot = path.resolve(__dirname, '..');

async function getOpenPort() {
    return new Promise((resolve, reject) => {
        const server = net.createServer();
        server.unref();

        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const address = server.address();
            const port = address && typeof address === 'object' ? address.port : null;
            server.close(error => {
                if (error) {
                    reject(error);
                    return;
                }

                if (!port) {
                    reject(new Error('Failed to acquire open port.'));
                    return;
                }

                resolve(port);
            });
        });
    });
}

async function waitForHealth(baseUrl, timeoutMs = 10000) {
    const startedAt = Date.now();

    while (Date.now() - startedAt < timeoutMs) {
        try {
            const response = await fetch(`${baseUrl}/health`);
            if (response.ok) {
                return;
            }
        } catch {
            // retry
        }

        await new Promise(resolve => setTimeout(resolve, 150));
    }

    throw new Error('Server did not become healthy within timeout.');
}

async function startServer() {
    const port = await getOpenPort();
    const child = spawn('node', ['server.js'], {
        cwd: projectRoot,
        env: {
            ...process.env,
            PORT: String(port),
            AUTH_PROVIDER: 'memory',
            AUTH_TOKEN_SECRET: 'test-secret-key',
            AUTH_MEMORY_USERS: JSON.stringify([
                { username: 'aliceacct', displayName: 'AliceAccount', password: 'Password123!' }
            ]),
            CHAT_BLOCKED_TERMS: 'badword',
            CHAT_MAX_MESSAGES_PER_WINDOW: '3',
            CHAT_RATE_WINDOW_MS: '2000',
            CHAT_MUTE_MS: '1500',
            CHAT_DUPLICATE_WINDOW_MS: '2000',
            HEARTBEAT_INTERVAL_MS: '200',
            BOT_DELAY_MIN_MS: '5',
            BOT_DELAY_MAX_MS: '10',
            BOT_REVEAL_WAIT_CAP_MS: '50',
            BOT_FAST_FORWARD_MS: '1'
        },
        stdio: ['ignore', 'pipe', 'pipe']
    });

    let output = '';
    child.stdout.on('data', chunk => {
        output += chunk.toString();
    });
    child.stderr.on('data', chunk => {
        output += chunk.toString();
    });

    const baseUrl = `http://127.0.0.1:${port}`;

    try {
        await waitForHealth(baseUrl);
    } catch (error) {
        child.kill('SIGTERM');
        throw new Error(`${error.message}\nServer output:\n${output}`);
    }

    return {
        port,
        baseUrl,
        wsUrl: `ws://127.0.0.1:${port}/ws`,
        child
    };
}

async function stopServer(server) {
    if (!server || !server.child || server.child.killed) {
        return;
    }

    await new Promise(resolve => {
        const timer = setTimeout(() => {
            server.child.kill('SIGKILL');
            resolve();
        }, 3000);

        server.child.once('exit', () => {
            clearTimeout(timer);
            resolve();
        });

        server.child.kill('SIGTERM');
    });
}

function createClient(wsUrl) {
    const ws = new WebSocket(wsUrl);
    const messages = [];
    const waiters = [];

    ws.on('message', raw => {
        let parsed;
        try {
            parsed = JSON.parse(raw.toString());
        } catch {
            return;
        }

        messages.push(parsed);

        for (let index = waiters.length - 1; index >= 0; index -= 1) {
            const waiter = waiters[index];
            if (waiter.predicate(parsed)) {
                waiters.splice(index, 1);
                clearTimeout(waiter.timer);
                waiter.resolve(parsed);
            }
        }
    });

    function waitFor(predicate, timeoutMs = 5000) {
        for (const message of messages) {
            if (predicate(message)) {
                return Promise.resolve(message);
            }
        }

        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                const pendingIndex = waiters.findIndex(item => item.timer === timer);
                if (pendingIndex !== -1) {
                    waiters.splice(pendingIndex, 1);
                }
                reject(new Error('Timed out waiting for websocket message.'));
            }, timeoutMs);

            waiters.push({ predicate, resolve, timer });
        });
    }

    return {
        ws,
        messages,
        waitFor,
        send(payload) {
            ws.send(JSON.stringify(payload));
        },
        close() {
            if (ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
                return Promise.resolve();
            }

            return new Promise(resolve => {
                ws.once('close', resolve);
                ws.close();
            });
        }
    };
}

async function connectAndJoin(wsUrl, name, roomId) {
    const client = createClient(wsUrl);

    await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out opening websocket connection.')), 5000);
        client.ws.once('open', () => {
            clearTimeout(timer);
            resolve();
        });
        client.ws.once('error', error => {
            clearTimeout(timer);
            reject(error);
        });
    });

    client.send({ type: 'join', name, roomId });
    const joined = await client.waitFor(message => message.type === 'joined');

    return {
        client,
        playerId: joined.playerId
        ,
        reconnectToken: joined.reconnectToken || ''
    };
}

async function loginAccount(baseUrl, username, password) {
    const response = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({ username, password })
    });

    const payload = await response.json();
    if (!response.ok || !payload.ok || !payload.token) {
        throw new Error(payload.message || 'Login failed');
    }

    return payload;
}

async function registerPublicAccount(baseUrl, username, password, displayName) {
    const response = await fetch(`${baseUrl}/api/auth/register-public`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({ username, password, displayName })
    });

    const payload = await response.json();
    if (!response.ok || !payload.ok || !payload.token) {
        throw new Error(payload.message || 'Public registration failed');
    }

    return payload;
}

async function connectAndJoinWithToken(wsUrl, token, roomId, fallbackName = 'Player') {
    const client = createClient(wsUrl);

    await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out opening websocket connection.')), 5000);
        client.ws.once('open', () => {
            clearTimeout(timer);
            resolve();
        });
        client.ws.once('error', error => {
            clearTimeout(timer);
            reject(error);
        });
    });

    client.send({ type: 'join', name: fallbackName, roomId, authToken: token });
    const joined = await client.waitFor(message => message.type === 'joined');

    return {
        client,
        playerId: joined.playerId,
        authType: joined.authType
    };
}

let server;

test.before(async () => {
    server = await startServer();
});

test.after(async () => {
    await stopServer(server);
});

test('static server ignores the query string so invite links load', async () => {
    const response = await fetch(`${server.baseUrl}/?room=abcd`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') || '', /text\/html/);
});

test('websocket join waits until start_game then enters bidding', async () => {
    const roomId = `ws-join-${Date.now()}`;
    const alice = await connectAndJoin(server.wsUrl, 'Alice', roomId);
    const bob = await connectAndJoin(server.wsUrl, 'Bob', roomId);

    try {
        await alice.client.waitFor(
            message => message.type === 'state' && message.phase === 'waiting' && Array.isArray(message.players) && message.players.length === 2
        );

        alice.client.send({ type: 'start_game' });

        const state = await alice.client.waitFor(
            message => message.type === 'state' && message.phase === 'bidding' && Array.isArray(message.players) && message.players.length === 2
        );

        assert.equal(state.phase, 'bidding');
        assert.equal(state.players.length, 2);
        assert.equal(typeof state.currentTurnPlayerId, 'string');
    } finally {
        await Promise.all([alice.client.close(), bob.client.close()]);
    }
});

test('websocket enforces turn and emits error for invalid bidder', async () => {
    const roomId = `ws-turn-${Date.now()}`;
    const alice = await connectAndJoin(server.wsUrl, 'Alice', roomId);
    const bob = await connectAndJoin(server.wsUrl, 'Bob', roomId);

    try {
        await alice.client.waitFor(
            message => message.type === 'state' && message.phase === 'waiting' && message.players.length === 2
        );

        alice.client.send({ type: 'start_game' });

        const state = await alice.client.waitFor(
            message => message.type === 'state' && message.phase === 'bidding' && message.players.length === 2
        );

        const isAliceTurn = state.currentTurnPlayerId === alice.playerId;
        const nonTurnClient = isAliceTurn ? bob.client : alice.client;

        nonTurnClient.send({ type: 'bid', quantity: 2, face: 2 });
        const error = await nonTurnClient.waitFor(message => message.type === 'error' && /Not your turn/.test(message.message));

        assert.match(error.message, /Not your turn/);
    } finally {
        await Promise.all([alice.client.close(), bob.client.close()]);
    }
});

test('websocket bid then dudo resolves and advances round', async () => {
    const roomId = `ws-dudo-${Date.now()}`;
    const alice = await connectAndJoin(server.wsUrl, 'Alice', roomId);
    const bob = await connectAndJoin(server.wsUrl, 'Bob', roomId);

    try {
        await alice.client.waitFor(
            message => message.type === 'state' && message.phase === 'waiting' && message.players.length === 2
        );

        alice.client.send({ type: 'start_game' });

        const state = await alice.client.waitFor(
            message => message.type === 'state' && message.phase === 'bidding' && message.players.length === 2
        );

        const bidder = state.currentTurnPlayerId === alice.playerId ? alice : bob;
        const doubter = bidder === alice ? bob : alice;

        bidder.client.send({ type: 'bid', quantity: 2, face: 2 });

        await doubter.client.waitFor(
            message => message.type === 'state' && message.lastBid && message.lastBid.quantity === 2 && message.lastBid.face === 2
        );

        doubter.client.send({ type: 'dudo' });

        const nextRoundState = await bidder.client.waitFor(
            message => message.type === 'state' && message.roundNumber >= 2 && message.lastResolution !== null
        );

        assert.ok(nextRoundState.roundNumber >= 2);
        assert.ok(nextRoundState.lastResolution);
        assert.equal(typeof nextRoundState.lastResolution.actualCount, 'number');
    } finally {
        await Promise.all([alice.client.close(), bob.client.close()]);
    }
});

test('websocket late joiner starts spectating and can join game explicitly', async () => {
    const roomId = `ws-spectator-${Date.now()}`;
    const alice = await connectAndJoin(server.wsUrl, 'Alice', roomId);
    const bob = await connectAndJoin(server.wsUrl, 'Bob', roomId);
    let cara;

    try {
        await alice.client.waitFor(
            message => message.type === 'state' && message.phase === 'waiting' && message.players.length === 2
        );

        alice.client.send({ type: 'start_game' });

        await alice.client.waitFor(
            message => message.type === 'state' && message.phase === 'bidding' && message.players.length === 2
        );

        cara = await connectAndJoin(server.wsUrl, 'Cara', roomId);

        const spectatorState = await cara.client.waitFor(
            message => message.type === 'state'
                && message.phase === 'bidding'
                && Array.isArray(message.players)
                && message.players.some(player => player.id === cara.playerId && player.isSpectator === true)
        );

        const caraBeforeJoin = spectatorState.players.find(player => player.id === cara.playerId);
        assert.ok(caraBeforeJoin);
        assert.equal(caraBeforeJoin.isSpectator, true);
        assert.equal(caraBeforeJoin.diceCount, 0);

        cara.client.send({ type: 'join_game' });

        const joinedState = await cara.client.waitFor(
            message => message.type === 'state'
                && message.phase === 'bidding'
                && Array.isArray(message.players)
                && message.players.some(player => player.id === cara.playerId && player.isSpectator === false)
        );

        const caraAfterJoin = joinedState.players.find(player => player.id === cara.playerId);
        assert.ok(caraAfterJoin);
        assert.equal(caraAfterJoin.isSpectator, false);
        assert.equal(caraAfterJoin.diceCount, 5);
        assert.equal(joinedState.yourDice.length, 5);
    } finally {
        await Promise.all([
            alice.client.close(),
            bob.client.close(),
            cara ? cara.client.close() : Promise.resolve()
        ]);
    }
});

test('websocket reconnect token restores disconnected player seat within grace window', async () => {
    const roomId = `ws-reconnect-${Date.now()}`;
    const alice = await connectAndJoin(server.wsUrl, 'Alice', roomId);
    const bob = await connectAndJoin(server.wsUrl, 'Bob', roomId);

    let aliceReconnect;
    try {
        assert.ok(alice.reconnectToken);

        await alice.client.close();

        const disconnectedState = await bob.client.waitFor(
            message => message.type === 'state'
                && Array.isArray(message.players)
                && message.players.some(player => player.id === alice.playerId && player.isDisconnected === true)
        );

        assert.equal(disconnectedState.players.some(player => player.id === alice.playerId), true);

        aliceReconnect = createClient(server.wsUrl);
        await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('Timed out opening websocket connection.')), 5000);
            aliceReconnect.ws.once('open', () => {
                clearTimeout(timer);
                resolve();
            });
            aliceReconnect.ws.once('error', error => {
                clearTimeout(timer);
                reject(error);
            });
        });

        aliceReconnect.send({ type: 'join', name: 'Alice', roomId, reconnectToken: alice.reconnectToken });

        const rejoined = await aliceReconnect.waitFor(message => message.type === 'joined');
        assert.equal(rejoined.playerId, alice.playerId);
        assert.equal(rejoined.recovered, true);
    } finally {
        await Promise.all([
            bob.client.close(),
            aliceReconnect ? aliceReconnect.close() : Promise.resolve()
        ]);
    }
});

test('websocket room chat broadcasts only within same room', async () => {
    const roomA = `ws-chat-a-${Date.now()}`;
    const roomB = `ws-chat-b-${Date.now()}`;

    const alice = await connectAndJoin(server.wsUrl, 'Alice', roomA);
    const bob = await connectAndJoin(server.wsUrl, 'Bob', roomA);
    const clara = await connectAndJoin(server.wsUrl, 'Clara', roomB);

    try {
        const messageText = 'hello room only';
        alice.client.send({ type: 'chat_message', message: messageText });

        const aliceChat = await alice.client.waitFor(
            message => message.type === 'chat' && message.message === messageText
        );
        const bobChat = await bob.client.waitFor(
            message => message.type === 'chat' && message.message === messageText
        );

        assert.equal(aliceChat.roomId, roomA);
        assert.equal(bobChat.roomId, roomA);
        assert.equal(bobChat.playerName, 'Alice');

        const claraSawRoomAChat = clara.client.messages.some(
            message => message.type === 'chat' && message.message === messageText
        );
        assert.equal(claraSawRoomAChat, false);
    } finally {
        await Promise.all([alice.client.close(), bob.client.close(), clara.client.close()]);
    }
});

test('websocket room chat rejects empty messages', async () => {
    const roomId = `ws-chat-empty-${Date.now()}`;
    const alice = await connectAndJoin(server.wsUrl, 'Alice', roomId);

    try {
        alice.client.send({ type: 'chat_message', message: '     ' });

        const error = await alice.client.waitFor(
            message => message.type === 'error' && /chat message cannot be empty/i.test(message.message)
        );

        assert.match(error.message, /chat message cannot be empty/i);
    } finally {
        await alice.client.close();
    }
});

test('account login returns token and websocket join uses account identity', async () => {
    const roomId = `ws-auth-${Date.now()}`;
    const login = await loginAccount(server.baseUrl, 'aliceacct', 'Password123!');
    const user = await connectAndJoinWithToken(server.wsUrl, login.token, roomId, 'IgnoredName');

    try {
        assert.equal(user.authType, 'account');

        const state = await user.client.waitFor(
            message => message.type === 'state' && Array.isArray(message.players) && message.players.length === 1
        );
        assert.equal(state.players[0].name, 'AliceAccount');
    } finally {
        await user.client.close();
    }
});

test('chat moderation blocks blocked terms and rate spam', async () => {
    const roomId = `ws-chat-mod-${Date.now()}`;
    const alice = await connectAndJoin(server.wsUrl, 'Alice', roomId);
    const bob = await connectAndJoin(server.wsUrl, 'Bob', roomId);

    try {
        alice.client.send({ type: 'chat_message', message: 'this has badword inside' });
        const blocked = await alice.client.waitFor(
            message => message.type === 'error' && /chat safety policy/i.test(message.message)
        );
        assert.match(blocked.message, /chat safety policy/i);

        bob.client.send({ type: 'chat_message', message: 'a1' });
        bob.client.send({ type: 'chat_message', message: 'a2' });
        bob.client.send({ type: 'chat_message', message: 'a3' });
        bob.client.send({ type: 'chat_message', message: 'a4' });

        const spamError = await bob.client.waitFor(
            message => message.type === 'error' && /sending messages too quickly|temporarily muted/i.test(message.message)
        );
        assert.match(spamError.message, /sending messages too quickly|temporarily muted/i);
    } finally {
        await Promise.all([alice.client.close(), bob.client.close()]);
    }
});

test('public registration creates account and can join room immediately', async () => {
    const roomId = `ws-register-${Date.now()}`;
    const username = `newuser${Date.now()}`;
    const register = await registerPublicAccount(server.baseUrl, username, 'Password123!', 'New User');
    const user = await connectAndJoinWithToken(server.wsUrl, register.token, roomId, 'IgnoredName');

    try {
        assert.equal(user.authType, 'account');

        const state = await user.client.waitFor(
            message => message.type === 'state' && Array.isArray(message.players) && message.players.length === 1
        );
        assert.equal(state.players[0].name, 'New User');
    } finally {
        await user.client.close();
    }
});

test('create_room over WebSocket returns joined with a new room', async () => {
    const client = createClient(server.wsUrl);

    try {
        await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('Timed out opening websocket connection.')), 5000);
            client.ws.once('open', () => {
                clearTimeout(timer);
                resolve();
            });
            client.ws.once('error', error => {
                clearTimeout(timer);
                reject(error);
            });
        });

        client.send({ type: 'create_room', name: 'Host' });
        const joined = await client.waitFor(message => message.type === 'joined');
        const state = await client.waitFor(
            message => message.type === 'state' && Array.isArray(message.players) && message.players.length === 1
        );

        assert.equal(typeof joined.playerId, 'string');
        assert.match(joined.roomId, /^[a-z0-9]{4}$/);
        assert.equal(state.players[0].name, 'Host');
    } finally {
        await client.close();
    }
});

test('one human vs two bots plays to game over', async () => {
    const client = createClient(server.wsUrl);

    try {
        await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('Timed out opening websocket connection.')), 5000);
            client.ws.once('open', () => {
                clearTimeout(timer);
                resolve();
            });
            client.ws.once('error', error => {
                clearTimeout(timer);
                reject(error);
            });
        });

        client.send({ type: 'create_room', name: 'Ann' });
        const joined = await client.waitFor(message => message.type === 'joined');
        const annId = joined.playerId;

        // Ann's scripted play: dudo any bid, otherwise open with 1 x 2; ack every reveal.
        const answeredTurns = new Set();
        const ackedEvents = new Set();
        client.ws.on('message', raw => {
            const message = JSON.parse(raw.toString());
            if (message.type !== 'state') {
                return;
            }

            const eventId = message.lastResolution && message.lastResolution.eventId;
            if (eventId && !ackedEvents.has(eventId)) {
                ackedEvents.add(eventId);
                client.send({ type: 'reveal_done', eventId });
            }

            if (message.phase !== 'bidding' || message.currentTurnPlayerId !== annId) {
                return;
            }

            const turnKey = `${message.roundNumber}:${message.lastBid ? `${message.lastBid.quantity}x${message.lastBid.face}` : '-'}`;
            if (answeredTurns.has(turnKey)) {
                return;
            }
            answeredTurns.add(turnKey);
            client.send(message.lastBid ? { type: 'dudo' } : { type: 'bid', quantity: 1, face: 2 });
        });

        client.send({ type: 'add_bot' });
        client.send({ type: 'add_bot' });
        await client.waitFor(message => message.type === 'state'
            && message.players.filter(player => player.isBot).length === 2);
        client.send({ type: 'start_game' });

        const finalState = await client.waitFor(message => message.type === 'state' && message.phase === 'game_over', 15000);

        assert.equal(finalState.phase, 'game_over');
        assert.ok(finalState.winnerPlayerId);
        assert.ok(ackedEvents.size > 0);
        assert.equal(client.messages.some(message => message.type === 'error'), false);
    } finally {
        await client.close();
    }
});

test('ping message gets a pong reply before joining a room', async () => {
    const client = createClient(server.wsUrl);
    try {
        await new Promise(resolve => client.ws.once('open', resolve));
        client.send({ type: 'ping' });
        await client.waitFor(message => message.type === 'pong');
    } finally {
        await client.close();
    }
});

test('a client that stops answering heartbeats is dropped and its seat is held', async () => {
    const roomId = `ws-heartbeat-${Date.now()}`;
    const alice = await connectAndJoin(server.wsUrl, 'Alice', roomId);
    const bob = await connectAndJoin(server.wsUrl, 'Bob', roomId);
    try {
        // Stop reading, as a phone that lost its network would: no pong, no close frame.
        alice.client.ws._socket.pause();

        await bob.client.waitFor(message => message.type === 'state'
            && message.players.some(player => player.id === alice.playerId && player.isDisconnected === true));
        assert.equal(bob.client.ws.readyState, WebSocket.OPEN);
    } finally {
        alice.client.ws.terminate();
        await bob.client.close();
    }
});

test('a malformed frame does not take the server down', async () => {
    const client = createClient(server.wsUrl);
    client.ws.on('error', () => {});
    await new Promise(resolve => client.ws.once('open', resolve));
    const closed = new Promise(resolve => client.ws.once('close', resolve));
    client.ws._socket.write(Buffer.from([0xff, 0xff, 0xff, 0xff]));
    await closed;

    const response = await fetch(`${server.baseUrl}/health`);
    assert.equal(response.ok, true);
});
