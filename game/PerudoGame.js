const RoundState = require('./RoundState');
const RuleValidator = require('./RuleValidator');

class PerudoGame {
    constructor(roomId, options = {}) {
        this.roomId = roomId;
        this.players = [];
        this.round = new RoundState();
        this.actionLog = ['Room created. Waiting for players.'];
        this.resolutionEventId = 0;

        this.minPlayersToStart = options.minPlayersToStart ?? 2;
        this.maxPlayersPerRoom = options.maxPlayersPerRoom ?? 6;
        this.startingDicePerPlayer = options.startingDicePerPlayer ?? 5;
        this.rollDice = options.rollDice;
    }

    addLog(text) {
        this.actionLog.push(text);
        if (this.actionLog.length > 120) {
            this.actionLog.splice(0, this.actionLog.length - 120);
        }
    }

    findPlayerBySocket(ws) {
        if (!ws) {
            return null;
        }
        return this.players.find(player => player.ws === ws) || null;
    }

    findPlayerIndexBySocket(ws) {
        if (!ws) {
            return -1;
        }
        return this.players.findIndex(player => player.ws === ws);
    }

    findPlayerById(playerId) {
        return this.players.find(player => player.id === playerId) || null;
    }

    isActivePlayer(player) {
        return Boolean(player) && !player.isSpectator && Number(player.diceCount) > 0;
    }

    getActivePlayers() {
        return this.players.filter(player => this.isActivePlayer(player));
    }

    getActivePlayerCount() {
        return this.getActivePlayers().length;
    }

    findActiveIndexAtOrAfter(index) {
        if (this.players.length === 0) {
            return -1;
        }

        for (let offset = 0; offset < this.players.length; offset += 1) {
            const nextIndex = ((index + offset) % this.players.length + this.players.length) % this.players.length;
            if (this.isActivePlayer(this.players[nextIndex])) {
                return nextIndex;
            }
        }

        return -1;
    }

    nextActiveIndex(index) {
        return this.findActiveIndexAtOrAfter(index + 1);
    }

    getLastActivePlayer() {
        const activePlayers = this.getActivePlayers();
        return activePlayers.length === 1 ? activePlayers[0] : null;
    }

    getCurrentTurnPlayer() {
        if (this.players.length === 0 || this.round.phase !== 'bidding') {
            return null;
        }

        const currentPlayer = this.players[this.round.turnIndex] || null;
        if (this.isActivePlayer(currentPlayer)) {
            return currentPlayer;
        }

        const nextIndex = this.findActiveIndexAtOrAfter(this.round.turnIndex);
        if (nextIndex === -1) {
            return null;
        }

        this.round.turnIndex = nextIndex;
        return this.players[nextIndex] || null;
    }

    nextIndex(index) {
        if (this.players.length === 0) {
            return 0;
        }

        return (index + 1) % this.players.length;
    }

    beginGameIfReady() {
        if (this.round.phase === 'bidding' || this.round.phase === 'game_over') {
            return;
        }

        if (this.round.roundNumber === 0) {
            return;
        }

        if (this.getActivePlayerCount() >= this.minPlayersToStart) {
            this.startRound(this.round.turnIndex, false);
        }
    }

    handleStartGame(player) {
        if (this.round.phase !== 'waiting') {
            return { ok: false, error: 'Game is already in progress.' };
        }

        if (this.round.roundNumber > 0) {
            return { ok: false, error: 'Cannot manually start after the game has begun.' };
        }

        if (this.getActivePlayerCount() < this.minPlayersToStart) {
            return { ok: false, error: 'At least 2 players are required to start.' };
        }

        this.addLog(`${player.name} started the game.`);
        this.startRound(this.round.turnIndex, false);
        return { ok: true };
    }

    resetToWaiting(player = null) {
        this.round = new RoundState();

        for (const roomPlayer of this.players) {
            roomPlayer.diceCount = roomPlayer.isSpectator ? 0 : this.startingDicePerPlayer;
            roomPlayer.currentDice = [];
        }

        this.actionLog = ['Room created. Waiting for players.'];
        if (player && player.name) {
            this.addLog(`${player.name} reset the game.`);
        }

        return { ok: true };
    }

    startRound(starterIndex, palificoRound) {
        if (this.getActivePlayerCount() < this.minPlayersToStart) {
            this.round.setWaiting();
            this.addLog('Waiting for at least 2 players.');
            return;
        }

        const activeStarterIndex = this.findActiveIndexAtOrAfter(starterIndex);
        if (activeStarterIndex === -1) {
            this.round.setWaiting();
            this.addLog('Waiting for at least 2 players.');
            return;
        }

        this.round.startNewRound(activeStarterIndex, this.players.length, palificoRound);

        for (const player of this.players) {
            player.currentDice = this.isActivePlayer(player) ? this.rollDice(player.diceCount) : [];
        }

        const starter = this.players[this.round.turnIndex];
        const palificoText = this.round.palificoRound ? ' Palifico round: Pacos are not wild.' : '';
        this.addLog(`Round ${this.round.roundNumber} started. ${starter.name} opens.${palificoText}`);
    }

