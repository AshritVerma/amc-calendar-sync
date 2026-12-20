# AMC Calendar Sync

Keeps your Google Calendar in step with your AMC Theatres emails.

- **Book a movie** (regular, A-List or Entourage) → an event appears that starts at the showtime and **ends when the movie actually ends**: showtime + 30 min of trailers + the film's runtime. It includes the theatre address, auditorium, seats and order number.
- **Cancel or refund it** → the event disappears, even if you cancel minutes before the show.
- **No duplicates.** Gmail adds its own reservation event, which can't be edited. This replaces it with the corrected one. You can turn this off.

It runs on its own in your Google account every 10 minutes, for free, using Google Apps Script. There's no server and no app to install, and nothing leaves your account except a movie-title lookup for runtimes.

## Install (about 3 minutes)

1. Sign in to the Google account that receives your AMC emails, then open **[script.new](https://script.new)**. This creates a new Apps Script project. Rename it "AMC Calendar Sync".
2. Click the **gear (Project Settings)** on the left and tick **Show "appsscript.json" manifest file in editor**.
3. Go back to the **Editor** (`< >` on the left):
   - Open `appsscript.json`, select all, and replace it with [`src/appsscript.json`](src/appsscript.json).
   - Open `Code.gs`, select all, and replace it with [`src/Code.gs`](src/Code.gs).
   - Press **⌘S / Ctrl+S** to save.
4. Optional: at the top of `Code.gs`, change settings in `CONFIG` (see below).
5. In the function menu at the top, choose **`setup`** and click **Run**. Google asks you to authorize the script:
   - Choose your account.
   - You'll see "Google hasn't verified this app". That's expected, because it's your own copy of the script. Click **Advanced** → **Go to AMC Calendar Sync (unsafe)** → **Allow**.

That's it. `setup` does a first sync right away and then runs every 10 minutes. Check **Executions** on the left to see what each run did.

To see what it would do before it changes anything, run **`preview`** instead of `setup`. To stop it, run **`uninstall`**.

## Settings (`CONFIG` at the top of `Code.gs`)

| Setting | Default | What it does |
|---|---|---|
| `CALENDAR_ID` | `'primary'` | Calendar to write to |
| `PRESHOW_MINUTES` | `30` | Trailers before the movie. AMC says the film starts 25–30 min after the listed time |
| `TMDB_API_KEY` | `''` | Optional free [TMDB key](https://www.themoviedb.org/settings/api) for more accurate runtimes. Safer: leave it empty and add it in **Project Settings → Script Properties** as `TMDB_API_KEY` |
| `RUNTIME_OVERRIDES` | `{}` | Exact runtimes by title, e.g. `{'Avengers: Doomsday': 151}` |
| `DEFAULT_RUNTIME_MINUTES` | `150` | Used when no runtime is found. The event says "(estimated)" |
| `REMOVE_GMAIL_EVENTS` | `true` | Remove Gmail's uneditable duplicate event |
| `PRIVATE` | `true` | Make events private |
| `SHOW_AS_BUSY` | `false` | `false` shows the time as free, like Gmail's own reservation events |
| `RUN_EVERY_MINUTES` | `10` | 1, 5, 10, 15 or 30. Re-run `setup` after changing it |
| `LOOKBACK_DAYS` | `400` | How far back to read AMC emails. Keep it long: tickets are often bought, and cancelled, months ahead |

## How it works

Each run reads emails from `noreply@email.amctheatres.com` from about the last year and groups them by AMC order number. Each email is parsed once and cached, so runs stay fast:

- **Booking emails** ("Your AMC Order Number …", "Your AMC Entourage Order Number …"): it reads the movie, showtime, theatre, address, auditorium, seats and total, and makes sure there's one calendar event for that order. The event is tagged with the order number in a private field, so it's never touched by mistake.
- **"Your A-List Reservation Cancelation"**: the order's event is deleted.
- **"Your Refund Receipt"**: the event is deleted if the refund covers the whole order. A partial refund, such as one ticket out of two, leaves it in place.

Runtimes come from `RUNTIME_OVERRIDES`, then TMDB (if you added a key), then the film's Wikipedia page and Wikidata (no key needed), and otherwise `DEFAULT_RUNTIME_MINUTES`.

A few more details:

- **If you delete an event yourself**, it stays deleted. The script won't put it back.
- **If you already have events that mention "Order 123…"** (say, ones you made by hand), the script links to them instead of adding duplicates, and removes them if that order is cancelled.

## Permissions it asks for

| Permission | Why |
|---|---|
| Read Gmail (read-only) | To read AMC's booking and cancellation emails. It searches only for AMC's sender address |
| Google Calendar | To add, update and remove the movie events |
| Run on a schedule | The 10-minute timer |
| Connect to external services | Runtime lookups on TMDB, Wikipedia and Wikidata. Only the movie title is sent |

It can't send email, and it never contacts AMC.

## Limitations

- Showtimes are read in your calendar's time zone. If you book a theatre in another time zone, check the event.
- It depends on the layout of AMC's emails. If AMC redesigns them, parsing may break and runs will report "No AMC changes." Please open an issue with an anonymized copy of the email.
- Wikipedia and Wikidata list a film's original runtime, so re-releases and extended cuts can be a few minutes off. Brand-new films may not be listed yet. Add a TMDB key or an override for exact runtimes.

## Development

```sh
node test/run.js
```

The tests run `Code.gs` against real AMC emails, with personal details replaced, in `test/fixtures/`, using fake Gmail and Calendar services.

## License

MIT
