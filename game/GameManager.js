const crypto = require('crypto');
const Bid = require('./Bid');
const PerudoGame = require('./PerudoGame');
const BotController = require('./BotController');

function sanitizeName(name) {
    const trimmed = String(name || '').trim();
    return trimmed.slice(0, 20);
}

function sanitizeRoomId(roomId) {
    const normalized = String(roomId || '').trim().toLowerCase();
    return normalized.replace(/[^a-z0-9_-]/g, '').slice(0, 24);
}

function sanitizeChatMessage(message) {
    const normalized = String(message || '').replace(/[\u0000-\u001F\u007F]/g, '').replace(/\s+/g, ' ').trim();
    if (!normalized) {
        return '';
    }

    return normalized.slice(0, 280);
}

function sanitizeBlockedTerms(terms) {
    if (!Array.isArray(terms)) {
        return [];
    }

    const normalized = [];
    for (const term of terms) {
        const value = String(term || '').trim().toLowerCase();
        if (!value || value.length < 3) {
            continue;
        }

        normalized.push(value);
    }

    return Array.from(new Set(normalized));
}

function containsBlockedTerm(message, blockedTerms) {
    const normalizedMessage = String(message || '').toLowerCase();
    return blockedTerms.some(term => normalizedMessage.includes(term));
}

const BOT_NAMES = ['Pedro', 'Lucía', 'Mateo', 'Valentina', 'Diego', 'Camila'];

function createShortRoomCode(length = 4) {
    const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
    let code = '';

    for (let index = 0; index < length; index += 1) {
        const randomByte = crypto.randomBytes(1)[0];
        code += alphabet[randomByte % alphabet.length];
    }

    return code;
}

// Seats are held longer during a game, because the computer plays an absent player's turns.
// In the lobby a long hold would only leave an empty seat behind.
const LOBBY_SEAT_HOLD_MS = 60 * 1000;
const GAME_SEAT_HOLD_MS = 5 * 60 * 1000;

// The client must not auto-reconnect on this code, or two tabs would keep kicking each other.
const SEAT_TAKEN_OVER_CLOSE_CODE = 4001;

class GameManager {
    constructor(options) {
        this.games = new Map();
        this.roomChatHistory = new Map();
        this.roomUiSettings = new Map();
        this.clientToRoom = new Map();
        this.chatSafetyByPlayerId = new Map();
        this.matchSessions = new Map();
        this.completedMatchRooms = new Set();
        this.pendingReconnectByToken = new Map();
        this.reconnectGraceMs = Number(options.reconnectGraceMs) > 0 ? Number(options.reconnectGraceMs) : null;
        this.send = options.send;
        this.authService = options.authService || null;
        this.telemetryStore = options.telemetryStore || null;
        this.chatSafety = {
            maxMessagesPerWindow: Number(options.chatSafety?.maxMessagesPerWindow) > 0 ? Number(options.chatSafety.maxMessagesPerWindow) : 5,
            windowMs: Number(options.chatSafety?.windowMs) > 0 ? Number(options.chatSafety.windowMs) : 10000,
            muteMs: Number(options.chatSafety?.muteMs) > 0 ? Number(options.chatSafety.muteMs) : 30000,
            duplicateWindowMs: Number(options.chatSafety?.duplicateWindowMs) > 0 ? Number(options.chatSafety.duplicateWindowMs) : 6000,
            blockedTerms: sanitizeBlockedTerms(options.chatSafety?.blockedTerms)
        };
        this.gameOptions = {
            minPlayersToStart: options.minPlayersToStart,
            maxPlayersPerRoom: options.maxPlayersPerRoom,
            startingDicePerPlayer: options.startingDicePerPlayer,
            rollDice: options.rollDice
        };
        this.botController = new BotController({ ...options.bot, manager: this });
    }

    normalizeReconnectToken(rawToken) {
        const token = String(rawToken || '').trim();
        if (!token || token.length > 200) {
            return '';
        }

        return token;
    }

    createReconnectToken() {
        return crypto.randomBytes(24).toString('hex');
    }

    ensureReconnectToken(player) {
        if (player && player.reconnectToken) {
            return player.reconnectToken;
        }

        const token = this.createReconnectToken();
        if (player) {
            player.reconnectToken = token;
        }

        return token;
    }

    clearPendingReconnectToken(token) {
        const normalized = this.normalizeReconnectToken(token);
        if (!normalized) {
            return;
        }

        const pending = this.pendingReconnectByToken.get(normalized);
        if (!pending) {
            return;
        }

        clearTimeout(pending.timeoutHandle);
        this.pendingReconnectByToken.delete(normalized);
    }

