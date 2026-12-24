# Setting up your own copy

The app itself is shared: one page, served from GitHub Pages, that everyone
uses. What you set up is the **backend** — an Apps Script deployment that holds
your API key and writes to *your* calendar. Nobody else can reach it, and you
cannot reach anybody else's.

Roughly fifteen minutes, most of it waiting for Google's permission screens.

## What you need

- A Google account, and a calendar you want events written into
- An [Anthropic API key](https://console.anthropic.com/) — reading a message
  costs a fraction of a cent, and it is billed to whoever's key is in the
  script, so this one needs to be yours

## 1. Create the script

1. Go to [script.google.com](https://script.google.com/) → **New project**
2. Delete the `myFunction` stub
3. Paste the whole of [`calendar-backend.gs`](calendar-backend.gs) from this
   repository, and save

## 2. Tell it who you are

**Project Settings** → **Script properties**. Three are required:

| Property | Value |
|---|---|
| `ANTHROPIC_KEY` | your API key |
| `SHARED_SECRET` | any random string — it is the only thing standing between your calendar and the open internet, so make it long |
| `CALENDAR_ID` | the calendar to write into (Calendar → Settings → the calendar → *Integrate calendar* → Calendar ID). Your own is your email address |

Five more are optional. Without them the app still works; it just reads *your*
family's shorthand no better than a stranger would. All are JSON except
`TEMPLATES`:

| Property | Example |
|---|---|
| `PEOPLE` | `["דנה","איתי","נועה"]` — offered as buttons on the confirm screen |
| `PERSON_COLOR` | `{"דנה":"YELLOW","איתי":"PALE_RED"}` — one colour each, so the shared board is readable at a glance. **Easier set from the app**: settings → צבע לכל שם, which writes this property for you |
| `VENUES` | `["מגרש הדשא","אולם הספורט"]` — the real names of places, so a photographed schedule is matched to them rather than transcribed letter by letter |
| `WHOLE_NAMES` | `["בלפור"]` — names whose first letter is part of the name. Hebrew opens words with letters that are also words, so "אימון בבלפור" comes back naming "לפור"; listing the name keeps it whole wherever it lands. Use this rather than `VENUES` when the name is not always a place — the same word can be a coach — since this list only protects the spelling, and the message still decides whether it is the title or the location |
| `TEAMS` | `{"קבוצה א":"איתי","קבוצה ב":"דנה"}` — which age group or squad belongs to whom. See below |
| `TITLES` | `{"סדנת ערכים":"מפגש","הרצאה":"מפגש"}` — when a message contains the phrase, its events get this title, after the child's name. Applied in code, so it always holds. A message listing different activities is the exception: there only events whose own title has the phrase are renamed |
| `TEMPLATES` | free text; `{VENUES}` is replaced by the list above |

Colour names come from `CalendarApp.EventColor`: `PALE_BLUE` (Lavender),
`PALE_GREEN` (Sage), `MAUVE` (Grape), `PALE_RED` (Flamingo), `YELLOW` (Banana),
`ORANGE` (Tangerine), `CYAN` (Peacock), `GRAY` (Graphite), `BLUE` (Blueberry),
`GREEN` (Basil), `RED` (Tomato).

A `TEMPLATES` value looks like this:

```
- אימון כדורגל: "[שם] - אימון ([מגרש])"
  מגרשים אפשריים: {VENUES}
- תור רפואי: "[שם] - [סוג תור]"
```

### `TEAMS` — reading a club roster

A club sends one schedule to every parent, and it names age groups, never
children. Without `TEAMS` such a message is unreadable: there is no way to tell
which of a dozen rows is yours.

```json
{"קבוצה א": "איתי", "קבוצה א צפון": "דנה", "קבוצה ב": "נועה"}
```

Paste the roster into the app and it returns one event per row that belongs to
someone in the table, each already titled `איתי - אימון`. **Rows for groups not
in the table are dropped** — they are other people's children. A group you do
not list is simply never written, so leaving one out is how you opt out of it.

**A group name must match in full.** An age group is often split into squads
that train separately — `קבוצה א צפון`, `קבוצה א מערב` — and a child is in one
of them, or in none. `קבוצה א צפון` is therefore a different group from
`קבוצה א`, not a variation of it: a row for it is written only if you list that
exact name. List plain `קבוצה א` alone and the squad rows are skipped, which is
what you want when your child trains with the age group itself and the squads
are other children's.

So list exactly the groups your children are in, spelled as the club writes
them. Both forms can appear together, pointing at different children.

The group name never appears in the title; it only decides whose event it is.
Anything left on the row — a pitch, a squad number — goes into the note. Roster
rows carry a start time and no end, so each event comes back needing an end time
before it can be written.

Not every roster is a training roster. A club runs workshops, talks and parents'
evenings on the same template. Name those programmes in `TITLES`, and a roster
that mentions one, even only in its header, titles its events accordingly:

```json
{"סדנת ערכים": "מפגש", "הרצאה": "מפגש"}
```

A name used here counts as a family member even if `PEOPLE` does not list it —
`PEOPLE`, `PERSON_COLOR` and `TEAMS` are three partial views of one family, and
the app takes the union. Listing a child in `PEOPLE` as well is clearer, but
nothing breaks if you don't. `testSetup` prints the combined list as
`names in use`, which is what the model is actually given.

`testSetup` also runs a roster through, built from your own groups: three
entries in, exactly one event out. If it returns more, the group names in
`TEAMS` are spelled differently from the way the club writes them.

## 3. Check it before deploying

Run `testSetup` from the editor (you will be asked to grant calendar and
external-request permissions the first time). It prints which properties are
set, the name of the calendar it reached, and the result of parsing a few
sample messages. Anything reported as `MISSING — required` will stop the app
working.

## 4. Deploy

**Deploy** → **New deployment** → type **Web app**.

- **Execute as:** Me
- **Who has access:** **Anyone**

That second one sounds alarming and is not: "anyone" may send a request, but
every request is rejected unless it carries your `SHARED_SECRET`. The app needs
this because it calls the script from a browser page rather than from a signed-in
Google session.

Copy the **Web app URL**. It ends in `/exec` — that exact URL is what the app
wants. The `/dev` one only ever answers to you, and will not work.

## 5. Point the app at it

Open the shared app URL, and on the setup screen enter:

- **כתובת השרת** — the `/exec` URL from the step above
- **סיסמה משותפת** — the `SHARED_SECRET` you chose
- **שם תצוגה** — your name, which appears as the creator of events

Press **התחברות ובדיקה**. It should report the name of your calendar and the
backend version. All three are stored on that device only — each phone in the
household enters them once.

Then install it: Chrome's menu → **Add to Home screen**. It opens without
browser chrome, works offline, and appears in the Android share sheet so a
message or a photo can be sent to it straight from WhatsApp.

## Updates

**The app updates itself.** Everyone loads the same page, so a change pushed to
this repository reaches every household. On a phone it arrives through the
service worker: settings → **בדיקת עדכון**, or close the app fully and reopen it
twice. Give it ten minutes after a push — GitHub's CDN serves the old worker for
up to that long, and the update check will tell you plainly when that is what is
happening.

**The backend does not.** It lives in your Apps Script project, so when
`calendar-backend.gs` changes here, pull and re-paste it, then **Deploy** →
**Manage deployments** → edit the existing one → **New version**. Editing the
existing deployment keeps your URL; creating a *new* deployment gives you a new
URL and the app will stop reaching you.

The header shows `· vN` — the backend version actually running. The app version
is in settings. If a change does not seem to have landed, those two numbers say
which half is behind.

## If something goes wrong

| What you see | Usually means |
|---|---|
| `אין תקשורת עם השרת` | the URL is wrong, the deployment is not set to *Anyone*, or the script is failing to load — open the `/exec` URL in a browser and read the error |
| `הסיסמה המשותפת שגויה` | `SHARED_SECRET` does not match what the app has |
| `תשובה לא תקינה מהשרת` | the URL points at something that is not this script |
| Events land in the wrong calendar | `CALENDAR_ID` — check it in `testSetup`'s output |
| Names appear with no colour | the title is not being written as `שם - ...`, so there is no name to match a colour against. Check `testSetup`'s `names in use` line |
| A roster comes back as one event, or as a question | `TEAMS` is unset, so there is no table saying which group is whose. `testSetup` reports it |
| A roster row is missing | its group is not in `TEAMS`, spelled as the club writes it. Check `testSetup`'s `TEAMS` line against the message |
| A roster comes back as every entry, with names that look guessed | the roster rules were dropped. Run `testSetup`: its roster test should return exactly one event. Check `TEAMS` is read, and that the group spellings match the message |
