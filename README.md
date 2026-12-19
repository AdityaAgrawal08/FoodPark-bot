# FoodPark Bot

A small CLI bot for [FoodParkCC](https://foodparkcc.pages.dev) plus a Telegram daemon. The CLI and daemon share one persistent per-session order queue. The bot logs in, checks the menu, orders all currently available pending items in queue order, and pays. The manual CLI can fetch the order QR; the Telegram daemon only orders and sends text.

No browser, no Playwright, no npm dependencies. Node.js 26.15.1+ with built-in `fetch`.

## Requirements

- Node.js **26.15.1 or newer** (`.nvmrc` pins the currently tested version)
- A FoodParkCC / Proodle **Login ID** and **PIN**
- For Telegram: a bot token from [@BotFather](https://t.me/BotFather) and your numeric Telegram user/chat ID

## Setup

```bash
# Put your credentials in .env
#   LOGIN_ID=...
#   PIN=...
```

`.env` is already git-ignored. Never commit it.

## Shared session queue

Both `bot.js` and `foodpark-telegram.js` read and write the same queue for the current account, IST date and session (1 Breakfast, 2 Lunch, 3 Snacks, 4 Dinner). A different account, date or session gets a different queue file under `state/queues/`.

- A normal CLI run appends its request to the queue and works through all available pending items until the queue is complete or the deadline passes.
- `node bot.js "CHICKEN BIRYANI" --qty 1 --yes` enqueues Chicken Biryani x1 and starts the worker.
- `node bot.js "CHICKEN BIRYANI | Roti | Noodles" --qty 1,2,3 --yes` creates **one queue request** containing three ordered items: `CHICKEN BIRYANI x1`, `Roti x2`, `Noodles x3`. The `|` separates ordered items, not fallback alternatives.
- The worker checks every `INTERVAL` seconds (default `10`). Each round uses one menu snapshot, orders all available pending lines together in queue/pipe order, groups duplicate products into one line quantity, and makes one payment for that round. Multiple payments in the same session are allowed.
- Unavailable, out-of-stock, short-stock or not-yet-published items stay `pending`. They are retried on later rounds while other available items can already be ordered.
- `--add` only appends to the current queue and exits. If a worker is already running, it picks up the addition on its next `INTERVAL` check.
- Ambiguous names stay pending. The CLI stops with `--first` guidance; the Telegram daemon marks them `needs_choice` for `/choose`.
- A queue expires at the next IST midnight or after `JOB_MAX_MINUTES`, whichever comes first.

Queue files are written atomically and protected by a short-lived per-queue lock. `orders/.lock` remains the global lock held only while reserving/inserting/paying an order, and `state/daemon.lock` keeps a single Telegram daemon.

### One-time reset on the next run

On the first real CLI or daemon run after the queue upgrade, all previous local orders, QR images, order state, sessions and queues are deleted once:

- everything under `orders/` (including `orders/state.json` and saved QR PNGs)
- `state/queues/`
- legacy `state/job.json` and `state/job.json.tmp-*`

Then `state/.reset-v2.json` is written so the reset does not run again. The Telegram update cursor (`state/telegram.json`) and undelivered outbox are deliberately preserved so old commands cannot replay. If another FoodPark process is alive and holds `orders/.lock` or `state/daemon.lock`, the reset (and the new run) stops instead of deleting active state; stop that process and run again.

## CLI usage

```bash
# Enqueue and work the session queue; asks before paying unless --yes
node bot.js "Masala Dosa"

# Enqueue and order/pay automatically when available
node bot.js "Masala Dosa" --yes

# Two of them
node bot.js "Masala Dosa" --qty 2 --yes

# One request with three ordered items (not fallback alternatives)
node bot.js "CHICKEN BIRYANI | Roti | Noodles" --qty 1,2,3 --yes

# Append to the current queue while a worker is already running
node bot.js "Roti" --qty 1 --add

# Work the existing queue without adding anything
node bot.js --run

# One check round, then exit
node bot.js "Dosa" --once

# Enqueue, check once, do not order
node bot.js "Dosa" --dry-run

# Show today's menu for the current session and exit
node bot.js --list

# Force a session (1 Breakfast, 2 Lunch, 3 Snacks, 4 Dinner)
node bot.js "Dosa" --session 2 --yes

# Check every 30 seconds instead of every 10
node bot.js "Dosa" --interval 30 --yes

# Check login, wallet, guard, queue and item availability without ordering
node bot.js --status

# Optional cooldown guard on every payment; --force bypasses only this guard
node bot.js "Dosa" --yes --cooldown 360
node bot.js "Dosa" --yes --cooldown 360 --force

# Desktop notification (plus the webhook configured in .env)
node bot.js "Dosa" --yes --notify

# If the name matches more than one item, take the first
node bot.js "Dosa" --first --yes

# After checking History for an interrupted order, clear the unresolved guard
node bot.js --clear-unresolved
```

Quote the whole `|` expression so the shell does not interpret it as a pipeline.

### Options

| Option | Meaning |
|---|---|
| `-p, --product <name>` | Item(s) to queue; separate items with `\|` (or pass as positional arguments) |
| `-q, --qty <n>` | Quantity, default `1`. Use `1,2,3` for pipe items or one quantity for all |
| `-s, --session <1-4>` | Override the time-based session |
| `-i, --interval <sec>` | Seconds between queue checks, default `10` |
| `--status` | Show login, wallet, guard, queue and item availability; no order |
| `--add` | Append the request to the current queue and exit |
| `--run` | Process the existing queue without adding items |
| `--once` | Run one check round and exit |
| `--dry-run` | Check one round without placing or paying |
| `--list` | Print numbered in-stock item names and remaining quantities, lowest stock first, and exit |
| `--first` | Pick the first match instead of stopping on ambiguity |
| `--clear-unresolved` | After checking History, clear the unresolved-order guard and requeue interrupted items |
| `-f, --force` | Bypass only the optional cooldown guard; never bypasses the unresolved-order guard |
| `--cooldown <min>` | Extra guard: block if the last paid order was less than N minutes ago |
| `-n, --notify` | Desktop notification via `notify-send` |
| `-y, --yes` | Skip the confirmation prompt |
| `-h, --help` | Show help |

### CLI environment variables

| Variable | Meaning |
|---|---|
| `LOGIN_ID` | Login ID |
| `PIN` | PIN (also used for payment) |
| `PRODUCT` | Optional default product |
| `QTY` | Optional default quantity |
| `SESSION` | Optional default session (1-4) |
| `INTERVAL` | Optional default check interval in seconds (default `10`) |
| `JOB_MAX_MINUTES` | Queue deadline cap in minutes (default `1440`) |
| `AUTO_CONFIRM` | `true` is the same as `--yes` |
| `COOLDOWN_MINUTES` | Optional cooldown between paid orders; `0` disables it (default `0`) |
| `NOTIFY` | `true` is the same as `--notify` |
| `WEBHOOK_URL` | Optional URL that receives JSON notifications |
| `FOODPARK_API` | Override the API base URL (debugging only) |

### Unresolved-order guard

Immediately after an order number is reserved and **before** the order is inserted, the bot persists an unresolved-order marker in `orders/state.json` together with the order number. If insertion or payment then fails, or the process is interrupted, the bot:

- stops and leaves the queue `needs_attention`;
- never retries that order automatically;
- blocks all further ordering, including with `--force`.

Check [History](https://foodparkcc.pages.dev/history) to see whether that order exists, then run:

```bash
node bot.js --clear-unresolved
```

That clears the marker and requeues any `in_flight` items in the current queue. It does not reload the Telegram cursor, and it orders nothing by itself.

Before reserving an order number the worker re-reads the queue under the global lock, re-fetches the menu, verifies every confirmed line's stock and price, re-checks the wallet balance (failing closed if it is unavailable or non-finite), and only then marks the confirmed items `in_flight`. Items added after that snapshot remain pending for a later round.

## Telegram daemon

`foodpark-telegram.js` is one long-running process. It polls Telegram with outbound long polling, so there is no webhook and no public port. Keep the laptop online and awake, and start the daemon once.

```bash
# Add to .env (values shown in .env.example)
#   TELEGRAM_BOT_TOKEN=123456789:AA...
#   TELEGRAM_CHAT_ID=123456789
#   TELEGRAM_ALLOWED_USER_IDS=123456789
npm run telegram
# or: node foodpark-telegram.js
```

Run one daemon only (`state/daemon.lock`). It uses the same shared queue and the shared order lock `orders/.lock`, so a manual `node bot.js` run and Telegram cannot order at the same time. The daemon reads and writes the shared queue file as its source of truth; additions made with CLI `--add` are picked up on the next queue poll.

### Commands

| Command | Behavior |
|---|---|
| `/order item 1, item 2 2` | Add a request to the shared queue and start the worker if idle. While a job is running, items are appended to the same queue. Items are comma- or newline-separated; the last token of each segment is the quantity. Quote names if needed: `/order "Combo 2" 1, Idli 2`. Names are matched loosely against the current session menu. |
| `/list [query]` | List the current session menu with prices and stock. An optional query uses the same loose matching as `/order`. Read-only. |
| `/choose [line] <number>` | Pick one of the menu matches when `/order` reports several candidates. With one waiting item, `/choose <number>` is enough; otherwise use `/choose <lineId> <number>`. |
| `/status` | Read-only snapshot. If a queue is running, shows its state; if idle, does one session/menu/guard check. Never orders. |
| `/cancel` | Stop at a safe point. Refused while an order or payment is in progress. |
| `/ping` | Daemon uptime, queue phase and order-lock state. |
| `/help` | Fixed command help. |

`/order` is the authorization; there is no confirmation button and no remote `--force`. Only private chats from the allowlisted chat ID and user ID are accepted. Stale `/order` commands older than 5 minutes are ignored.

Name matching is deliberately forgiving, so `/order Chicken Biryani 1` can match a menu entry named `Chicken Biryani with egg`. If exactly one item matches, it is ordered automatically. If several items match, the bot lists them with numbers and waits for `/choose`; it does not guess.

### How a queue round works

Each round checks only **pending** items every `INTERVAL` seconds (default 10):

1. Fetch the current session menu.
2. Resolve each pending item; a unique loose match is used automatically. Multiple matches move the item to `needs_choice` and send a numbered list. Missing, invalid or short-stock items stay pending.
3. Order all currently available pending items together, with exact quantities, in queue order, grouping duplicate products.
4. Pay once for that round, clear the unresolved marker, record the paid state, and send a text confirmation.
5. Mark those items ordered; keep unavailable items pending.
6. Wait, then repeat for the remaining items until all are ordered, the deadline expires, or `/cancel`.

Requests added while the worker is checking or ordering are appended to the shared queue. If an item arrives while an order is already in flight, it stays pending for the next round; the current order is not modified.

The daemon **never fetches or sends the order QR** and sends text messages only. The manual CLI (`bot.js`) still prints/saves the QR locally.

### Safety limits and recovery

- One daemon, one active queue per account/date/session, and one order/payment at a time across CLI and Telegram.
- Caps: `MAX_ITEMS`, `MAX_QTY`, `MAX_PENDING_QTY`, `MAX_TOTAL`, `JOB_MAX_MINUTES`.
- Wallet balance is checked before reserving an order and re-checked under the lock; insufficient or unavailable balance places nothing.
- Multiple orders/payments in the same session are allowed. The optional cooldown (`COOLDOWN_MINUTES` / `--cooldown`) is the only paid-order time guard.
- Queue state and phases are atomic in `state/queues/*.json`. Before reserving an order the phase is `ordering`; before paying it is `paying`.
- If the daemon stops during `ordering` or `paying`, startup marks the queue `needs_attention`, persists the unresolved-order marker and does not retry. `/status` lists the unresolved items and the order number to check in History. Check History, then run `node bot.js --clear-unresolved` from a terminal before a new `/order`.
- Telegram update cursor is saved before a command runs, preventing replay after a crash.
- Telegram send failures are queued in `state/outbox.json` and retried.

### Telegram environment variables

| Variable | Meaning |
|---|---|
| `TELEGRAM_BOT_TOKEN` | Bot token; keep private |
| `TELEGRAM_CHAT_ID` | Numeric private chat ID; fail closed if missing |
| `TELEGRAM_ALLOWED_USER_IDS` | Numeric user IDs; must include `TELEGRAM_CHAT_ID` (the private chat owner). Fail closed if empty. |
| `INTERVAL` | Retry interval in seconds (default `10`) |
| `MAX_ITEMS` | Max pending lines in a job (default `8`) |
| `MAX_QTY` | Max quantity per line (default `10`) |
| `MAX_PENDING_QTY` | Max total pending quantity (default `20`) |
| `MAX_TOTAL` | Max total price for one round (default `500`) |
| `JOB_MAX_MINUTES` | Queue deadline in minutes (default `120`) |
| `TELEGRAM_API_BASE` | Test-only API base override |

### Run as a user service

```ini
# ~/.config/systemd/user/foodpark-telegram.service
[Unit]
Description=FoodPark Telegram daemon
After=network-online.target

[Service]
Type=simple
WorkingDirectory=/home/aditya/dev/FoodPark-bot
ExecStart=/usr/bin/node /home/aditya/dev/FoodPark-bot/foodpark-telegram.js
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
```

```bash
systemctl --user daemon-reload
systemctl --user enable --now foodpark-telegram
loginctl enable-linger aditya
journalctl --user -u foodpark-telegram -f
```

## Node.js release automation

Dependabot cannot bump the Node.js runtime/`engines` requirement, so this repository uses a Dependabot-style GitHub Actions workflow instead:

- `.github/workflows/node-release-pr.yml` runs on a schedule (every 5 minutes) and on manual `workflow_dispatch`.
- `scripts/node-release.mjs` reads the current pinned version from `.nvmrc`, fetches `https://nodejs.org/dist/index.json`, and selects the newest stable release (prereleases/alphas are ignored).
- When a newer stable release exists, it fetches release details from the internet: the Node.js release index entry, the GitHub release notes, the Node.js release blog page, and `SHASUMS256.txt` distribution checksums.
- It updates `.nvmrc`, `package.json` (`engines.node`), `foodpark.js` (`MIN_NODE_VERSION`), the `bot.js` header comment, `README.md`, and `.env.example`.
- The workflow installs the new Node.js version, runs `npm test` under it, commits the change to an `automation/node-v<version>` feature branch, and opens a pull request against the default branch with the fetched release details.
- It never pushes to `main` (or the base branch); it only pushes the automation branch and raises a PR. If a PR for that version is already open, it exits without creating another.
- `.github/dependabot.yml` keeps the GitHub Actions used by the workflow up to date weekly.

For the PR step to work, the repository must allow GitHub Actions to create pull requests (Settings → Actions → General → Workflow permissions: allow read/write permissions and **Allow GitHub Actions to create and approve pull requests**). The workflow only pushes the `automation/...` branch and never the base branch.

To check locally without modifying files:

```bash
node scripts/node-release.mjs
```

The workflow uses a scheduled poll because GitHub Actions cannot be woken directly by nodejs.org. You can also click **Run workflow** on the Actions tab for an immediate check.

## How it works

The web app is an Expo / React Native Web client over a stateless JSON API. The cart is only local state; the real order is five POSTs plus one GET for the QR:

1. `POST /api/GetOTPChecking` - login, returns the internal student ID
2. `POST /api/GetOptionMenuItems` - today's menu for a session
3. `POST /api/GetOrderIdDetails` - reserve an order number
4. `POST /api/GetOutletListInsert` - insert the items with the requested quantities
5. `POST /api/OnlineWPayment` - pay with the PIN
6. `GET /api/orderQR?ordno=...` - fetch the paid order's QR (the same call the orders menu makes)

The bot reproduces the same request bodies the website sends. Once an order number is reserved, the unresolved-order marker is saved and any failure is fatal for that attempt so the bot cannot insert or pay twice. After a successful payment it writes `orders/state.json`, clears the unresolved marker, and records the payment in the queue. `orders/.lock` is held during the reserve/insert/pay window and removed on exit; a stale lock from a killed process is detected by PID.

Sessions are based on IST time: before 11:00 Breakfast, before 15:00 Lunch, before 18:00 Snacks, otherwise Dinner. The queue key includes account, IST date and session; a new session starts a fresh queue.

### Notifications

- A terminal bell rings when items appear, when an order is paid, and when an order needs attention.
- `--notify` (or `NOTIFY=true`) sends a desktop notification with `notify-send` if it is installed.
- `WEBHOOK_URL` sends a JSON POST for `item-found`, `low-balance`, `order-paid` and `order-failed`. The payload contains `event`, `title`, `message` and `timestamp`; it never contains your PIN.

## Testing

Run the mock test suite under Node.js 26.15.1+:

```bash
npm test
```

Tests never call the live FoodPark or Telegram APIs and use isolated temporary `FOODPARK_STATE_DIR` / `FOODPARK_ORDERS_DIR` directories, so they do not touch live orders or queue state.

## Important

- **The payment is real.** FoodParkCC's Pay button calls `OnlineWPayment` with your PIN and debits the Proodle wallet. There is no card gateway, but the balance is still spent. Use `--dry-run` first.
- **Multiple orders are possible.** The shared queue orders available pending items in rounds and can pay more than once in the same session. Check the queue with `--status` and keep the optional cooldown configured if you want a time gap.
- **One order attempt at a time.** `orders/.lock` prevents the CLI and Telegram daemon from reserving/paying at the same time.
- **Balance is checked before ordering.** The web bundle has no cancel endpoint, so if the wallet were short the order would be inserted but unpaid. The bot checks before reserving, re-checks under the lock, and refuses to reserve if balance is insufficient or unavailable.
- Use this only with your **own** account.
- The menu API needs the internal ID that comes from login, so the bot cannot search without credentials.
- These endpoints belong to an unofficial third-party client and may change. If a request starts returning `0`, HTML, or a different shape, the site was updated.
- If an order is inserted but payment fails, the bot prints the order number and refuses to retry. Check the History page, then run `node bot.js --clear-unresolved`. Do not blindly clear it or re-run ordering.
- If the login fails, the bot stops instead of retrying, so a wrong PIN does not cause repeated login attempts.
- The default check interval is **10 seconds**. Each check is a menu API request, so there is no reason to hammer the server.
- The QR is drawn with Unicode blocks and ANSI colours, so it works in a normal terminal. The PNG is also saved under `orders/` if you want to scan or print it from an image viewer.

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| `Node.js 26.15.1+ is required` | Upgrade Node.js (see `.nvmrc`) |
| `Another FoodPark process is running` during reset | Stop the live daemon/worker before the one-time reset |
| `The queue needs attention` / `UNRESOLVED` | An order attempt was interrupted or failed after the order number was reserved. Check History, then run `node bot.js --clear-unresolved` |
| `Login rejected: ...` | Wrong Login ID or PIN |
| `The ... menu is empty` | Session has not started yet; the queue keeps checking |
| `No item matching ...` | Typo, or the item is not served in this session; it stays pending |
| `Multiple items match ...` | Use a more specific name or `--first`; Telegram uses `/choose` |
| `Wallet balance ... is less than the order total` | Top up the wallet and run again; nothing was ordered |
| `Another bot instance is already running` | Stop the other worker. If none is running, delete `orders/.lock` |
| `Could not fetch the order QR` | Payment still succeeded; open History and select the order to view its QR |