    clearPendingReconnectTokensForRoom(roomId) {
        for (const [token, pending] of this.pendingReconnectByToken.entries()) {
            if (pending.roomId !== roomId) {
                continue;
            }

            clearTimeout(pending.timeoutHandle);
            this.pendingReconnectByToken.delete(token);
        }
    }

    // Gives `ws` the seat that `reconnectToken` belongs to. A phone that changes network comes
    // back before the server notices its old socket died, so `takeOver` also claims a seat that
    // still looks connected.
    maybeRestorePlayer(ws, roomId, reconnectToken, identity, takeOver) {
        const normalizedToken = this.normalizeReconnectToken(reconnectToken);
        const game = this.games.get(roomId);
        const player = normalizedToken && game
            ? game.players.find(candidate => candidate.reconnectToken === normalizedToken)
            : null;
        if (!player || (!player.isDisconnected && !takeOver)) {
            return false;
        }

        if (player.authType === 'account') {
            const incomingUsername = String(identity.accountUsername || '').toLowerCase();
            const seatUsername = String(player.accountUsername || '').toLowerCase();
            if (identity.authType !== 'account' || incomingUsername !== seatUsername) {
                return false;
            }
        }

        this.clearPendingReconnectToken(normalizedToken);
        const replacedSocket = player.ws;
        if (replacedSocket) {
            // Unmap first so its close event cannot put the seat back on hold.
            this.clientToRoom.delete(replacedSocket);
            replacedSocket.close(SEAT_TAKEN_OVER_CLOSE_CODE, 'Seat opened elsewhere');
        }

        player.ws = ws;
        player.isDisconnected = false;
        player.disconnectedAt = null;

        this.clientToRoom.set(ws, roomId);
        this.botController.onStateChanged(game); // so the reply below has the right time left
        game.addLog(`${player.name} reconnected.`);
        this.appendMatchAction(game, 'reconnect', player, {
            roomId
        });

        this.send(ws, {
            ...this.buildStateForClient(game, player),
            type: 'joined',
            playerId: player.id,
            authType: player.authType,
            reconnectToken: normalizedToken,
            reconnectGraceMs: this.getSeatHoldMs(game),
            recovered: true
        });

        this.send(ws, {
            type: 'chat_history',
            roomId,
            messages: this.getRoomChatHistory(roomId)
        });

        this.broadcastState(game);
        return true;
    }

    expireDisconnectedPlayer(pendingToken) {
        const pending = this.pendingReconnectByToken.get(pendingToken);
        if (!pending) {
            return;
        }

        this.pendingReconnectByToken.delete(pendingToken);

        const game = this.games.get(pending.roomId);
        if (!game) {
            return;
        }

        const player = game.findPlayerById(pending.playerId);
        if (!player || !player.isDisconnected) {
            return;
        }

        const roomId = pending.roomId;
        this.chatSafetyByPlayerId.delete(player.id);

        const session = this.getOrCreateMatchSession(game);
        this.ensureParticipant(session, player);
        this.markParticipantLeft(session, player);
        this.appendMatchAction(game, 'leave', player, {
            roomId,
            reason: 'disconnect_timeout'
        });

        game.addLog(`${player.name} disconnected for too long and was removed.`);
        game.removePlayerById(player.id);

        if (!this.hasHumans(game)) {
            this.finalizeMatchIfNeeded(game, 'room_empty');
            this.deleteRoom(roomId);
            return;
        }

        this.finalizeMatchIfNeeded(game, 'leave');
        this.broadcastState(game);
    }

    getSeatHoldMs(game) {
        return this.reconnectGraceMs
            ?? (game.round.phase === 'bidding' ? GAME_SEAT_HOLD_MS : LOBBY_SEAT_HOLD_MS);
    }

    holdSeatForReconnect(game, player, roomId) {
        player.ws = null;
        player.isDisconnected = true;
        player.disconnectedAt = Date.now();
        const holdMs = this.armSeatHold(game, player, roomId);

        game.addLog(`${player.name} disconnected. Holding seat for ${Math.ceil(holdMs / 1000)}s.`);
        this.appendMatchAction(game, 'disconnect', player, {
            roomId,
            graceMs: holdMs
        });
    }

    // Also called when a game starts or ends, because the hold length depends on that.
    armSeatHold(game, player, roomId) {
        const token = this.ensureReconnectToken(player);
        this.clearPendingReconnectToken(token);

        const holdMs = this.getSeatHoldMs(game);
        const timeoutHandle = setTimeout(() => {
            this.expireDisconnectedPlayer(token);
        }, Math.max(0, player.disconnectedAt + holdMs - Date.now()));

        this.pendingReconnectByToken.set(token, {
            roomId,
            playerId: player.id,
            timeoutHandle
        });
        return holdMs;
    }

    rearmSeatHolds(game) {
        for (const player of game.players.filter(candidate => candidate.isDisconnected)) {
            this.armSeatHold(game, player, game.roomId);
        }
    }

