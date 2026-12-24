# Home game poker

A private Texas Hold'em tournament table for 2 to 9 players, played in a web browser. Play chips only.

## Run it

You need Node.js 18 or later. There is nothing else to install.

    npm start

Open http://localhost:3000. By default only your own computer can connect.

## How a game works

1. One person enters a nickname, chooses **Create a new game**, and becomes the host.
2. The host shares the invite link or room code. Friends enter a nickname and join.
3. The host checks the settings and starts the game. Seats are drawn at random.
4. The last player with chips wins. The host can then choose **Play again**.

If someone disconnects, their hands are folded and they still pay blinds until they return.
If someone runs out of time, they check or fold. After two missed turns in a row they sit out until they press **I'm back**.
If everyone is away or disconnected, the game and the blind clock pause until someone returns.
**Move seat** copies a private link that opens your seat on another device. Don't share it.

## Throwing things

Tap a player to throw something at them or applaud, with an optional note of up to 40 characters.
Each player can throw once every 5 seconds and can hide throws on their own screen.
The host can turn throwing off for everyone. Notes are not stored.

## Host it

Run it on any service that supports a long-running Node.js process:

- Start command: `npm start`
- Environment variable: `HOST=0.0.0.0` (most services set `PORT` for you)
- Run exactly one instance, with HTTPS on
- Health check path: `/health`

Games are held in memory, so restarting the server ends any game in progress.
Choose a plan that does not restart or sleep during play.

## Files

- `engine.js`: the poker rules, blinds, rebuys and side pots
- `server.js`: rooms, seats and live updates
- `index.html`: everything players see
- `test.js`: run with `npm test`
