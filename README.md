# Fair Price

A fair price check for anything, anywhere. Pick your country, type what you are buying, where, and the price you were quoted (or snap the price tag). Fair Price returns a verdict (fair, too high, suspiciously low, or no prices yet), a confidence level (high, medium, low or none), the usual range in your own currency, short reasons, and a haggling tip. Confirmed payments feed back into the price book, so later checks nearby get measurably better.

Live at https://fairprice-global.vercel.app and on Telegram as [@FairpriceSERV_bot](https://t.me/FairpriceSERV_bot).

Built for SERV Hackathon 02, Reppo track.

## SERV Graph Sharding: the architecture

**SERV is the core.** Every verdict, confidence level, explanation and haggling tip comes from a hosted OpenServ SERV graph. The product is two graphs, each sharded into small nodes. Each node does the one job it is cheapest and most reliable at: plain code (script) for what must be exact, a decision node for the branch, and a small model (agent) for words. The app's own code gathers evidence, calls the graphs, and shows what they answered. It does not compute a verdict when SERV answered.

| Graph | Hosted id | Nodes | What it returns |
| --- | --- | --- | --- |
| Price check | `gr_7b823db3542c8bb5` | validate (script) → range (script) → verdict (decision, SERV JEV decision model) → explainer (agent, GPT-6-Luna) → tipster (agent, GPT-5.4 Nano) | verdict (fair, too_high, suspiciously_low, not_sure_yet), confidence (high, medium, low, none), range, median, explanation, tip |
| Trust loop | `gr_aa29224be772b677` | anti-gaming (script) → scorer (agent, GPT-5.4 Nano) → trust-update (script) | accepted or rejected, score, trust before and after |

```mermaid
flowchart LR
  Q[Quote: item, place, price] --> EV[Evidence gatherer<br/>our code: prices, widened to the country at half weight]
  EV -->|comparables, quote, currency, optional tag text| G1
  subgraph G1[SERV graph 1: price-check]
    V[validate<br/>script] --> R[range<br/>script] --> D{verdict<br/>decision} --> E[explainer<br/>agent] --> T[tipster<br/>agent]
  end
  G1 --> Card[Result card: verdict, confidence, tip, link to the SERV run]
  Card -->|someone else confirms what they paid| G2
  subgraph G2[SERV graph 2: trust-loop]
    A[anti-gaming<br/>script] --> S[scorer<br/>agent] --> U[trust-update<br/>script]
  end
  G2 --> RP[Reppo Eval Router: independent score]
  RP -->|trust up or down| EV
```

**Confidence.** One rule, used by the hosted graph and mirrored by the local fallback:

| Confidence | When | Range |
| --- | --- | --- |
| high | 3 or more comparables whose trust weights add up to 1.5 or more | max(1.5 x MAD, 3% of the middle); when every comparable is the same price (MAD = 0), +/-10% |
| medium | 2 comparables, or 3 or more that carry less weight | at least 12% either side of the middle |
| low | 1 comparable | at least 20% either side of the middle |
| none | no comparables | no verdict: the card says "No prices yet for this item here; be the first to report one" |

If the hosted graph version sends no `confidence` field, the app derives the tier from the comparables it sent, with the same rule. Nothing is guessed: with no prices there is no number on the card.

**Evidence widening happens before SERV, in what we send.** The comparables are every price the engine used for that item and place (official prices decay with age from 1.0; confirmed payments carry their trust, 0.1 to 1.2), then the same item's official prices and accepted confirmations from wider areas of the same country and currency at half weight. When the place and its parents have nothing, the whole country's prices are sent at half weight. The graph decides what to make of them.

**Fallback.** If SERV errors, times out (15 s) or returns something unreadable, the local graph answers from the same evidence and the log and the card say so: "SERV graph was unavailable. This answer is from the local fallback, not from SERV." Demo mode stays on the local graph and says so. Fallback is for outages only.

**Trust loop.** A confirmed payment goes to the SERV trust graph first. `contributorId` is the device that ran the check; `confirmerId` is the device pressing "I paid this". A buyer confirming their own purchase counts even when both ids are the same device, and is scored against the median. The app always sends the required boolean `vouchesForOwnReport`: true only when the confirmation vouches for a price report the same device submitted earlier (the check found no prices, the "Report a price" path, and that device already confirmed it once), false otherwise. The graph then rejects it, and the graph and the local fallback both label that rejection `self_confirmation` (the hosted graph keeps that branch name; it means "vouches for own report"). The app shows that plainly and writes it on the run log. Check order in both: unverified, duplicate, self-confirmation, outlier (more than 3 times the median), pass. An accepted confirmation is then sent to Reppo, and the Reppo score arrives later through the sync.

