# Binge Planner

CS318 Assignment 3. Search TV shows with the TVmaze API, choose seasons, and see how long they take to watch and how much to watch per day. Includes a Canvas bar chart and a text version of it.

## Run
Open `index.html`, or serve the folder: `python3 -m http.server 8000` then visit http://localhost:8000
(internet needed for TVmaze and the Bootstrap CDN).

Demo a failure + retry: add `?simulate=search` or `?simulate=episodes` to the URL.

## Files
- `index.html` – markup
- `css/styles.css` – custom styles on top of Bootstrap 5.3.3
- `js/app.js` – API requests, state, plan calculation, Canvas chart

## Credits
TV data and images from [TVmaze](https://www.tvmaze.com/) (CC BY-SA 4.0, https://www.tvmaze.com/api). Bootstrap 5.3.3 (MIT).