    persistTelemetry(task) {
        if (!this.telemetryStore || typeof task !== 'function') {
            return;
        }

        Promise.resolve()
            .then(task)
            .catch(error => {
                console.warn('Telemetry persistence failed:', error && error.message ? error.message : error);
            });
    }

    getOrCreateMatchSession(game) {
        const roomId = game.roomId;
        if (!this.matchSessions.has(roomId)) {
            this.matchSessions.set(roomId, {
                id: `${roomId}-${Date.now()}-${crypto.randomUUID()}`,
                roomId,
                createdAt: Date.now(),
                startedAt: null,
                completedAt: null,
                participants: new Map(),
                actions: []
            });
        }

        return this.matchSessions.get(roomId);
    }

    getParticipantKey(player) {
        if (player.isBot) {
            return `bot:${player.id}`;
        }

        if (player.authType === 'account' && player.accountUsername) {
            return `account:${String(player.accountUsername).toLowerCase()}`;
        }

        return `guest:${player.id}`;
    }

    ensureParticipant(session, player) {
        const key = this.getParticipantKey(player);
        const existing = session.participants.get(key) || {
            playerId: player.id,
            playerName: player.name,
            authType: player.authType || 'guest',
            accountUserId: player.accountUserId || null,
            accountUsername: player.accountUsername || null,
            joinedAt: Date.now(),
            leftAt: null
        };

        existing.playerId = player.id;
        existing.playerName = player.name;
        existing.authType = player.authType || existing.authType || 'guest';
        existing.accountUserId = player.accountUserId || existing.accountUserId || null;
        existing.accountUsername = player.accountUsername || existing.accountUsername || null;

        session.participants.set(key, existing);
        return existing;
    }

    markParticipantLeft(session, player) {
        const key = this.getParticipantKey(player);
        const participant = session.participants.get(key);
        if (!participant) {
            return;
        }

        participant.leftAt = Date.now();
        session.participants.set(key, participant);
    }

    appendMatchAction(game, actionType, actor, payload = {}) {
        const session = this.getOrCreateMatchSession(game);
        if (actionType === 'start_game' && !session.startedAt) {
            session.startedAt = Date.now();
        }

        if (actor) {
            this.ensureParticipant(session, actor);
        }

        session.actions.push({
            index: session.actions.length + 1,
            type: actionType,
            at: Date.now(),
            actor: actor
                ? {
                      playerId: actor.id,
                      playerName: actor.name,
                      authType: actor.authType || 'guest',
                      accountUserId: actor.accountUserId || null,
                      accountUsername: actor.accountUsername || null
                  }
                : null,
            payload
        });
    }

    buildMatchDocument(game, trigger) {
        const session = this.getOrCreateMatchSession(game);
        session.completedAt = Date.now();

        for (const player of game.players) {
            this.ensureParticipant(session, player);
        }

        const winner = game.findPlayerById(game.round.winnerPlayerId);
        const participants = Array.from(session.participants.values()).map(item => ({ ...item }));

        return {
            id: session.id,
            roomId: session.roomId,
            status: 'completed',
            trigger,
            createdAt: new Date(session.createdAt).toISOString(),
            startedAt: session.startedAt ? new Date(session.startedAt).toISOString() : null,
            completedAt: new Date(session.completedAt).toISOString(),
            roundNumber: game.round.roundNumber,
            winner: winner
                ? {
                      playerId: winner.id,
                      playerName: winner.name,
                      authType: winner.authType || 'guest',
                      accountUserId: winner.accountUserId || null,
                      accountUsername: winner.accountUsername || null
                  }
                : null,
            participants,
            actions: session.actions.map(action => ({ ...action })),
            finalActionLog: [...game.actionLog],
            finalResolution: game.round.lastResolution || null
        };
    }

    finalizeMatchIfNeeded(game, trigger) {
        if (!game || game.round.phase !== 'game_over') {
            return;
        }

        const roomId = game.roomId;
        if (this.completedMatchRooms.has(roomId)) {
            return;
        }

        this.completedMatchRooms.add(roomId);
        const document = this.buildMatchDocument(game, trigger);
        this.persistTelemetry(() => this.telemetryStore.upsertMatchHistory(document));

        const winnerUsername = document.winner && document.winner.accountUsername
            ? String(document.winner.accountUsername).toLowerCase()
            : '';

        for (const participant of document.participants) {
            if (participant.authType !== 'account' || !participant.accountUsername) {
                continue;
            }

            const participantUsername = String(participant.accountUsername).toLowerCase();
            const isWin = Boolean(winnerUsername) && participantUsername === winnerUsername;

            this.persistTelemetry(() => this.telemetryStore.incrementUserRecord({
                username: participant.accountUsername,
                userId: participant.accountUserId,
                displayName: participant.playerName,
                isWin
            }));
        }
    }

