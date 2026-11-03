# NFL Power Rankings

A no-build web app that pulls NFL game results from ESPN's public scoreboard feed and ranks all 32 teams.

## Run it

```powershell
powershell -ExecutionPolicy Bypass -File serve.ps1
```

Then open http://localhost:8080. (`serve.ps1` is a tiny static file server; any static server works.)

## Views

- **Power Rankings**: rank by schedule-adjusted power rating, Elo, or record, with week-over-week movement.
- **Standings**: division tables plus a "if the season ended today" playoff picture (simplified tiebreakers).
- **Scores**: every game by week, including live games.
- **Team detail**: click any team for its game log, rating and Elo after each game.

The "How it works" tab in the app explains the rating math. All of it lives in `app.js`
(`computePower`, `computeElo`, `computeRecords`); tuning constants are at the top of the file.

Finished weeks are cached in the browser's localStorage, so refreshes only re-download the current week.