    addPlayer(player) {
        if (this.players.length >= this.maxPlayersPerRoom) {
            return { ok: false, error: `Room is full (max ${this.maxPlayersPerRoom} players).` };
        }

        const joiningDuringRound = this.round.phase === 'bidding';
        const joiningAfterGameStarted = this.round.roundNumber > 0;
        const joiningAsSpectator = joiningAfterGameStarted;

        this.players.push({
            ...player,
            isSpectator: joiningAsSpectator,
            diceCount: joiningAsSpectator ? 0 : this.startingDicePerPlayer,
            currentDice: joiningDuringRound && !joiningAsSpectator ? this.rollDice(this.startingDicePerPlayer) : []
        });

        this.addLog(joiningAsSpectator
            ? `${player.name} joined as a spectator.`
            : (joiningDuringRound ? `${player.name} joined the room mid-round.` : `${player.name} joined the room.`));
        this.beginGameIfReady();

        return { ok: true };
    }

    handleJoinGame(player) {
        if (!player || !player.isSpectator) {
            return { ok: false, error: 'You are already in the game.' };
        }

        if (this.getActivePlayerCount() >= this.maxPlayersPerRoom) {
            return { ok: false, error: `All ${this.maxPlayersPerRoom} player seats are filled. Wait for an open seat.` };
        }

        if (this.round.phase === 'game_over') {
            return { ok: false, error: 'Cannot join during game over. Wait for a new game.' };
        }

        player.isSpectator = false;
        player.diceCount = this.startingDicePerPlayer;
        player.currentDice = this.round.phase === 'bidding' ? this.rollDice(this.startingDicePerPlayer) : [];
        this.addLog(`${player.name} joined the current game.`);
        this.beginGameIfReady();

        return { ok: true };
    }

    removePlayerBySocket(ws) {
        const leavingIndex = this.findPlayerIndexBySocket(ws);
        return this.removePlayerByIndex(leavingIndex);
    }

    removePlayerById(playerId) {
        const leavingIndex = this.players.findIndex(player => player.id === playerId);
        return this.removePlayerByIndex(leavingIndex);
    }

    removePlayerByIndex(leavingIndex) {
        if (leavingIndex === -1) {
            return;
        }

        const wasGameOver = this.round.phase === 'game_over';

        const leavingPlayer = this.players[leavingIndex];
        this.players.splice(leavingIndex, 1);
        this.addLog(`${leavingPlayer.name} left the room.`);

        if (this.players.length === 0) {
            return;
        }

        // Nobody wins a game that has not started.
        if (wasGameOver || this.round.roundNumber === 0) {
            return;
        }

        if (this.round.phase === 'bidding') {
            if (leavingIndex < this.round.turnIndex) {
                this.round.turnIndex -= 1;
            } else if (leavingIndex === this.round.turnIndex && this.round.turnIndex >= this.players.length) {
                this.round.turnIndex = 0;
            }

            this.round.turnIndex = this.findActiveIndexAtOrAfter(this.round.turnIndex);
            if (this.round.turnIndex === -1) {
                this.round.setWaiting();
            }
        }

        if (this.getActivePlayerCount() < this.minPlayersToStart) {
            this.round.setWaiting();
            this.addLog('Round paused: waiting for at least 2 players.');
        }

        const winner = this.getLastActivePlayer();
        if (winner) {
            this.round.setGameOver(winner.id);
            this.addLog(`${winner.name} wins (last remaining player).`);
        }

        this.beginGameIfReady();
    }

    buildStateForPlayer(player) {
        const currentTurnPlayer = this.getCurrentTurnPlayer();
        const lastBidPlayer = this.round.lastBid ? this.findPlayerById(this.round.lastBid.playerId) : null;

        return {
            type: 'state',
            roomId: this.roomId,
            phase: this.round.phase,
            roundNumber: this.round.roundNumber,
            palificoRound: this.round.palificoRound,
            palificoFace: this.round.palificoFace,
            players: this.players.map(item => ({
                id: item.id,
                name: item.name,
                diceCount: item.diceCount,
                isSpectator: Boolean(item.isSpectator),
                isBot: Boolean(item.isBot),
                isDisconnected: Boolean(item.isDisconnected),
                isEliminated: !item.isSpectator && item.diceCount <= 0
            })),
            currentTurnPlayerId: currentTurnPlayer ? currentTurnPlayer.id : null,
            lastBid: this.round.lastBid
                ? {
                      quantity: this.round.lastBid.quantity,
                      face: this.round.lastBid.face,
                      playerId: this.round.lastBid.playerId,
                      playerName: lastBidPlayer ? lastBidPlayer.name : 'Unknown'
                  }
                : null,
            yourDice: [...player.currentDice],
            actionLog: this.actionLog,
            lastResolution: this.round.lastResolution,
            winnerPlayerId: this.round.winnerPlayerId
        };
    }

