const Bid = require('./Bid');
const { decideBotAction } = require('./BotStrategy');

const DEFAULTS = {
    delayMinMs: 1200,
    delayMaxMs: 3000,
    fastForwardDelayMs: 500,
    revealWaitCapMs: 15000,
    turnTimerMs: 30000,
    awayTurnMs: 10000
};

function nonNegative(value, fallback) {
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 ? number : fallback;
}

function isConnectedHuman(player) {
    return !player.isBot && !player.isDisconnected;
}

// Schedules every turn the computer plays: computer players, players whose turn timer ran
// out, and disconnected players. At most one action timer per room; every fire re-checks
// that the turn it was scheduled for is still the current one.
//
// Per-room entry:
//   actionTimer / actionDueAt    - the pending move and when it happens
//   turn                         - the turn being waited on; its due times are set once, so
//                                  later broadcasts, drops and reconnects cannot extend them
//   lastResolution               - the last resolution object seen, to detect new reveals
//   reveal                       - { eventId, pending:Set<playerId>, capTimer } while humans watch a reveal
class BotController {
    constructor({ manager, delayMinMs, delayMaxMs, fastForwardDelayMs, revealWaitCapMs, turnTimerMs, awayTurnMs, random } = {}) {
        this.manager = manager;
        this.delayMinMs = nonNegative(delayMinMs, DEFAULTS.delayMinMs);
        this.delayMaxMs = Math.max(this.delayMinMs, nonNegative(delayMaxMs, DEFAULTS.delayMaxMs));
        this.fastForwardDelayMs = nonNegative(fastForwardDelayMs, DEFAULTS.fastForwardDelayMs);
        this.revealWaitCapMs = nonNegative(revealWaitCapMs, DEFAULTS.revealWaitCapMs);
        this.turnTimerMs = nonNegative(turnTimerMs, DEFAULTS.turnTimerMs);
        this.awayTurnMs = nonNegative(awayTurnMs, DEFAULTS.awayTurnMs);
        this.random = typeof random === 'function' ? random : Math.random;
        this.rooms = new Map();
    }

    onStateChanged(game) {
        if (!this.isLiveGame(game)) {
            return;
        }

        const entry = this.getEntry(game.roomId);
        this.trackResolution(game, entry);
        this.evaluate(game, entry);
    }

    onRevealDone(game, playerId, eventId) {
        if (!this.isLiveGame(game)) {
            return;
        }

        const entry = this.rooms.get(game.roomId);
        if (!entry || !entry.reveal || Number(eventId) !== entry.reveal.eventId) {
            return;
        }

        entry.reveal.pending.delete(playerId);
        if (entry.reveal.pending.size === 0) {
            this.releaseReveal(game.roomId);
        }
    }

    // Time left on the visible turn timer, or null when no timer is running.
    turnRemainingMs(game) {
        const entry = this.rooms.get(game.roomId);
        if (!entry || !entry.actionTimer || entry.turn.timerDueAt === null) {
            return null;
        }
        return Math.max(0, entry.actionDueAt - Date.now());
    }

    cancelRoom(roomId) {
        const entry = this.rooms.get(roomId);
        if (!entry) {
            return;
        }

        this.clearAction(entry);
        this.clearReveal(entry);
        this.rooms.delete(roomId);
    }

    // --- internals ---

    isLiveGame(game) {
        return Boolean(game) && this.manager.games.get(game.roomId) === game;
    }

    getEntry(roomId) {
        if (!this.rooms.has(roomId)) {
            this.rooms.set(roomId, {
                actionTimer: null,
                actionDueAt: null,
                turn: null,
                lastResolution: null,
                reveal: null
            });
        }

        return this.rooms.get(roomId);
    }

    isFastForward(game) {
        const active = game.getActivePlayers();
        const activeHumans = active.filter(player => !player.isBot).length;
        const activeBots = active.filter(player => player.isBot).length;
        return activeHumans === 0 && activeBots >= 2;
    }