    getOrCreateGame(roomId) {
        if (!this.games.has(roomId)) {
            this.games.set(roomId, new PerudoGame(roomId, this.gameOptions));
        }

        if (!this.roomUiSettings.has(roomId)) {
            this.roomUiSettings.set(roomId, {
                turnTimerEnabled: false,
                turnTimerChangedByName: ''
            });
        }

        return this.games.get(roomId);
    }

    getRoomUiSettings(roomId) {
        if (!this.roomUiSettings.has(roomId)) {
            this.roomUiSettings.set(roomId, {
                turnTimerEnabled: false,
                turnTimerChangedByName: ''
            });
        }

        return this.roomUiSettings.get(roomId);
    }

    buildStateForClient(game, player) {
        const state = game.buildStateForPlayer(player);
        const uiSettings = this.getRoomUiSettings(game.roomId);
        return {
            ...state,
            turnTimerEnabled: Boolean(uiSettings.turnTimerEnabled),
            turnTimerChangedByName: uiSettings.turnTimerChangedByName || '',
            turnTimerMs: this.botController.turnTimerMs,
            turnRemainingMs: this.botController.turnRemainingMs(game)
        };
    }

    createUniqueRoomCode() {
        let candidate;

        do {
            candidate = createShortRoomCode(4);
        } while (this.games.has(candidate));

        return candidate;
    }

    createRematchRoomId() {
        return this.createUniqueRoomCode();
    }

    shufflePlayerOrder(game) {
        const players = game.players;
        for (let index = players.length - 1; index > 0; index -= 1) {
            const swapIndex = crypto.randomInt(index + 1);
            if (swapIndex === index) {
                continue;
            }

            const temp = players[index];
            players[index] = players[swapIndex];
            players[swapIndex] = temp;
        }
    }

    transferPlayerToRoom(ws, playerProfile, targetRoomId) {
        const game = this.getOrCreateGame(targetRoomId);
        const player = {
            id: crypto.randomUUID(),
            name: sanitizeName(playerProfile.name),
            authType: playerProfile.authType || 'guest',
            accountUserId: playerProfile.accountUserId || null,
            accountUsername: playerProfile.accountUsername || null,
            ws
        };

        const result = game.addPlayer(player);
        if (!result.ok) {
            this.send(ws, { type: 'error', message: result.error });
            return false;
        }

        const joinedPlayer = game.findPlayerById(player.id);
        if (!joinedPlayer) {
            this.send(ws, { type: 'error', message: 'Failed to register player in room.' });
            return false;
        }

        const targetSession = this.getOrCreateMatchSession(game);
        this.ensureParticipant(targetSession, joinedPlayer);
        const reconnectToken = this.ensureReconnectToken(joinedPlayer);
        this.appendMatchAction(game, 'join', joinedPlayer, {
            roomId: targetRoomId,
            source: 'rematch_transfer'
        });

        this.clientToRoom.set(ws, targetRoomId);
        this.send(ws, {
            ...this.buildStateForClient(game, joinedPlayer),
            type: 'joined',
            playerId: player.id,
            authType: player.authType,
            reconnectToken,
            reconnectGraceMs: this.getSeatHoldMs(game)
        });
        this.send(ws, {
            type: 'chat_history',
            roomId: targetRoomId,
            messages: this.getRoomChatHistory(targetRoomId)
        });
        this.broadcastState(game);
        return true;
    }

    hasHumans(game) {
        return game.players.some(player => !player.isBot);
    }

    deleteRoom(roomId) {
        this.roomChatHistory.delete(roomId);
        this.roomUiSettings.delete(roomId);
        this.games.delete(roomId);
        this.matchSessions.delete(roomId);
        this.completedMatchRooms.delete(roomId);
        this.clearPendingReconnectTokensForRoom(roomId);
        this.botController?.cancelRoom(roomId);
    }

    pickBotName(game, preferredName) {
        const taken = new Set(game.players.map(player => player.name));
        if (preferredName && !taken.has(preferredName)) {
            return preferredName;
        }

        const available = BOT_NAMES.filter(name => !taken.has(name));
        if (available.length > 0) {
            return available[crypto.randomInt(available.length)];
        }

        return `Bot ${game.players.length + 1}`;
    }

    seatBot(game, preferredName) {
        const bot = {
            id: crypto.randomUUID(),
            name: this.pickBotName(game, preferredName),
            isBot: true,
            ws: null,
            authType: 'bot',
            accountUserId: null,
            accountUsername: null
        };

        const result = game.addPlayer(bot);
        if (!result.ok) {
            return result;
        }

        const seated = game.findPlayerById(bot.id);
        this.ensureParticipant(this.getOrCreateMatchSession(game), seated);
        return { ok: true, bot: seated };
    }