    handleBid(player, bid) {
        const playerIndex = this.players.findIndex(item => item.id === player.id);

        if (this.round.phase !== 'bidding') {
            return { ok: false, error: 'Round is not in bidding phase.' };
        }

        if (!this.isActivePlayer(player)) {
            return { ok: false, error: 'Eliminated players cannot bid.' };
        }

        if (this.getActivePlayerCount() < this.minPlayersToStart) {
            return { ok: false, error: 'At least 2 players are required.' };
        }

        if (this.round.turnIndex !== playerIndex) {
            return { ok: false, error: 'Not your turn.' };
        }

        if (!this.round.lastBid) {
            if (!RuleValidator.isValidFirstBid(this.players, bid, this.round.palificoRound)) {
                return {
                    ok: false,
                    error: this.round.palificoRound
                        ? 'Invalid opening bid for Palifico round.'
                        : 'Invalid opening bid. First bid cannot be Pacos outside Palifico.'
                };
            }

            this.round.lastBid = bid;
            if (this.round.palificoRound) {
                this.round.palificoFace = bid.face;
            }
        } else if (!RuleValidator.isValidRaisedBid(this.players, this.round.lastBid, bid, this.round.palificoRound, this.round.palificoFace)) {
            return { ok: false, error: 'Bid must legally outbid the previous bid.' };
        } else {
            this.round.lastBid = bid;
        }

        this.addLog(`${player.name} bids ${bid.quantity} x ${bid.face}.`);
        this.round.turnIndex = this.nextActiveIndex(this.round.turnIndex);

        return { ok: true };
    }

    isMatchingDieForResolution(dieValue, bidFace, palificoRound) {
        if (palificoRound) {
            return dieValue === bidFace;
        }

        if (bidFace === 1) {
            return dieValue === 1;
        }

        return dieValue === bidFace || dieValue === 1;
    }

    buildRevealedDiceForResolution(bid, palificoRound) {
        return this.players.map(player => {
            const dice = [...player.currentDice];
            const matchingMask = dice.map(value => this.isMatchingDieForResolution(value, bid.face, palificoRound));

            return {
                playerId: player.id,
                playerName: player.name,
                dice,
                matchingMask
            };
        });
    }

    resolveAfterDudo(doubterIndex) {
        const doubter = this.players[doubterIndex];
        const bidder = this.findPlayerById(this.round.lastBid.playerId);

        if (!bidder) {
            this.addLog('Round reset due to missing bidder.');
            this.startRound(0, false);
            return;
        }

        const revealedDice = this.buildRevealedDiceForResolution(this.round.lastBid, this.round.palificoRound);
        const actualCount = revealedDice.reduce(
            (sum, playerDice) => sum + playerDice.matchingMask.filter(Boolean).length,
            0
        );
        const bidWasCorrect = actualCount >= this.round.lastBid.quantity;
        const loserId = bidWasCorrect ? doubter.id : bidder.id;
        const loserIndexBeforePenalty = this.players.findIndex(player => player.id === loserId);
        const loser = this.players[loserIndexBeforePenalty];

        loser.diceCount -= 1;

        this.round.lastResolution = {
            type: 'dudo',
            eventId: ++this.resolutionEventId,
            palificoRound: Boolean(this.round.palificoRound),
            doubterPlayerId: doubter.id,
            doubterName: doubter.name,
            bidderPlayerId: bidder.id,
            bidderName: bidder.name,
            bid: {
                quantity: this.round.lastBid.quantity,
                face: this.round.lastBid.face
            },
            actualCount,
            bidWasCorrect,
            loserPlayerId: loser.id,
            loserName: loser.name,
            loserRemainingDice: Math.max(loser.diceCount, 0),
            revealedDice
        };

        this.addLog(`${doubter.name} calls Dudo on ${bidder.name}'s bid ${this.round.lastBid.quantity} x ${this.round.lastBid.face}.`);

        if (bidWasCorrect) {
            this.addLog(`Dudo failed (${actualCount} matching). ${doubter.name} loses a die.`);
        } else {
            this.addLog(`Dudo successful (${actualCount} matching). ${bidder.name} loses a die.`);
        }

        let nextStarterIndex;
        let palificoNextRound = false;

        if (loser.diceCount <= 0) {
            loser.currentDice = [];
            this.addLog(`${loser.name} is eliminated.`);

            const winner = this.getLastActivePlayer();
            if (winner) {
                this.round.setGameOver(winner.id);
                this.addLog(`${winner.name} wins the game.`);
                return;
            }

            nextStarterIndex = this.nextActiveIndex(loserIndexBeforePenalty);
        } else {
            nextStarterIndex = this.players.findIndex(player => player.id === loser.id);
            palificoNextRound = loser.diceCount === 1;
        }

        this.startRound(nextStarterIndex, palificoNextRound);
    }

