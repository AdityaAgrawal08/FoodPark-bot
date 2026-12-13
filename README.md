# FoodPark Bot

A small CLI bot for [FoodParkCC](https://foodparkcc.pages.dev) that logs in, finds an item on the menu, places the order, and pays using the same JSON API the website uses.

No browser, no Playwright, no npm dependencies. One Node.js script.

## Requirements

- Node.js **20.12 or newer**
- A FoodParkCC / Proodle **Login ID** and **PIN**

## Setup

```bash
# 1. Put your credentials in .env
#    LOGIN_ID=...
#    PIN=...

# 2. Nothing to install. Run it.
node bot.js --list
```

`.env` is already git-ignored. Never commit it.

## Usage

```bash
# Show today's menu for the current session
node bot.js --list

# Price and stock check only; no order is placed
node bot.js "Masala Dosa" --dry-run

# Order with an interactive confirmation
node bot.js "Masala Dosa"

# Order two, fully automatic
node bot.js "Masala Dosa" --qty 2 --yes

# Force a session (1 Breakfast, 2 Lunch, 3 Snacks, 4 Dinner)
node bot.js "Dosa" --session 2 --yes

# If the name matches more than one item, take the first
node bot.js "Dosa" --first --yes
```

### Options

| Option | Meaning |
|---|---|
| `-p, --product <name>` | Item to search for (or pass it as the argument) |
| `-q, --qty <n>` | Quantity, default `1` |
| `-s, --session <1-4>` | Override the time-based session |
| `--list` | Print the menu and exit |
| `--first` | Pick the first match instead of stopping on ambiguity |
| `-d, --dry-run` | Do everything except insert/pay |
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
| `AUTO_CONFIRM` | `true` is the same as `--yes` |
| `FOODPARK_API` | Override the API base URL (debugging only) |

## How it works

The web app is an Expo / React Native Web client over a stateless JSON API. The cart is only local state; the real order is five POSTs:

1. `POST /api/GetOTPChecking` - login, returns the internal student ID
2. `POST /api/GetOptionMenuItems` - today's menu for a session
3. `POST /api/GetOrderIdDetails` - reserve an order number
4. `POST /api/GetOutletListInsert` - insert the items
5. `POST /api/OnlineWPayment` - pay with the PIN

The bot reproduces the same request bodies the website sends.

Sessions are based on IST time: before 11:00 Breakfast, before 15:00 Lunch, before 18:00 Snacks, otherwise Dinner. Override with `--session`.

## Important

- **The payment is real.** FoodParkCC's Pay button calls `OnlineWPayment` with your PIN and debits the Proodle wallet. There is no card gateway, but the balance is still spent. Use `--dry-run` first.
- Use this only with your **own** account.
- These endpoints belong to an unofficial third-party client and may change. If a request starts returning `0`, HTML, or a different shape, the site was updated.
- If the order is inserted but payment fails, the bot prints the order number and tells you to check the History page. Do not blindly re-run it.
- If the login fails, do not retry in a loop; repeated wrong PIN attempts may lock the account.

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| `Edit .env and set LOGIN_ID and PIN first.` | Placeholder credentials are still in `.env` |
| `Login rejected: ...` | Wrong Login ID or PIN |
| `Menu unavailable for this session` | Session has not started, or no menu today |
| `No item matching ...` | Typo, or the item is not served in this session |
| `Multiple items match ...` | Use a more specific name or `--first` |
| `Order insert failed after 4 attempts` | Item went out of stock / stall closed |
| `Payment not accepted` | Insufficient wallet balance or wrong PIN; check History before retrying |