    handleAddBot(ws) {
        const context = this.getContext(ws);
        if (!context) {
            return;
        }

        if (context.player.isSpectator) {
            this.send(ws, { type: 'error', message: 'Spectators cannot add computer players.' });
            return;
        }

        if (context.game.round.phase !== 'waiting' || context.game.round.roundNumber > 0) {
            this.send(ws, { type: 'error', message: 'Computer players can only be changed before the game starts.' });
            return;
        }

        const result = this.seatBot(context.game);
        if (!result.ok) {
            this.send(ws, { type: 'error', message: result.error });
            return;
        }

        this.appendMatchAction(context.game, 'add_bot', context.player, {
            botId: result.bot.id,
            botName: result.bot.name
        });
        this.broadcastState(context.game);
    }

    handleRemoveBot(ws, payload) {
        const context = this.getContext(ws);
        if (!context) {
            return;
        }

        if (context.player.isSpectator) {
            this.send(ws, { type: 'error', message: 'Spectators cannot change computer players.' });
            return;
        }

        if (context.game.round.phase !== 'waiting' || context.game.round.roundNumber > 0) {
            this.send(ws, { type: 'error', message: 'Computer players can only be changed before the game starts.' });
            return;
        }

        const target = context.game.findPlayerById(String(payload && payload.playerId || ''));
        if (!target || !target.isBot) {
            this.send(ws, { type: 'error', message: 'That player is not a computer player.' });
            return;
        }

        const session = this.getOrCreateMatchSession(context.game);
        this.markParticipantLeft(session, target);
        context.game.removePlayerById(target.id);
        this.appendMatchAction(context.game, 'remove_bot', context.player, {
            botId: target.id,
            botName: target.name
        });
        this.broadcastState(context.game);
    }

    broadcastState(game) {
        // First, so the payload carries the turn timer this change started.
        this.botController.onStateChanged(game);

        for (const player of game.players) {
            this.send(player.ws, this.buildStateForClient(game, player));
        }
    }

    getRoomChatHistory(roomId) {
        if (!this.roomChatHistory.has(roomId)) {
            this.roomChatHistory.set(roomId, []);
        }

        return this.roomChatHistory.get(roomId);
    }

    appendRoomChatMessage(roomId, message) {
        const history = this.getRoomChatHistory(roomId);
        history.push(message);

        if (history.length > 150) {
            history.splice(0, history.length - 150);
        }
    }

    broadcastToRoom(game, payload) {
        for (const player of game.players) {
            this.send(player.ws, payload);
        }
    }

    resolveJoinIdentity(incoming) {
        const token = String(incoming.authToken || '').trim();
        if (token && this.authService) {
            const account = this.authService.verifyAuthToken(token);
            if (!account) {
                return { ok: false, error: 'Sign-in session is invalid or expired.' };
            }

            return {
                ok: true,
                identity: {
                    name: sanitizeName(account.displayName) || sanitizeName(account.username),
                    authType: 'account',
                    accountUserId: account.userId,
                    accountUsername: account.username
                }
            };
        }

        const guestName = sanitizeName(incoming.name);
        if (!guestName) {
            return { ok: false, error: 'Enter a name to join.' };
        }

        return {
            ok: true,
            identity: {
                name: guestName,
                authType: 'guest',
                accountUserId: null,
                accountUsername: null
            }
        };
    }

    checkChatSafety(player, message) {
        const now = Date.now();
        const playerId = player.id;
        const existing = this.chatSafetyByPlayerId.get(playerId) || {
            windowStartAt: now,
            messageCount: 0,
            mutedUntilMs: 0,
            lastMessage: '',
            lastMessageAtMs: 0
        };

        if (existing.mutedUntilMs > now) {
            const secondsLeft = Math.ceil((existing.mutedUntilMs - now) / 1000);
            this.chatSafetyByPlayerId.set(playerId, existing);
            return { ok: false, error: `Chat temporarily muted for ${secondsLeft}s due to spam.` };
        }

        if (now - existing.windowStartAt > this.chatSafety.windowMs) {
            existing.windowStartAt = now;
            existing.messageCount = 0;
        }

        existing.messageCount += 1;
        if (existing.messageCount > this.chatSafety.maxMessagesPerWindow) {
            existing.mutedUntilMs = now + this.chatSafety.muteMs;
            this.chatSafetyByPlayerId.set(playerId, existing);
            return { ok: false, error: 'You are sending messages too quickly. Please wait and try again.' };
        }

        if (existing.lastMessage === message && now - existing.lastMessageAtMs < this.chatSafety.duplicateWindowMs) {
            this.chatSafetyByPlayerId.set(playerId, existing);
            return { ok: false, error: 'Repeated messages are blocked. Please vary your message.' };
        }

        if (/(.)\1{10,}/.test(message)) {
            this.chatSafetyByPlayerId.set(playerId, existing);
            return { ok: false, error: 'Message looks like spam.' };
        }

        if (containsBlockedTerm(message, this.chatSafety.blockedTerms)) {
            this.chatSafetyByPlayerId.set(playerId, existing);
            return { ok: false, error: 'Message blocked by chat safety policy.' };
        }

        existing.lastMessage = message;
        existing.lastMessageAtMs = now;
        this.chatSafetyByPlayerId.set(playerId, existing);
        return { ok: true };
    }

