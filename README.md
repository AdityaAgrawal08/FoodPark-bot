# FoodPark Bot

A small CLI bot for [FoodParkCC](https://foodparkcc.pages.dev) plus a Telegram daemon. It logs in, checks the menu, places orders for exactly the requested products and quantities, and pays. The manual CLI can fetch the order QR; the Telegram daemon only orders and sends text.

No browser, no Playwright, no npm dependencies. Node.js 20.12+ with built-in `fetch`.

## Requirements

- Node.js **20.12 or newer**
- A FoodParkCC / Proodle **Login ID** and **PIN**
- For Telegram: a bot token from [@BotFather](https://t.me/BotFather) and your numeric Telegram user/chat ID

## Setup

```bash
# Put your credentials in .env
#   LOGIN_ID=...
#   PIN=...
```

`.env` is already git-ignored. Never commit it.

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

Run one daemon only (`state/daemon.lock`). The daemon uses the shared order lock `orders/.lock`, so a manual `node bot.js` run cannot order at the same time.

### Commands

| Command | Behavior |
|---|---|
| `/order item 1, item 2 2` | Start a job, or add items/quantities to the running job. Items are comma- or newline-separated; the last token of each segment is the quantity. Quote names if needed: `/order "Combo 2" 1, Idli 2`. Names are matched loosely against the current session menu. |
| `/list [query]` | List the current session menu with prices and stock. An optional query uses the same loose matching as `/order`. Read-only. |
| `/choose [line] <number>` | Pick one of the menu matches when `/order` reports several candidates. With one waiting item, `/choose <number>` is enough; otherwise use `/choose <lineId> <number>`. |
| `/status` | Read-only snapshot. If a job is running, shows its state. If idle, does one session/menu/guard check. Never orders. |
| `/cancel` | Stop at a safe point. Refused while an order or payment is in progress. |
| `/ping` | Daemon uptime, job phase and order-lock state. |
| `/help` | Fixed command help. |

`/order` is the authorization; there is no confirmation button and no remote `--force`. Only private chats from the allowlisted chat ID and user ID are accepted. Stale `/order` commands older than 5 minutes are ignored.

Name matching is deliberately forgiving, so `/order Chicken Biryani 1` can match a menu entry named `Chicken Biryani with egg`. If exactly one item matches, it is ordered automatically. If several items match, the bot lists them with numbers and waits for `/choose`; it does not guess.

### How an order job works

Each round checks only **pending** items every `INTERVAL` seconds (default 10):

1. Fetch the current session menu.
2. Resolve each pending item; a unique loose match is used automatically. Multiple matches move the item to `needs_choice` and send a numbered list. Missing, invalid or short-stock items stay pending.
3. Order all currently available pending items together, with exact quantities, in one order.
4. Pay once, record the guard state, and send a text confirmation.
5. Mark those items ordered; keep unavailable items pending.
6. Sleep, then repeat for the remaining items until all are ordered, the deadline expires, or `/cancel`.

A `/order` sent while the daemon is checking or ordering appends to the same job. A duplicate pending item adds to its quantity. If an item arrives while an order is already in flight, it is queued as a new pending line for the next round; the current order is not modified.

The daemon **never fetches or sends the order QR** and sends text messages only. The manual CLI (`bot.js`) still prints/saves the QR locally.

### Safety limits and recovery

- One daemon, one active job, one order/payment at a time.
- Caps: `MAX_ITEMS`, `MAX_QTY`, `MAX_PENDING_QTY`, `MAX_TOTAL`, `JOB_MAX_MINUTES`.
- Wallet balance is checked before reserving an order; insufficient or unavailable balance places nothing.
- Paid-order guard allows another payment only within the same job; a new job in the same session is blocked.
- Job state is atomic in `state/job.json`. Before reserving an order the phase is `ordering`; before paying it is `paying`.
- If the daemon stops during `ordering` or `paying`, startup marks the job `needs_attention` and does not retry. `/status` lists the unresolved items and the order number to check in History, then stop the daemon, remove or clear `state/job.json`, and restart before a new `/order`.
- Telegram update cursor is saved before a command runs, preventing replay after a crash.
- Telegram send failures are queued in `state/outbox.json` and retried.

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
| `JOB_MAX_MINUTES` | Job deadline in minutes (default `120`) |
| `TELEGRAM_API_BASE` | Test-only API base override |

Run the mock tests without touching the real API:

```bash
npm test
```

## Behavior

By default the bot **keeps retrying** until the item is available, then continues to checkout:

- The menu is not published yet -> wait and check again
- The item is not on the menu -> wait and check again
- The item is out of stock -> wait and check again
- Network / server error -> wait and check again
- Item found -> show the price, then order (or prompt first)

The order contains **only the item(s) you asked for**, with **only the requested quantity**. The bot never adds other products and never places a bulk order.

After a successful payment the bot fetches the order QR from the orders menu, draws it in the terminal, saves it as a PNG under `orders/`, and exits. It does not place a second order.

It also:

- **Checks the wallet first.** If the balance is below the total, it stops before reserving an order, so it never leaves an unpaid order behind.
- **Remembers paid orders** in `orders/state.json`. Running again in the same session is refused unless you pass `--force`.
- **Holds a lock** at `orders/.lock`, so two bot instances cannot place orders at the same time.
- **Notifies you** — terminal bell, plus optional desktop notification or webhook — when the item appears and when the order is paid.

You can start it before the menu is live and leave it running.

It stops instead of retrying when:

- The Login ID / PIN is wrong (avoid account lockout)
- The wallet balance is less than the order total
- An order was already paid in this session (`--force` overrides)
- The item name matches several products (`--first` picks the first)
- The order insert or payment fails after the item was found
- You answer "no" at the confirmation prompt

If `LOGIN_ID` / `PIN` are still placeholders, the bot waits and re-reads `.env` on every check, so you can fill them in while it is running.

## Usage

```bash
# Wait for the item, then ask before paying
node bot.js "Masala Dosa"

# Wait for the item, then order and pay automatically
node bot.js "Masala Dosa" --yes

# Two of them, fully automatic
node bot.js "Masala Dosa" --qty 2 --yes

# Check once and exit if it is not available
node bot.js "Dosa" --once

# Wait, but do not place the order
node bot.js "Dosa" --dry-run

# Show today's menu for the current session and exit
node bot.js --list

# Force a session (1 Breakfast, 2 Lunch, 3 Snacks, 4 Dinner)
node bot.js "Dosa" --session 2 --yes

# Check every 30 seconds instead of every 10
node bot.js "Dosa" --interval 30 --yes

# Check login, wallet, last order and item availability without ordering
node bot.js --status "Dosa"

# Order again in a session that already has a paid order
node bot.js "Dosa" --yes --force

# Extra guard: also block if the last paid order was less than 6 hours ago
node bot.js "Dosa" --yes --cooldown 360

# Desktop notification (plus the webhook configured in .env)
node bot.js "Dosa" --yes --notify

# If the name matches more than one item, take the first
node bot.js "Dosa" --first --yes

# Try fallback choices in priority order, one quantity per item
node bot.js "Masala Dosa | Idli | Filter Coffee" --qty 1,2,1 --yes
```

For fallback choices, quote the whole expression so the shell does not interpret `|` as a pipeline. Each check evaluates the alternatives from left to right against one menu response and orders only the first one whose stock covers its own quantity. If none are ready, it waits the normal interval and starts again from the first choice. It never orders more than one alternative. For example, the command above orders Masala Dosa x1 if available; otherwise Idli x2 if at least 2 are in stock; otherwise Filter Coffee x1; otherwise it waits and retries.

Stop a running loop with `Ctrl+C`.

### Options

| Option | Meaning |
|---|---|
| `-p, --product <name>` | Item to search for (or pass it as the argument) |
| `-q, --qty <n>` | Quantity, default `1`. With fallback choices, pass `qty1,qty2,...` for one quantity per choice, or a single quantity for all |
| `-s, --session <1-4>` | Override the time-based session |
| `-i, --interval <sec>` | Seconds between checks, default `10` |
| `--status` | Show login, wallet, session, last paid order and item availability; no order |
| `-f, --force` | Ignore the saved-order guard for this run |
| `--cooldown <min>` | Extra guard: block if the last paid order was less than N minutes ago |
| `--once` | Check once and exit on failure |
| `--list` | Print in-stock menu items by remaining quantity, highest first, without prices/stall tags, and exit |
| `--first` | Pick the first match instead of stopping on ambiguity |
| `-d, --dry-run` | Wait for the item, but do not insert/pay |
| `-n, --notify` | Desktop notification via `notify-send` |
| `-y, --yes` | Skip the confirmation prompt |
| `-h, --help` | Show help |

### Environment variables

| Variable | Meaning |
|---|---|
| `LOGIN_ID` | Login ID |
| `PIN` | PIN (also used for payment) |
| `PRODUCT` | Optional default product |
| `QTY` | Optional default quantity |
| `SESSION` | Optional default session (1-4) |
| `INTERVAL` | Optional default retry interval in seconds |
| `COOLDOWN_MINUTES` | Optional extra cooldown; `0` disables the time-based part (same-session guard still applies) |
| `AUTO_CONFIRM` | `true` is the same as `--yes` |
| `NOTIFY` | `true` is the same as `--notify` |
| `WEBHOOK_URL` | Optional URL that receives JSON notifications |
| `FOODPARK_API` | Override the API base URL (debugging only) |

## How it works

The web app is an Expo / React Native Web client over a stateless JSON API. The cart is only local state; the real order is five POSTs plus one GET for the QR:

1. `POST /api/GetOTPChecking` - login, returns the internal student ID
2. `POST /api/GetOptionMenuItems` - today's menu for a session
3. `POST /api/GetOrderIdDetails` - reserve an order number
4. `POST /api/GetOutletListInsert` - insert the single item with the requested quantity
5. `POST /api/OnlineWPayment` - pay with the PIN
6. `GET /api/orderQR?ordno=...` - fetch the paid order's QR (the same call the orders menu makes)

The bot reproduces the same request bodies the website sends. Once an order number is reserved, any failure is fatal so the bot cannot insert or pay twice.

Before reserving an order, the bot checks the wallet balance and stops if it is below the total. After a successful payment it writes `orders/state.json` and keeps `orders/.lock` for the life of the process. A new run for the same date and session is refused unless `--force` is passed; `--cooldown` adds an optional time-based block. The lock is removed on a normal exit or Ctrl+C, and a stale lock from a killed process is detected by PID.

Sessions are based on IST time: before 11:00 Breakfast, before 15:00 Lunch, before 18:00 Snacks, otherwise Dinner. The bot recalculates the session and date on every retry, so a loop that starts before 11:00 switches to Lunch automatically. Override with `--session`.

### Notifications

- A terminal bell rings when the item appears, when the order is paid, and when an order needs attention.
- `--notify` (or `NOTIFY=true`) sends a desktop notification with `notify-send` if it is installed.
- `WEBHOOK_URL` sends a JSON POST for `item-found`, `low-balance`, `order-paid` and `order-failed`. The payload contains `event`, `title`, `message` and `timestamp`; it never contains your PIN.

## Important

- **The payment is real.** FoodParkCC's Pay button calls `OnlineWPayment` with your PIN and debits the Proodle wallet. There is no card gateway, but the balance is still spent. Use `--dry-run` first.
- **One order only (manual CLI).** After the payment succeeds the CLI prints the QR and exits, refuses another order in the same process, and records the paid order in `orders/state.json` so the next run in the same session is blocked unless you pass `--force`. The Telegram daemon instead allows multiple payments inside one active job, one per round.
- **One instance only.** `orders/.lock` prevents two bots from ordering at the same time.
- **Balance is checked before ordering.** The web bundle has no cancel endpoint, so if the wallet were short the order would be inserted but unpaid. The bot stops before that happens.
- Use this only with your **own** account.
- The menu API needs the internal ID that comes from login, so the bot cannot search without credentials. That is why it waits for `LOGIN_ID` and `PIN`.
- These endpoints belong to an unofficial third-party client and may change. If a request starts returning `0`, HTML, or a different shape, the site was updated.
- If the order is inserted but payment fails, the bot prints the order number and tells you to check the History page. Do not blindly re-run it.
- If the login fails, the bot stops instead of retrying, so a wrong PIN does not cause repeated login attempts.
- The default is **10 seconds**. Each check is a menu API request, so there is no reason to hammer the server.
- The QR is drawn with Unicode blocks and ANSI colours, so it works in a normal terminal. The PNG is also saved under `orders/` if you want to scan or print it from an image viewer.

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| `Waiting for LOGIN_ID and PIN in .env` | Fill in the two lines in `.env`; it will be picked up automatically |
| `Login rejected: ...` | Wrong Login ID or PIN |
| `The ... menu is empty` | Session has not started yet; the bot keeps waiting |
| `No item matching ...` | Typo, or the item is not served in this session; the bot keeps waiting |
| `Multiple items match ...` | Use a more specific name or `--first` |
| `Order insert failed after 4 attempts` | Item went out of stock / stall closed; the bot stops and will not retry |
| `Payment not accepted` | Insufficient wallet balance or wrong PIN; check History before retrying |
| `Wallet balance ... is less than the order total` | Top up the wallet and rerun; nothing was ordered |
| `Refusing to order: this ... session already has a paid order` | Use `--force`, or wait for the next session |
| `Another bot instance is already running` | Stop the other bot. If none is running, delete `orders/.lock` |
| `Could not fetch the order QR` | Payment still succeeded; open History and select the order to view its QR |
