# Live Esports Scores

A website for following esports as it happens, with two parts: live scoring and a multi-stream viewer.

## Live scores

Live scores and box scores for **Dota 2**, **CS2** and **Valorant**.

- **Match list.** Each game has its own page of matches, grouped into live now, starting soon, later and finished, with the tournament name, the series score and the score of each map. Filter by tournament or search by team.
- **Box scores.** Open any match to see player stats for the whole series, all maps combined, or each map on its own. CS2 shows kills with headshots, deaths, assists, damage, first bloods and AWP kills. Valorant shows the same with Operator kills, plus agents and credits. The round-by-round score and round timer update as the match goes on.
- **Share a box score.** Copy or save an image of any box score, laid out to read clearly in a screenshot.
- **Sound alerts.** Optional sounds when a round or a map ends, only while you have that match open.
- **Night mode** for the whole site.

Match data comes from GRID. Live data runs a few minutes behind the broadcast.

## Multi-stream

A page for watching several streams at once. Add Twitch, Kick and YouTube streams side by side on the same page by pasting a link or a channel name. Remove streams or drag them to reorder, and choose from several arrangements, or let **Auto** pick the one that makes the pictures biggest. Streams play in each platform's own official player.

## Layout

```
site/    the website (static pages)
worker/  the small server that talks to the data providers
```