**Where to see it.** Each result card says "Checked by SERV graph" and links to its run on [`/metrics`](https://fairprice-global.vercel.app/metrics): the response id, tokens, cost, and the graph's steps and models. The Telegram bot says the same.

## How it works

Three parts, each with one job:

1. **Fair Price engine (our code)** gathers the prices: cited public prices for the country, region or city, plus payments people nearby confirmed, widened to the country at half weight when the place has none. It never mixes currencies.
2. **SERV graphs (OpenServ)** decide the verdict, the confidence, the explanation and the haggling tip, and judge whether a confirmation counts.
3. **Reppo Eval Router** independently scores each confirmed check. The score feeds back into trust: a high score raises how much that confirmation counts, a low score or a rejection cuts it. Every live score, what it changed, and the trust rule are public on [`/reppo`](https://fairprice-global.vercel.app/reppo); accuracy is on `/metrics`.

## Reasoning graphs

Each step is a node with a zod input schema and a zod output schema. A local runner (`LocalGraphExecutor`) can run the same graphs in order, check every edge, and write an execution log. When `OPENSERV_API_KEY` or `SERV_API_KEY` is set, live checks use `ServExecutor`, which calls the hosted graphs on `POST /v1/responses`. Demo mode stays on the local runner. If SERV errors or times out, the local graph answers and the log is marked fallback.

| Node | Graph | Kind | Model | Why that size |
| --- | --- | --- | --- | --- |
| validate | price-check | script | none | A quote and a currency are a gate, not a judgment |
| range | price-check | script | none | The weighted median is deterministic code |
| verdict | price-check | decision | SERV JEV decision model | Four outcomes. The hosted graph decides; local rules answer only if SERV is down |
| explainer | price-check | agent | GPT-6-Luna | Plain-words explanation and a price-tag reading |
| tipster | price-check | agent | GPT-5.4 Nano | One haggling sentence and a quality check |
| anti-gaming | trust-loop | script | none | Duplicate window, outlier and own-report vouch rules stay exact |
| scorer | trust-loop | agent | GPT-5.4 Nano | Scores the confirmation inside the hosted trust graph |
| trust-update | trust-loop | script | none | Writes the weight the price graph reads on the next range |

SERV returns one token total per run, so `/metrics` shows the graph's design (steps and models) beside the real response id, tokens and cost. Cost is SERV's own figure when it sends one, otherwise an estimate: tokens times GPT-5.4 Nano's rate ($0.20 in, $1.25 out per million), which is an upper bound because GPT-6-Luna costs less ($0.13, $0.65). The browser-read price-tag text is sent as `priceTagPhotoText` (optional field on POST /api/check, 500 characters).

Hosted graph ids default to the ids above. Override them with `SERV_GRAPH_PRICE_CHECK` and `SERV_GRAPH_TRUST_LOOP`. `ServExecutor` posts the input JSON to `https://inference-api.openserv.ai/v1/responses` with `stream: false`. Recent logs, with executor, response id, per-step duration and cost, are on `/metrics` and `/reppo`; `/metrics?run=<id>` opens one run.

`FAIRPRICE_GRAPH_EXECUTOR=local` forces the in-process runner even when a key is set. Unit tests do that.

Details:

- **Engine.** Weighted-median range from dated public anchors plus accepted confirmations, all in one currency. Evidence stays inside the country: city, then region, then the whole country, then other places in the country at half weight. 15% fair band, outlier quarantine, a 24-hour same-device duplicate window, and device trust that grows with accepted confirmations and drops with quarantined ones.
- **Reppo Eval Router** (`https://eval.reppo.xyz/api/v1/agents/evals`). When someone confirms what they paid on a live check, the evidence pack, the verdict, and the paid amount go to Reppo as one `claim` eval. Status refreshes when the check is read, when `/reppo` or `/metrics` loads, and from a daily Vercel cron (`/api/cron/reppo-sync`), so no eval is left unread on serverless. Reading a result costs no credits. On completion, a score of 85 or more multiplies that confirmation's trust by 1.15 (capped at 1.2); a rejection or a score under 60 halves it (floor 0.05). Each eval is applied once and recorded as boosted, unchanged, or reduced, with the confirmation's exact weight before and after, Reppo's rubric scores and evaluator agreement.
- **Anything, anywhere.** Every ISO country and currency is supported, with `Intl.NumberFormat` money formatting and local units (pounds and US gallons in the US, kilograms and litres elsewhere). Items and places are free text: a new item or town gets its own key, starts with no prices, and builds a range from confirmations.
- **Photo reader** runs in the browser with tesseract.js after a greyscale and contrast pass. Photos are never uploaded. It reads currency marks such as ₦, N, $, £, €, ₹, KSh and R$, skips pack sizes such as 75cl, and always asks you to check the number.
- **Telegram bot** uses buttons, not slash commands: Check a price, Price board, Reppo scores, How it works, Change country, and Accuracy. The verdict message carries the confidence and a "Checked by SERV graph" line with a link to the run. After I paid this, Refresh score shows Reppo's score, decision, route, evaluator agreement and what it changed. Slash commands still work as hidden fallbacks; the bot menu only lists `/start`.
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

8 evals in 4 countries: 5 accepted, 3 not accepted, average 70.5, median 71, best 92, 3,520 credits. The best score went to a check where Ada called a $12 gallon of petrol too high and the buyer then paid $3: Reppo rewarded a correct warning. Reppo is strict: checks with no local data (shown then as "not sure yet") or a thin evidence trail score lower, and those confirmations count less, which is the point.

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

Honest limits: Nigeria's 73 cases and numbers are unchanged from the Nigeria-only version. Outside Nigeria most cases are controls or close anchors (for example Kenyan towns whose EPRA maximum sits within 1 to 6 percent of the national average), so those 100% scores are a sanity check, not proof. India shows the real gap: towns with no seed figure use the country's other prices at half weight, with low confidence, until confirmations arrive. The simulated confirmations are drawn around the same references used for the labels, so the after-feedback number shows the loop works, not real-world accuracy. The benchmark measures the engine; SERV's wording is not scored here. Reppo scores live checks separately.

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
