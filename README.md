# NFL Power Rankings

A no-build web app that pulls NFL game results from ESPN's public scoreboard feed and ranks all 32 teams.

Live site: https://cluhh.github.io/NflStats/ (GitHub Pages, rebuilt on every push to `main`).

## Run it

```powershell
powershell -ExecutionPolicy Bypass -File serve.ps1
```

Then open http://localhost:8080. (`serve.ps1` is a tiny static file server; any static server works.)

## Views

- **Power Rankings**: rank by power rating (offense ÷ defense), offense, defense, or record, with week-over-week
  movement.
- **Weekly Strength**: each team's power, offense or defense after every week, as a heatmap.
- **Games**: every game by week. Upcoming games show projected scores and win probabilities; finished games show
  the real score and whether the pre-game prediction was right.
- **Standings**: division tables plus a playoff picture (simplified tiebreakers) that shows either the seeds if the
  season ended today or a projected field with playoff odds from 5,000 simulations of the remaining games.
- **Team detail**: click any team for its game log with opponent strength, predictions, and a projected finish.

The "How it works" tab in the app explains the rating math. All of it lives in `app.js`
(`computePower`, `predictGame`, `winProbability`, `computeRecords`); tuning constants are at the top of the file.

Finished weeks are cached in the browser's localStorage, so refreshes only re-download the current week.
