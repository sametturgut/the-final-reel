# 🎬 The Final Reel — Ultimate Best Picture Survivor (1927–2026)

![The Final Reel — 98 Years of Best Picture Survivor](./og-image.png)

**All 98 Academy Award for Best Picture winners enter (*Wings* to *One Battle After Another*). Only one legend survives.**

Every day at `00:00 UTC`, cinephiles around the world cast a two-part daily ballot:
- **🛡️ Save Shield** — Defend one masterpiece from elimination.
- **✂️ Cut Ballot** — Nominate one winner for the Cutting Room Floor.

At midnight UTC, the surviving film with the highest **`Cuts − Shields`** net score leaves the reel — while the most-protected film earns the **Shield of the Day** spotlight — until only the **Ultimate Winner** remains after 97 rounds.

---

## ✨ Highlights

- **Complete 98-Film Visual Archive (1927–2026):** Official vertical 2:3 theatrical posters, release year, ceremony number, director, total Academy Awards won, and concise editorial commentary.
- **Tug-of-War Elimination Mechanics:** Save Shields directly counter Cut Ballots, sparking real community defenses of cinema classics.
- **The Cutting Room Floor & Decade Survival Standings:** Noir black-and-white archive of eliminated posters plus a live leaderboard tracking which cinema decade (`1920s–2020s`) endures longest.
- **Critics' Log & Theater Pulse:** Optional 120-character `SAVE` and `CUT` mini-reviews with built-in server-side link/spam filtering.
- **Zero-Build Architecture:** Pure semantic HTML5, modern CSS3 (Dark Theater & Light Gallery themes), and vanilla ES Modules — zero `node_modules`, zero bundler overhead.
- **Edge-Cached Serverless Backend:** Cloudflare Pages Functions + D1 SQLite with atomic `db.batch()` `00:00 UTC` round rollover, CGNAT/Wi-Fi-safe privacy-hashed daily voting, and native Cloudflare Edge Cache (`caches.default`) built to scale cleanly to hundreds of thousands of daily visitors.

---

## 🗂️ Architecture

```text
├── index.html                  # App shell, Screening Room & Envelope Reveal modals
├── styles.css                  # Dual-theme Dolby Theatre Obsidian / Gallery Ivory CSS
├── app.js                      # Client state, live API sync & UTC midnight countdown
├── data/oscars.js              # All 98 Best Picture winners (1927–2026)
├── posters/                    # 98 vertical 2:3 theatrical movie posters
├── functions/
│   ├── _middleware.js          # Auto-resolves absolute og:image URLs for X/Twitter cards
│   └── api/
│       ├── _shared.js          # Canonical 98-film whitelist & atomic D1 batch UTC rollover
│       ├── state.js            # GET /api/state (caches.default edge-cached game snapshot)
│       └── ballot.js           # POST /api/ballot (CGNAT-safe privacy-hashed Save/Cut votes)
├── deploy/
│   ├── schema.sql              # Cloudflare D1 SQLite tables & indexes
│   └── wrangler.example.toml   # Optional Wrangler CLI template (leave out to use Dashboard Bindings)
├── og-image.png                # 1200×630 Open Graph social preview banner
├── manifest.webmanifest        # Web app manifest & dark theme color
└── robots.txt                  # Crawler permissions
```

---

## 🚀 Deploy Free on Cloudflare Pages + D1 ($0/month)

1. **Create a D1 Database:** In Cloudflare Dashboard → **Storage & Databases → D1 SQL Database**, create `the-final-reel-db`, open **Console**, and run [`deploy/schema.sql`](./deploy/schema.sql).
2. **Connect to Cloudflare Pages:** Go to **Workers & Pages → Create → Pages → Connect to Git**, select this repository, keep Build Command empty, set Output Directory to `/`, and deploy.
3. **Add Bindings & Secret:** Under your Pages project → **Settings**:
   - **Bindings → Add → D1 Database:** Variable name `DB` → `the-final-reel-db`
   - **Variables and Secrets → Add:** Encrypted secret `BALLOT_SALT` (any random string)
4. **Retry Deployment:** Trigger one redeploy — your live global multiplayer game is online with automatic `00:00 UTC` daily cuts.

---

## 💻 Local Preview (Windows, Zero Dependencies)

```powershell
powershell -ExecutionPolicy Bypass -File .\serve.ps1
```

Then visit `http://localhost:8787`.

---

## 📄 Disclaimer & License

**The Final Reel** is an independent fan-made cinema archive project and is not affiliated with or endorsed by the Academy of Motion Picture Arts and Sciences (AMPAS) or the Oscar® trademark. Movie posters remain the property of their respective studios and are displayed for editorial commentary.

Source code is licensed under the [MIT License](./LICENSE).