    createRoom(ws, incoming) {
        this.join(ws, { ...incoming, roomId: this.createUniqueRoomCode(), reconnectToken: '' });
    }

    join(ws, incoming) {
        if (this.clientToRoom.has(ws)) {
            this.send(ws, { type: 'error', message: 'Already joined a room.' });
            return;
        }

        const roomId = sanitizeRoomId(incoming.roomId);
        if (!roomId) {
            this.send(ws, { type: 'error', message: 'Enter a room code.' });
            return;
        }

        const identityResult = this.resolveJoinIdentity(incoming);
        if (!identityResult.ok) {
            this.send(ws, { type: 'error', message: identityResult.error });
            return;
        }

        const identity = identityResult.identity;
        // resume: automatic reconnect, which must never seat the player anywhere else.
        // takeOver: the player pressed Rejoin, so a lost seat falls through to a normal join.
        const resume = incoming.resume === true;
        const takeOver = resume || incoming.takeOver === true;

        if (this.maybeRestorePlayer(ws, roomId, incoming.reconnectToken, identity, takeOver)) {
            return;
        }

        if (resume) {
            this.send(ws, { type: 'error', code: 'resume_failed', message: 'Your seat is no longer available.' });
            return;
        }

        const game = this.getOrCreateGame(roomId);

        const player = {
            id: crypto.randomUUID(),
            name: identity.name,
            authType: identity.authType,
            accountUserId: identity.accountUserId,
            accountUsername: identity.accountUsername,
            ws
        };

        const result = game.addPlayer(player);
        if (!result.ok) {
            this.send(ws, { type: 'error', message: result.error });
            return;
        }

        const joinedPlayer = game.findPlayerById(player.id);
        if (!joinedPlayer) {
            this.send(ws, { type: 'error', message: 'Failed to register player in room.' });
            return;
        }

        const session = this.getOrCreateMatchSession(game);
        this.ensureParticipant(session, joinedPlayer);
        const playerReconnectToken = this.ensureReconnectToken(joinedPlayer);
        this.appendMatchAction(game, 'join', joinedPlayer, {
            roomId
        });

        this.clientToRoom.set(ws, roomId);

        this.send(ws, {
            ...this.buildStateForClient(game, joinedPlayer),
            type: 'joined',
            playerId: player.id,
            authType: player.authType,
            reconnectToken: playerReconnectToken,
            reconnectGraceMs: this.getSeatHoldMs(game)
        });

        this.send(ws, {
            type: 'chat_history',
            roomId,
            messages: this.getRoomChatHistory(roomId)
        });

        this.broadcastState(game);
    }

    removeBySocket(ws) {
        const roomId = this.clientToRoom.get(ws);
        if (!roomId) {
            return;
        }

        this.clientToRoom.delete(ws);
        const game = this.games.get(roomId);
        if (!game) {
            return;
        }

        const leavingPlayer = game.findPlayerBySocket(ws);
        const isIntentionalLeave = Boolean(ws && ws.__intentionalLeave);
        if (ws) {
            ws.__intentionalLeave = false;
        }

        this.clientToRoom.delete(ws);

        if (leavingPlayer && !isIntentionalLeave) {
            this.holdSeatForReconnect(game, leavingPlayer, roomId);
            this.broadcastState(game);
            return;
        }

        if (game.round.phase === 'game_over') {
            this.finalizeMatchIfNeeded(game, 'leave');
        }

        if (leavingPlayer) {
            this.clearPendingReconnectToken(leavingPlayer.reconnectToken);
            this.chatSafetyByPlayerId.delete(leavingPlayer.id);
            const session = this.getOrCreateMatchSession(game);
            this.ensureParticipant(session, leavingPlayer);
            this.markParticipantLeft(session, leavingPlayer);
            this.appendMatchAction(game, 'leave', leavingPlayer, {
                roomId
            });
        }

        game.removePlayerBySocket(ws);

        if (!this.hasHumans(game)) {
            this.finalizeMatchIfNeeded(game, 'room_empty');
            this.deleteRoom(roomId);
            return;
        }

        this.finalizeMatchIfNeeded(game, 'leave');
        this.broadcastState(game);
    }