    trackResolution(game, entry) {
        const resolution = game.round.lastResolution || null;

        if (resolution !== entry.lastResolution) {
            entry.lastResolution = resolution;
            this.clearReveal(entry);

            if (resolution && !this.isFastForward(game)) {
                const pending = new Set(game.players
                    .filter(player => isConnectedHuman(player) && !player.isSpectator)
                    .map(player => player.id));

                if (pending.size > 0) {
                    const roomId = game.roomId;
                    const capTimer = setTimeout(() => this.releaseReveal(roomId), this.revealWaitCapMs);
                    capTimer.unref?.();
                    entry.reveal = { eventId: resolution.eventId, pending, capTimer };
                }
            }
            return;
        }

        // Same reveal still showing: stop waiting on humans who are no longer connected.
        if (entry.reveal) {
            for (const playerId of entry.reveal.pending) {
                const player = game.findPlayerById(playerId);
                if (!player || !isConnectedHuman(player)) {
                    entry.reveal.pending.delete(playerId);
                }
            }

            if (entry.reveal.pending.size === 0) {
                this.clearReveal(entry);
            }
        }
    }

    releaseReveal(roomId) {
        const entry = this.rooms.get(roomId);
        if (!entry || !entry.reveal) {
            return;
        }

        this.clearReveal(entry);
        const game = this.manager.games.get(roomId);
        if (game) {
            // Broadcasting re-evaluates the room and tells clients their turn timer has started.
            this.manager.broadcastState(game);
        }
    }

    // The player whose turn is running, or null while play is paused.
    playerOnTurn(game, entry) {
        if (game.round.phase !== 'bidding') {
            return null;
        }

        const turnPlayer = game.getCurrentTurnPlayer();
        if (!turnPlayer || this.isFastForward(game)) {
            return turnPlayer || null;
        }

        return entry.reveal || !game.players.some(isConnectedHuman) ? null : turnPlayer;
    }

    evaluate(game, entry) {
        const player = this.playerOnTurn(game, entry);
        if (!player) {
            this.clearTimer(entry);
            if (this.isCurrentTurn(entry.turn, game)) {
                entry.turn.pausedAt ??= Date.now(); // nobody is connected
            } else {
                entry.turn = null;
            }
            return;
        }

        if (!this.isCurrentTurn(entry.turn, game)) {
            this.clearAction(entry);
            entry.turn = {
                game,
                playerId: player.id,
                roundNumber: game.round.roundNumber,
                lastBid: game.round.lastBid,
                startedAt: Date.now(),
                moveDueAt: null,
                timerDueAt: null,
                retryAt: null,
                pausedAt: null
            };
        } else if (entry.turn.pausedAt !== null) {
            this.resumeTurn(entry.turn);
        }

        const dueAt = this.getDueAt(game, entry.turn, player);
        if (entry.actionTimer && entry.actionDueAt === dueAt) {
            return;
        }

        this.clearTimer(entry);
        if (dueAt !== null) {
            const { turn } = entry;
            entry.actionDueAt = dueAt;
            entry.actionTimer = setTimeout(() => this.fire(game.roomId, turn), Math.max(0, dueAt - Date.now()));
            entry.actionTimer.unref?.();
        }
    }

    // The turn timer keeps the time that was left; the computer's own delay starts over.
    resumeTurn(turn) {
        if (turn.timerDueAt !== null) {
            turn.timerDueAt += Date.now() - turn.pausedAt;
        }
        turn.startedAt = Date.now();
        turn.moveDueAt = null;
        turn.pausedAt = null;
    }

    // When the computer should play this turn, or null if it should not.
    getDueAt(game, turn, player) {
        const timerOn = !player.isBot && this.manager.getRoomUiSettings(game.roomId).turnTimerEnabled;
        turn.timerDueAt = timerOn ? turn.timerDueAt ?? Date.now() + this.turnTimerMs : null;

        if (turn.retryAt !== null) {
            return turn.retryAt;
        }
        if (isConnectedHuman(player)) {
            return turn.timerDueAt;
        }

        turn.moveDueAt ??= turn.startedAt + this.moveDelay(game);
        if (player.isBot) {
            return turn.moveDueAt;
        }

        // Wait for a short drop to recover, but do not wait again on every later turn.
        const awayDueAt = Math.max(turn.moveDueAt, player.disconnectedAt + this.awayTurnMs);
        return Math.min(awayDueAt, turn.timerDueAt ?? Infinity);
    }

