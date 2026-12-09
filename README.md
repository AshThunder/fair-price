# Fair Price

A fair price check for anything, anywhere. Pick your country, type what you are buying, where, and the price you were quoted (or snap the price tag). Fair Price returns the usual range in your own currency, a verdict (fair, too high, suspiciously low, or not sure yet), short reasons, and a haggling tip. Confirmed payments feed back into the price book, so later checks nearby get measurably better.

Live at https://fairprice-global.vercel.app and on Telegram as [@FairpriceSERV_bot](https://t.me/FairpriceSERV_bot).

Built for SERV Hackathon 02, Reppo track.

## How it works

Three parts, each with one job:

1. **Fair Price engine (our code)** computes the usual range from cited public prices for the country, region or city, plus payments people nearby confirmed. It decides the verdict. It never mixes currencies.
2. **SERV Reasoning (OpenServ)** reads the quote against that range and the local data, explains the verdict in plain words, and writes the haggling tip. With no local data it gives a rough guess, shown as "Not sure yet, be the first to confirm".
3. **Reppo Eval Router** independently scores each confirmed check. The score feeds back into trust: a high score raises how much that confirmation counts, a low score or a rejection cuts it. Every live score, what it changed, and the trust rule are public on [`/reppo`](https://fairprice-global.vercel.app/reppo); accuracy is on `/metrics`.

```mermaid
flowchart LR
  U[Quote: item, place, price in local currency] --> E[Fair Price engine: usual range and verdict]
  E --> S[SERV Reasoning: explanation and haggling tip]
  S --> V[Verdict card]
  V -->|you confirm what you paid| C[Confirmation, anti-gaming gate]
  C --> R[Reppo Eval Router: independent score]
  R -->|trust up or down| T[Confirmation trust]
  T --> E
  R --> M[/metrics/]
```

Plain-text version:

```
 quote (item, place, price, currency)
        |
        v
 [Fair Price engine] -- range + verdict --> [SERV Reasoning] -- why + tip --> verdict card
        ^                                                                       |
        |                                                          you confirm what you paid
        |                                                                       v
 [trust per confirmation] <-- score 85+ boosts, <60 or reject cuts -- [Reppo Eval Router]
                                                                                |
                                                                            /metrics
```

## Reasoning graphs

The check and the payment loop are two graphs. Each step is a node with a zod input schema and a zod output schema. A local runner (`LocalGraphExecutor`) runs them in order, checks every edge, and writes an execution log. When `OPENSERV_API_KEY` or `SERV_API_KEY` is set, live checks use `ServExecutor`, which calls the hosted graphs on `POST /v1/responses`. Demo mode stays on the local runner. If SERV errors or times out, the local graph answers and the log is marked fallback.

```mermaid
flowchart TD
  subgraph G1[Graph 1 price-check]
    V[validate quote and currency<br/>script] --> R[weighted-median range<br/>script]
    R --> D{assign_verdict<br/>SERV JEV decision}
    D -->|fair| E[explainer<br/>GPT-6-Luna]
    D -->|too_high| E
    D -->|suspiciously_low| E
    D -->|not_sure_yet| E
    E --> T[tipster and quality<br/>GPT-5.4 Nano]
  end
  subgraph G2[Graph 2 trust-loop]
    P[confirmed payment] --> G[anti-gaming gate<br/>script]
    G --> S[scorer<br/>GPT-5.4 Nano]
    S --> U[trust update<br/>script]
  end
  T --> Card[Verdict card]
  Card --> P
  U -->|confirmation weight| R
```

| Node | Graph | Kind | Model | Why that size |
| --- | --- | --- | --- | --- |
| validate | price-check | script | — | A quote and a currency are a gate, not a judgment |
| range | price-check | script | — | The weighted median is already deterministic engine code |
| assign_verdict | price-check | decision | SERV JEV decision model | Four outcomes. The hosted graph decides; local rules answer only if SERV is down |
| explainer | price-check | agent | GPT-6-Luna | Plain-words explanation and a price-tag reading |
| tipster | price-check | agent | GPT-5.4 Nano | One haggling sentence and a quality check |
| anti-gaming | trust-loop | script | — | Duplicate window and outlier rules stay in code |
| scorer | trust-loop | agent | GPT-5.4 Nano | Scores the confirmation inside the hosted trust graph |
| trust-update | trust-loop | script | — | Writes the weight graph 1 reads on the next range |

**What the hosted price-check graph sees.** Comparables are every price the engine used for that item and place, with the engine's own weights (official prices decay with age from 1.0; confirmed payments carry their trust, 0.1 to 1.2), plus official prices and accepted confirmations from wider areas in the same country at half weight. The graph needs 3 or more comparables to call a verdict; below that it answers "not sure yet", and the card then keeps the prices found and says how many there were. The browser-read price-tag text is sent as priceTagPhotoText (optional field on POST /api/check, 500 characters). SERV returns one token total per run, so /metrics shows the graph's design (steps and models) beside the real response id, tokens and cost. Cost is SERV's own figure when it sends one, otherwise an estimate: tokens times GPT-5.4 Nano's rate ($0.20 in, $1.25 out per million), which is an upper bound because GPT-6-Luna costs less ($0.13, $0.65). A confirmed payment still goes to Reppo after the hosted trust graph accepts it; the Reppo score and trust change arrive through the existing sync.

Hosted graph ids default to `gr_7b823db3542c8bb5` (price check) and `gr_aa29224be772b677` (trust loop). Override them with `SERV_GRAPH_PRICE_CHECK` and `SERV_GRAPH_TRUST_LOOP`. `ServExecutor` posts the input JSON to `https://inference-api.openserv.ai/v1/responses` with `stream: false`. Demo mode does not call SERV. A SERV error or a timeout (15 seconds) runs the local graph, marks the log `fallback`, and still returns a verdict. Recent logs, with executor, response id, per-step duration and cost, are on `/metrics` and `/reppo`.

`FAIRPRICE_GRAPH_EXECUTOR=local` forces the in-process runner even when a key is set. Unit tests do that. The local explainer and tipster, used only on that fallback path's plain-text branch, still know `FAIRPRICE_EXPLAINER_MODEL` and `FAIRPRICE_TIPSTER_MODEL`.

Details:

- **Engine.** Weighted-median range from dated public anchors plus accepted confirmations, all in one currency. Fallback stays inside the country: city, then region, then the whole country, then "not sure yet". 15% fair band, outlier quarantine, a 24-hour same-device duplicate window, and device trust that grows with accepted confirmations and drops with quarantined ones.
- **SERV graphs** (`POST /v1/responses` on `inference-api.openserv.ai`). A live check sends the item, quote, currency, country, optional price-tag text, and comparables to the price-check graph. The graph returns the four-way verdict, range, median, explanation, and tip. A confirmed payment sends the trust-loop graph, which returns whether it was accepted, a score, and the trust before and after. If SERV is down, the local graph answers from the weighted median and the rule verdict.
- **Reppo Eval Router** (`https://eval.reppo.xyz/api/v1/agents/evals`). When someone confirms what they paid on a live check, the evidence pack, the verdict, and the paid amount go to Reppo as one `claim` eval. Status refreshes when the check is read, when `/reppo` or `/metrics` loads, and from a daily Vercel cron (`/api/cron/reppo-sync`), so no eval is left unread on serverless. Reading a result costs no credits. Latency is Reppo's own queue-to-result time. On completion, a score of 85 or more multiplies that confirmation's trust by 1.15 (capped at 1.2); a rejection or a score under 60 halves it (floor 0.05). Each eval is applied once and recorded as boosted, unchanged, or reduced, with the confirmation's exact weight before and after, Reppo's rubric scores and evaluator agreement.
- **Anything, anywhere.** Every ISO country and currency is supported, with `Intl.NumberFormat` money formatting and local units (pounds and US gallons in the US, kilograms and litres elsewhere). Items and places are free text: a new item or town gets its own key, starts as "not sure yet", and builds a range from confirmations.
- **Photo reader** runs in the browser with tesseract.js after a greyscale and contrast pass. Photos are never uploaded. It reads currency marks such as ₦, $, £, €, ₹, KSh and R$, skips pack sizes such as 75cl, and always asks you to check the number.
- **Telegram bot** uses buttons, not slash commands: Check a price, Price board, Reppo scores, How it works, Change country, and Accuracy. After I paid this, Refresh score shows Reppo's score, decision, route, evaluator agreement and what it changed. It asks for your country once (or reads it from your Telegram language when it has a region), then guides you through the item, unit, place and price. The verdict has I paid this, Looks fair and Looks off. How it works, the board and Accuracy include a short summary and a link to the web page. Slash commands still work as hidden fallbacks; the bot menu only lists `/start`.
- **Abuse limits**: 30 checks and 20 confirmations per 10 minutes per IP and device, per instance.

## Where Reppo works

Reppo is the independent judge in Fair Price. It acts at one point, and it is visible in four places.

**Where it acts.** When a buyer confirms what they paid on a live check (Demo off), and that price passes the duplicate and outlier checks, Fair Price sends one `claim` eval to Reppo's Eval Router: the item, place, currency, dated evidence with sources, the engine's range and verdict, SERV's reasons and tip, and the amount paid. No names, phone numbers, photos, device ids or exact locations. Reppo's evaluator panel scores it for accuracy, evidence and precision.

**What it changes.** The score sets the weight of that confirmation in the weighted median the engine uses for every later check of the same item and place:

| Reppo result | Effect on the confirmation |
| --- | --- |
| Score 85 or more | counts 15% more (x1.15, capped at 1.2) |
| Accepted, 60 to 84 | keeps its normal weight |
| Not accepted, or under 60 | counts half (x0.5, floor 0.05) |

**Where you see it.**

- On the verdict card after I paid this: a step-by-step "Reppo is judging this check" card, then a Reppo verified card with the score sticker, decision, route, evaluator agreement, the rubric bars, what it changed and the weight before and after.
- [`/reppo`](https://fairprice-global.vercel.app/reppo): every live eval with item, place, quote, what the buyer paid, score, decision, effect and eval id; totals, average and best score, credits spent, and a score chart against the 60 and 85 lines.
- Telegram: the Reppo scores button and the score message after Refresh score.
- The home page line and Reppo strip, and the How it works page.

**Live evals on production** (as of 18 Nov 2026, all `claim` evals at 440 credits; latency is Reppo's queue-to-result time):

| Eval id | Check | Ada said | Buyer paid | Reppo | Effect |
| --- | --- | --- | --- | --- | --- |
| `cmwlmcxv1000008l5xrerohdo` | Fresh tomatoes, Kano, Nigeria, quoted ₦1,250 | Fair | ₦1,250 | 75, accepted, high agreement, 103 s | weight kept |
| `cmweqj8od000008kw2cot90jq` | Men's haircut, Washington DC, US, quoted $5 | Not sure yet | $5 | 56, not accepted, 81 s | halved |
| `cmwedq3wk000008l9wwh46lls` | Eggs, Tamil Nadu, India, quoted ₹96 | Not sure yet | ₹96 | 71, accepted, 32 s | weight kept |
| `cmwecwbyz000108jvwsf0grkn` | Petrol, Dogbo, Benin, quoted 1,500 XOF | Not sure yet | 1,500 XOF | 54, not accepted, 82 s | halved |
| `cmwe0b23v000007l2bhrl2tvm` | Phone screen repair, Abuja, Nigeria, quoted ₦25,000 | Not sure yet | ₦10,000 | 76, accepted, high agreement, 74 s | weight kept |
| `cmwdvplvr000008joudgrwamp` | Fresh tomatoes, Kano, Nigeria, quoted ₦1,400 | Too high | ₦1,400 | 69, not accepted, 57 s | halved |
| `cmwduf0ex000108iacwyug7j9` | Petrol, California, US, quoted $12 a gallon | Too high | $3 | 92, accepted, 91 s | counts 15% more |
| `cmwdubc8l000008iaslqp1936` | Eggs, US, quoted $4.50 a dozen | Too high | $2 | 71, accepted, 58 s | weight kept |

8 evals in 4 countries: 5 accepted, 3 not accepted, average 70.5, median 71, best 92, 3,520 credits. The best score went to a check where Ada called a $12 gallon of petrol too high and the buyer then paid $3: Reppo rewarded a correct warning. Reppo is strict: checks with no local data ("not sure yet") or a thin evidence trail score lower, and those confirmations count less, which is the point.

Fixed on 18 Nov: three of these evals (92, 76 and 71) had finished at Reppo but were never read back, because results were only fetched when someone reopened the check. The feed sync and daily cron now read every unfinished eval, so their scores and trust effects are applied.

## Countries with starter data

| Country | Currency | Starter figures (cited in `data/seed.json`) |
| --- | --- | --- |
| Nigeria | NGN | NBS Selected Food, PMS, Transport Fare and LPG price watches (national, zone and state averages) |
| United States | USD | BLS Average Price Data, September 2026 (gasoline, eggs, bread, milk, tomatoes, chicken) |
| United Kingdom | GBP | RAC Fuel Watch, findpetrol regional index, ONS shopping prices (September 2026) |
| India | INR | City petrol prices (IOCL, 12 Nov 2026) and 14.2 kg LPG for six metros |
| Kenya | KES | KNBS October 2026 average prices and EPRA city pump maximums |
| Brazil | BRL | ANP October 2026 monthly and week-43 capital-city petrol, GLP P-13 |

Every other country works with free-text items and confirmations, and SERV's rough guess until local prices arrive. Starter figures are national, regional or city averages, not live stall or pump prices.

## Local run

Keys live in a `chmod 600` `.env` (gitignored). Copy `.env.example` and fill in what you have.

```bash
cd fair-price
npm install
npm test
npm run dev
```

Then open http://127.0.0.1:5173. The Vite dev server proxies `/api` to the API on http://127.0.0.1:3001.

- Production-style serve after a build: `npm run build && npm start` (API and app on http://127.0.0.1:3001)
- Telegram long-poll (no public webhook needed): with the API running, `npm run dev:bot`, then open [@FairpriceSERV_bot](https://t.me/FairpriceSERV_bot) and tap Start

Demo mode (header switch, or `?demo=1`) uses seeded data and saved Reppo evals. It never calls SERV or Reppo and never mixes with live data. Add `?country=KE` (any ISO code) to open in a given country; otherwise the app guesses from your time zone and browser language, and remembers your pick.

## Environment

| Variable | Purpose |
| --- | --- |
| `OPENSERV_API_KEY` or `SERV_API_KEY` | SERV Reasoning. With a key, live checks call the hosted graphs. Without it the local graph runs and the UI says the judgment service is off. |
| `SERV_GRAPH_PRICE_CHECK` | Hosted price-check graph id. Default `gr_7b823db3542c8bb5`. |
| `SERV_GRAPH_TRUST_LOOP` | Hosted trust-loop graph id. Default `gr_aa29224be772b677`. |
| `SERV_GRAPH_TIMEOUT_MS` | Hosted graph timeout before the local fallback (default 15000). |
| `FAIRPRICE_GRAPH_EXECUTOR` | `local` keeps the in-process runner. `serv` selects ServExecutor. Unset uses ServExecutor when a SERV key is present. |
| `REPPO_API_KEY` | Reppo Eval Router. Without it confirmations are still saved, just not scored. |
| `REPPO_DAILY_EVAL_CAP` | Rolling 24-hour cap on live evals (default 10, about 440 credits each). |
| `FAIRPRICE_TELEGRAM_BOT_TOKEN` | Telegram bot. |
| `TELEGRAM_WEBHOOK_SECRET` | If set, `/api/telegram` requires the matching `X-Telegram-Bot-Api-Secret-Token` header. |
| `DATABASE_URL` or `POSTGRES_URL` | Postgres connection string. Takes priority over PGlite. Pooler URLs work (prepared statements are off). |
| `PGLITE_DIR` | Local PGlite directory (default `data/.pglite`, gitignored). |
| `FAIRPRICE_STORE=memory` | Force an in-memory PGlite store (tests use this). |
| `SERV_TIMEOUT_MS` | SERV request timeout (default 30000). |

## Database

All runtime state lives in SQL: checks (`verdicts`), confirmed prices (`observations`), feedback, 24-hour device duplicate keys (`device_keys`), device trust counters (`devices`), Reppo eval records (`reppo_evals`), and Telegram chat sessions (`tg_sessions`).

- **Postgres** when `DATABASE_URL` or `POSTGRES_URL` is set (any hosted Postgres, for example Neon or Supabase). Nothing is provisioned by this repo.
- **PGlite** (embedded Postgres in WebAssembly) otherwise, stored in `data/.pglite`. On Vercel without a database URL it falls back to memory, and `/api/health` reports `durable: false`.
- **Migrations** are append-only entries in `server/db/migrations.ts`, applied on first connection and recorded in `schema_migrations`. Never edit an applied migration; add a new one. `002_global_currency` renames the naira columns to `quote`, `price` and `paid`, adds `currency` and `country` (existing rows default to NGN and NG), adds item names, units and verdict links to observations, and adds `trust_effect` to Reppo evals. `003_reppo_detail` adds Reppo's evaluator agreement, rubric scores and the confirmation's weight before and after each score. `004_graph_runs` stores recent price-check and trust-loop execution logs.
- The duplicate check is a single atomic `INSERT … ON CONFLICT … WHERE` so two fast confirmations from one device cannot both count.
- `npm run db:inspect` prints row counts and the latest evals (stop the server first when using PGlite, which is single-process).

## Benchmark

`data/benchmark.json` has 116 price cases in six countries, each tied to a cited source. A case is labelled fair when the quote is within 15% of the cited reference. Cases are split by a hash of their ID into dev (33) and a held-out test split (83); engine settings were not tuned on either split. Rebuild with `npm run bench`.

Cases are either **control** (the reference is the same figure the seed holds, so they test only the range maths and fallback) or **cross-source** (the reference comes from a different publication, a fresher report, or a town with no seed figure).

"After feedback" replays a simulated confirmation stream (seeded, with scatter, a small upward bias, 30% wild outliers, and 30% duplicates) through the same anti-gaming gate the app uses.

| Split | Seed only | After feedback |
| --- | --- | --- |
| Test (83) | 65.1% (54/83) | 89.2% (74/83) |
| Dev (33) | 60.6% (20/33) | 87.9% (29/33) |
| All (116) | 63.8% (74/116) | 88.8% (103/116) |

Per country (all cases):

| Country | Cases | Control / cross-source | Seed only | After feedback |
| --- | --- | --- | --- | --- |
| Nigeria (NGN) | 73 | 28 / 45 | 49.3% | 83.6% |
| United Kingdom (GBP) | 11 | 8 / 3 | 100% | 100% |
| United States (USD) | 7 | 7 / 0 | 100% | 100% |
| Kenya (KES) | 9 | 3 / 6 | 100% | 100% |
| India (INR) | 9 | 4 / 5 | 44.4% | 88.9% |
| Brazil (BRL) | 7 | 4 / 3 | 100% | 100% |

Honest limits: Nigeria's 73 cases and numbers are unchanged from the Nigeria-only version. Outside Nigeria most cases are controls or close anchors (for example Kenyan towns whose EPRA maximum sits within 1 to 6 percent of the national average), so those 100% scores are a sanity check, not proof. India shows the real gap: towns with no seed figure start at "not sure yet" until confirmations arrive. The simulated confirmations are drawn around the same references used for the labels, so the after-feedback number shows the loop works, not real-world accuracy. The benchmark measures the engine; SERV's wording is not scored here. Reppo scores live checks separately.

## Checks you can run

- `npm test`: engine, API, database, benchmark, SERV client, OCR parser, graph runner, and Telegram handler tests (in-memory store, no keys)
- `npm run graphs:e2e`: local graph 1 checks in several currencies, one price-tag photo, all four verdicts, and a simulated graph 2 payment (no SERV or Reppo credits). Writes `reports/graphs-e2e.json`
- `npm run graphs:capture`: dev-only screen recording of a check and the execution log (needs a built app and Chrome)
- `npm run e2e:live`: one live check through SERV, one paid confirmation to Reppo (spends one eval), polls it, and writes `reports/e2e-live.json`
- `npm run e2e:telegram`: `getMe` on the bot token, then synthetic updates through the webhook route with a captured sender (nobody is messaged)
- `npm run telegram:transcript`: runs the real handler on a synthetic conversation and writes `reports/telegram-transcript.json` for the demo video
- `npm run telegram:configure`: sets the bot menu, descriptions and webhook `allowed_updates` (prints no secrets)
- `npm run ocr:check`: runs the in-browser photo reader in headless Chrome on the tag photos in `tests/fixtures`
- `npm run shots`: refreshes `shots/` in demo mode, at 390 and 360 px phone widths and 1440 and 1280 px desktop widths

## Seed data

`data/seed.json` holds small, attributed transcriptions of published figures, each with its source URL and period: Nigeria's National Bureau of Statistics price watches, US BLS average prices, UK ONS shopping prices, RAC and findpetrol fuel figures, KNBS and EPRA in Kenya, ANP in Brazil, and dated city fuel and LPG prices in India. NBS terms (https://www.nigerianstat.gov.ng/page/terms) do not allow redistributing the raw workbooks; those files are not in this repository. Figures are averages, not live stall or pump prices, and are labelled that way in the product.

## Deploy notes

Production runs on Vercel (project `fair-price`, functions in `iad1`) with a free Neon Postgres database from the Vercel Marketplace, which sets `DATABASE_URL` and `POSTGRES_URL`. Vite builds the app to `dist/public`; `api/index.ts` serves `/api/*`; `vercel.json` has the SPA fallback. Migrations run on the first database connection; `npm run db:migrate` applies them by hand.

The production domain is `fairprice-global.vercel.app`; the earlier `fairprice-ng.vercel.app` permanently redirects (308) to it. The Telegram bot uses a webhook at `https://fairprice-global.vercel.app/api/telegram` with `TELEGRAM_WEBHOOK_SECRET`. While the webhook is set, `npm run dev:bot` (long-poll) will not receive updates; delete the webhook first if you need local polling.

`npm run smoke:prod` loads the home page, runs demo checks in headless Chrome at 360 and 1440 px, runs one live check without confirming (no Reppo spend), and saves the screenshots.

Do not commit `.env`. Do not put NBS raw files in the repo.