    handleLeave(ws) {
        if (!ws) {
            return;
        }

        ws.__intentionalLeave = true;
        this.removeBySocket(ws);
    }

    getContext(ws) {
        const roomId = this.clientToRoom.get(ws);
        if (!roomId) {
            this.send(ws, { type: 'error', message: 'Join a room first.' });
            return null;
        }

        const game = this.games.get(roomId);
        if (!game) {
            this.send(ws, { type: 'error', message: 'Room unavailable.' });
            return null;
        }

        const player = game.findPlayerBySocket(ws);
        if (!player) {
            this.send(ws, { type: 'error', message: 'Player not found in room.' });
            return null;
        }

        return { game, player };
    }

    applyBid(game, player, bid) {
        const result = game.handleBid(player, bid);
        if (!result.ok) {
            return result;
        }

        this.appendMatchAction(game, 'bid', player, {
            quantity: bid.quantity,
            face: bid.face
        });

        this.broadcastState(game);
        return { ok: true };
    }

    applyDudo(game, player) {
        const result = game.handleDudo(player);
        if (!result.ok) {
            return result;
        }

        this.appendMatchAction(game, 'dudo', player, {
            resolution: game.round.lastResolution || null
        });

        this.broadcastState(game);
        this.finalizeMatchIfNeeded(game, 'dudo');
        return { ok: true };
    }

    applyCalza(game, player) {
        const result = game.handleCalza(player);
        if (!result.ok) {
            return result;
        }

        this.appendMatchAction(game, 'calza', player, {
            resolution: game.round.lastResolution || null
        });

        this.broadcastState(game);
        this.finalizeMatchIfNeeded(game, 'calza');
        return { ok: true };
    }

    handleBid(ws, payload) {
        const context = this.getContext(ws);
        if (!context) {
            return;
        }

        const bid = Bid.fromPayload(payload, context.player.id);
        if (!bid) {
            this.send(ws, { type: 'error', message: 'Invalid bid format.' });
            return;
        }

        const result = this.applyBid(context.game, context.player, bid);
        if (!result.ok) {
            this.send(ws, { type: 'error', message: result.error });
        }
    }

    handleDudo(ws) {
        const context = this.getContext(ws);
        if (!context) {
            return;
        }

        const result = this.applyDudo(context.game, context.player);
        if (!result.ok) {
            this.send(ws, { type: 'error', message: result.error });
        }
    }

    handleCalza(ws) {
        const context = this.getContext(ws);
        if (!context) {
            return;
        }

        const result = this.applyCalza(context.game, context.player);
        if (!result.ok) {
            this.send(ws, { type: 'error', message: result.error });
        }
    }

    // Client finished showing the reveal for `eventId`. Stale, unknown or
    // out-of-room input is ignored without an error reply.
    handleRevealDone(ws, payload) {
        const roomId = this.clientToRoom.get(ws);
        const game = roomId ? this.games.get(roomId) : null;
        const player = game ? game.findPlayerBySocket(ws) : null;
        if (!player) {
            return;
        }

        this.botController.onRevealDone(game, player.id, payload && payload.eventId);
    }

    handleStartGame(ws) {
        const context = this.getContext(ws);
        if (!context) {
            return;
        }

        if (context.game.round.phase === 'waiting' && context.game.round.roundNumber === 0) {
            this.shufflePlayerOrder(context.game);
        }

        const result = context.game.handleStartGame(context.player);
        if (!result.ok) {
            this.send(ws, { type: 'error', message: result.error });
            return;
        }

        this.rearmSeatHolds(context.game);
        this.appendMatchAction(context.game, 'start_game', context.player, {
            roundNumber: context.game.round.roundNumber
        });

        this.broadcastState(context.game);
    }

    handleJoinGame(ws) {
        const context = this.getContext(ws);
        if (!context) {
            return;
        }

        const result = context.game.handleJoinGame(context.player);
        if (!result.ok) {
            this.send(ws, { type: 'error', message: result.error });
            return;
        }

        this.appendMatchAction(context.game, 'join_game', context.player, {
            roundNumber: context.game.round.roundNumber,
            phase: context.game.round.phase
        });

        this.broadcastState(context.game);
    }

    handleEndGame(ws) {
        const context = this.getContext(ws);
        if (!context) {
            return;
        }

        if (context.game.round.phase === 'waiting' && context.game.round.roundNumber === 0) {
            this.send(ws, { type: 'error', message: 'Game is already waiting to start.' });
            return;
        }

        if (context.game.round.phase === 'game_over') {
            this.finalizeMatchIfNeeded(context.game, 'end_game');
        }

        context.game.resetToWaiting(context.player);
        this.rearmSeatHolds(context.game);

        this.roomUiSettings.set(context.game.roomId, {
            turnTimerEnabled: false,
            turnTimerChangedByName: ''
        });

        this.matchSessions.delete(context.game.roomId);
        this.completedMatchRooms.delete(context.game.roomId);

        this.appendMatchAction(context.game, 'end_game', context.player, {
            roomId: context.game.roomId
        });

        this.broadcastState(context.game);
    }