    moveDelay(game) {
        return this.isFastForward(game)
            ? this.fastForwardDelayMs
            : this.delayMinMs + this.random() * (this.delayMaxMs - this.delayMinMs);
    }

    isCurrentTurn(turn, game) {
        if (!turn || turn.game !== game) {
            return false;
        }

        const turnPlayer = game.getCurrentTurnPlayer();
        return Boolean(turnPlayer)
            && turnPlayer.id === turn.playerId
            && game.round.roundNumber === turn.roundNumber
            && game.round.lastBid === turn.lastBid;
    }

    fire(roomId, turn) {
        const entry = this.rooms.get(roomId);
        if (!entry || entry.turn !== turn) {
            return;
        }

        this.clearTimer(entry);

        const game = turn.game;
        if (!this.isLiveGame(game) || !this.isCurrentTurn(turn, game)) {
            return;
        }

        const player = this.playerOnTurn(game, entry);
        if (!player) {
            return;
        }

        const isRetry = turn.retryAt !== null;
        if (!player.isBot && !isRetry) {
            const reason = player.isDisconnected ? 'is disconnected' : 'ran out of time';
            game.addLog(`${player.name} ${reason}. The computer played this turn.`);
        }

        // Never stall the game. If the chosen move fails (rejected or thrown) and the
        // turn is untouched, play the always-legal fallback. If even that leaves the
        // turn untouched, retry the whole turn once more after a delay, then give up
        // until the next state change re-evaluates the room.
        if (this.attempt(roomId, () => this.applyDecision(game, player))
            || !this.isCurrentTurn(turn, game)) {
            return;
        }

        if (this.attempt(roomId, () => this.applyFallback(game, player))
            || !this.isLiveGame(game)
            || !this.isCurrentTurn(turn, game)) {
            return;
        }

        if (this.rooms.get(roomId) !== entry || entry.actionTimer) {
            return;
        }

        if (isRetry) {
            console.error(`The computer could not play for ${player.id} in room ${roomId}; waiting for the next state change.`);
            entry.turn = null;
            return;
        }

        turn.retryAt = Date.now() + this.delayMaxMs;
        this.evaluate(game, entry);
    }

    // Runs one apply* call. True only if it succeeded; a rejection or a throw is logged.
    attempt(roomId, action) {
        try {
            const result = action();
            if (result.ok) {
                return true;
            }
            console.error(`Computer player move rejected in room ${roomId}: ${result.error}`);
        } catch (error) {
            console.error(`Computer player failed to act in room ${roomId}:`, error);
        }
        return false;
    }

    applyDecision(game, player) {
        const round = game.round;
        const decision = decideBotAction({
            ownDice: [...player.currentDice],
            totalDice: game.players.reduce((sum, { diceCount }) => sum + (Number(diceCount) || 0), 0),
            lastBid: round.lastBid,
            palificoRound: round.palificoRound,
            palificoFace: round.palificoFace,
            activePlayerCount: game.getActivePlayerCount()
        }, this.random);

        if (decision.action === 'bid') {
            return this.manager.applyBid(game, player, new Bid(decision.quantity, decision.face, player.id));
        }
        if (decision.action === 'calza') {
            return this.manager.applyCalza(game, player);
        }
        return this.manager.applyDudo(game, player);
    }

    // Dudo is always legal on our turn once there is a bid, and 1 x 2 is a legal
    // opening bid in every round type.
    applyFallback(game, player) {
        return game.round.lastBid
            ? this.manager.applyDudo(game, player)
            : this.manager.applyBid(game, player, new Bid(1, 2, player.id));
    }

    clearTimer(entry) {
        clearTimeout(entry.actionTimer);
        entry.actionTimer = null;
        entry.actionDueAt = null;
    }

    clearAction(entry) {
        this.clearTimer(entry);
        entry.turn = null;
    }

    clearReveal(entry) {
        if (entry.reveal) {
            clearTimeout(entry.reveal.capTimer);
        }
        entry.reveal = null;
    }
}

module.exports = BotController;
