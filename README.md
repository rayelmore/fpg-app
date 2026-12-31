# FPG App

Florida Players Group's scoring and game-day app, at fpg.powerflightgolf.com.
*Good Golf, Good Friends, Good Times*

- `index.html` + `app.js`: the app (GitHub Pages, Firebase sign-in and Firestore)
- `pairing.js`: auto-pair and the pairing rules (saved in Firestore at `settings/pairing`)
- `firestore.rules`: database security rules. This copy is the master; paste it into Firebase → Firestore Database → Rules.
- `courses.json`: FPG's 8 regular courses and 27 tees (rating, slope, par, hole pars and difficulty) from GHIN, Dec 14 2026

Member details and payment handles are never stored in this repository. They live in Firestore only.