    handleTurnTimerSetting(ws, payload) {
        const context = this.getContext(ws);
        if (!context) {
            return;
        }

        const enabled = Boolean(payload && payload.enabled);
        const roomSettings = this.getRoomUiSettings(context.game.roomId);
        if (roomSettings.turnTimerEnabled === enabled) {
            this.broadcastState(context.game);
            return;
        }

        roomSettings.turnTimerEnabled = enabled;
        roomSettings.turnTimerChangedByName = context.player.name;
        context.game.addLog(`${context.player.name} turned turn timer ${enabled ? 'ON' : 'OFF'}.`);

        this.appendMatchAction(context.game, 'set_turn_timer', context.player, {
            enabled
        });

        this.broadcastState(context.game);
    }

    handleChatMessage(ws, payload) {
        const context = this.getContext(ws);
        if (!context) {
            return;
        }

        const text = sanitizeChatMessage(payload.message);
        if (!text) {
            this.send(ws, { type: 'error', message: 'Chat message cannot be empty.' });
            return;
        }

        const safetyResult = this.checkChatSafety(context.player, text);
        if (!safetyResult.ok) {
            this.send(ws, { type: 'error', message: safetyResult.error });
            return;
        }

        const chatEvent = {
            type: 'chat',
            roomId: context.game.roomId,
            message: text,
            playerId: context.player.id,
            playerName: context.player.name,
            sentAt: Date.now()
        };

        this.appendRoomChatMessage(context.game.roomId, chatEvent);
        this.appendMatchAction(context.game, 'chat_message', context.player, {
            message: chatEvent.message,
            sentAt: chatEvent.sentAt
        });
        this.persistTelemetry(() => this.telemetryStore.recordChatMessage({
            id: `${context.game.roomId}:${chatEvent.sentAt}:${context.player.id}`,
            roomId: context.game.roomId,
            playerId: context.player.id,
            playerName: context.player.name,
            accountUsername: context.player.accountUsername || '',
            message: chatEvent.message,
            sentAt: chatEvent.sentAt
        }));
        this.broadcastToRoom(context.game, chatEvent);
    }

    handleRematch(ws) {
        const context = this.getContext(ws);
        if (!context) {
            return;
        }

        if (context.game.round.phase !== 'game_over') {
            this.send(ws, { type: 'error', message: 'Rematch is only available after game over.' });
            return;
        }

        if (!context.game.rematchRoomId) {
            context.game.rematchRoomId = this.createRematchRoomId(context.game.roomId);
        }

        const targetRoomId = context.game.rematchRoomId;
        const sourceGame = context.game;
        const sourceRoomId = this.clientToRoom.get(ws);
        const playerProfile = {
            name: context.player.name,
            authType: context.player.authType || 'guest',
            accountUserId: context.player.accountUserId || null,
            accountUsername: context.player.accountUsername || null
        };

        const sourceBots = sourceGame.players.filter(item => item.isBot);

        this.finalizeMatchIfNeeded(sourceGame, 'rematch');

        this.appendMatchAction(context.game, 'rematch', context.player, {
            sourceRoomId,
            targetRoomId
        });

        this.chatSafetyByPlayerId.delete(context.player.id);

        this.clientToRoom.delete(ws);
        sourceGame.removePlayerBySocket(ws);

        if (!this.hasHumans(sourceGame)) {
            this.finalizeMatchIfNeeded(sourceGame, 'rematch_room_empty');
            this.deleteRoom(sourceRoomId);
        } else {
            this.finalizeMatchIfNeeded(sourceGame, 'rematch');
            this.broadcastState(sourceGame);
        }

        if (!this.games.has(targetRoomId)) {
            const rematchGame = this.getOrCreateGame(targetRoomId);
            for (const bot of sourceBots) {
                this.seatBot(rematchGame, bot.name);
            }
        }

        const joined = this.transferPlayerToRoom(ws, playerProfile, targetRoomId);
        if (!joined) {
            // The target was seeded with bots before the transfer; do not leave a bots-only room behind.
            const targetGame = this.games.get(targetRoomId);
            if (targetGame && !this.hasHumans(targetGame)) {
                this.deleteRoom(targetRoomId);
            }
            this.send(ws, { type: 'error', message: 'Failed to join rematch room.' });
        }
    }
}

module.exports = GameManager;