    handleDudo(player) {
        const playerIndex = this.players.findIndex(item => item.id === player.id);

        if (this.round.phase !== 'bidding') {
            return { ok: false, error: 'Dudo is only available during bidding.' };
        }

        if (!this.isActivePlayer(player)) {
            return { ok: false, error: 'Eliminated players cannot call Dudo.' };
        }

        if (!this.round.lastBid) {
            return { ok: false, error: 'Cannot call Dudo before any bid.' };
        }

        if (this.round.turnIndex !== playerIndex) {
            return { ok: false, error: 'Not your turn.' };
        }

        this.resolveAfterDudo(playerIndex);
        return { ok: true };
    }

    resolveAfterCalza(callerIndex) {
        const caller = this.players[callerIndex];
        const bidder = this.findPlayerById(this.round.lastBid.playerId);

        if (!bidder) {
            this.addLog('Round reset due to missing bidder.');
            this.startRound(0, false);
            return;
        }

        const revealedDice = this.buildRevealedDiceForResolution(this.round.lastBid, this.round.palificoRound);
        const actualCount = revealedDice.reduce(
            (sum, playerDice) => sum + playerDice.matchingMask.filter(Boolean).length,
            0
        );
        const bidIsExact = actualCount === this.round.lastBid.quantity;

        const callerDiceBefore = caller.diceCount;
        if (bidIsExact) {
            caller.diceCount = Math.min(this.startingDicePerPlayer, caller.diceCount + 1);
        } else {
            caller.diceCount -= 1;
        }

        this.round.lastResolution = {
            type: 'calza',
            eventId: ++this.resolutionEventId,
            palificoRound: Boolean(this.round.palificoRound),
            callerPlayerId: caller.id,
            callerName: caller.name,
            bidderPlayerId: bidder.id,
            bidderName: bidder.name,
            bid: {
                quantity: this.round.lastBid.quantity,
                face: this.round.lastBid.face
            },
            actualCount,
            bidIsExact,
            callerDiceBefore,
            callerDiceAfter: Math.max(caller.diceCount, 0),
            revealedDice
        };

        this.addLog(`${caller.name} calls Calza on ${bidder.name}'s bid ${this.round.lastBid.quantity} x ${this.round.lastBid.face}.`);

        if (bidIsExact) {
            this.addLog(`Calza successful: exact count (${actualCount}). ${caller.name} gains a die.`);
        } else {
            this.addLog(`Calza failed: count is ${actualCount}. ${caller.name} loses a die.`);
        }

        let nextStarterIndex;
        let palificoNextRound = false;

        if (caller.diceCount <= 0) {
            const removalIndex = this.players.findIndex(player => player.id === caller.id);
            caller.currentDice = [];
            this.addLog(`${caller.name} is eliminated.`);

            const winner = this.getLastActivePlayer();
            if (winner) {
                this.round.setGameOver(winner.id);
                this.addLog(`${winner.name} wins the game.`);
                return;
            }

            nextStarterIndex = this.nextActiveIndex(removalIndex);
        } else {
            nextStarterIndex = this.players.findIndex(player => player.id === caller.id);
            palificoNextRound = !bidIsExact && callerDiceBefore === 2 && caller.diceCount === 1;
        }

        this.startRound(nextStarterIndex, palificoNextRound);
    }

    handleCalza(player) {
        const playerIndex = this.players.findIndex(item => item.id === player.id);

        if (this.round.phase !== 'bidding') {
            return { ok: false, error: 'Calza is only available during bidding.' };
        }

        if (!this.round.lastBid) {
            return { ok: false, error: 'Cannot call Calza before any bid.' };
        }

        if (playerIndex < 0) {
            return { ok: false, error: 'Player not found in room.' };
        }

        if (!this.isActivePlayer(player)) {
            return { ok: false, error: 'Eliminated players cannot call Calza.' };
        }

        if (this.round.lastBid.playerId === player.id) {
            return { ok: false, error: 'You cannot call Calza on your own bid.' };
        }

        if (this.round.palificoRound) {
            return { ok: false, error: 'Calza is not allowed in Palifico round.' };
        }

        if (this.getActivePlayerCount() <= 2) {
            return { ok: false, error: 'Calza is not allowed with only two players left.' };
        }

        this.resolveAfterCalza(playerIndex);
        return { ok: true };
    }
}

module.exports = PerudoGame;
