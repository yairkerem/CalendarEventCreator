/**
 * Family Calendar backend  —  Google Apps Script
 * Deploy as: Web app  |  Execute as: Me  |  Who has access: Anyone
 *
 * Script Properties required (Project Settings > Script Properties):
 *   ANTHROPIC_KEY   your Anthropic API key
 *   SHARED_SECRET   any random string; the app sends it with every request
 *   CALENDAR_ID     the ID of the ONE board events are written to
 */

const PROPS = PropertiesService.getScriptProperties();
const TZ = 'Asia/Jerusalem';
/* Reading a photograph is where the model tiers actually separate: Haiku 4.5
 * misread a photographed training schedule that Sonnet 5 got right, so photos
 * go to the stronger model. Typed text stays on Haiku, which handles it well
 * and keeps the common path fast — that is the path used many times a day.
 * To put everything on Sonnet 5, point both constants at it. */
const MODEL_TEXT  = 'claude-haiku-4-5-20251001';
const MODEL_IMAGE = 'claude-sonnet-5';

const HE_DAYS = ['יום ראשון','יום שני','יום שלישי','יום רביעי','יום חמישי','יום שישי','שבת'];

// ---------- per-deployment configuration ----------
/* None of this lives in the code. Every family running this app has its own
 * Apps Script deployment and its own calendar, and this file is identical for
 * all of them — which is what lets it sit in a public repository without ever
 * holding anyone's children's names.
 *
 * Set these in Project Settings > Script Properties. All five are optional:
 * without them the app still reads messages and writes events, it just loses
 * the hints that make it good at one particular family's shorthand.
 * testSetup() reports what is missing, and SETUP.md walks through it.
 *
 *   PEOPLE        ["דנה","איתי","נועה"]
 *   PERSON_COLOR  {"דנה":"YELLOW","איתי":"PALE_RED"}
 *   VENUES        ["מגרש הדשא","אולם הספורט"]
 *   WHOLE_NAMES   ["בלפור"] — names whose first letter is part of the name
 *   TEAMS         {"קבוצה א":"איתי","קבוצה ב":"דנה"} — age group -> whose it is
 *   TITLES        {"סדנת ערכים":"מפגש"} — phrase in a message -> event title
 *   TEMPLATES     free text; {VENUES} is replaced by the list above
 */
function cfgJson(name, fallback) {
  const raw = PROPS.getProperty(name);
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch (err) {
    /* A typo in a property earns a loud failure. Falling back quietly would
       mean a whole season written in the wrong colour before anyone noticed. */
    throw new Error('Script Property ' + name + ' is not valid JSON: ' + err);
  }
}

/** Names offered as buttons on the confirm screen. They travel only in the
 *  reply to `ping`, which is behind the shared secret. */
function people() { return cfgJson('PEOPLE', []); }

/* One colour per person, so a shared board can be read at a glance — whose
 * week is whose, without reading a single title. Keyed by the same names the
 * app offers as buttons, and matched against the "[name] - " prefix those
 * buttons write into the title.
 *
 * Values are the constant names from CalendarApp.EventColor. The eleven
 * available are PALE_BLUE (Lavender), PALE_GREEN (Sage), MAUVE (Grape),
 * PALE_RED (Flamingo), YELLOW (Banana), ORANGE (Tangerine), CYAN (Peacock),
 * GRAY (Graphite), BLUE (Blueberry), GREEN (Basil), RED (Tomato).
 *
 * An event with nobody's name — אסיפת הורים, a family meal — is left alone and
 * keeps the board's own colour, which reads as "this one is everyone's". */
function personColor() { return cfgJson('PERSON_COLOR', {}); }

/* The places events actually happen. A photographed schedule is where a proper
 * noun comes back as a near-miss — the letters are read one at a time with
 * nothing to check them against — so the model is given the real list and told
 * to land on it rather than transcribe what the pixels seemed to say. */
function venues() { return cfgJson('VENUES', []); }

/* Names that open with a letter which is also a word — בלפור, לביא — so the
 * letter is not read as "at" or "to" and written away: "אימון בבלפור" came back
 * naming the place "לפור". Deliberately separate from VENUES, because such a
 * name is not always a place: the same word can be a coach, and then it belongs
 * in the title rather than the location. This list only protects the spelling;
 * where the name goes is still read from the message. */
function wholeNames() { return cfgJson('WHOLE_NAMES', []); }

/* Age groups and squads, each mapped to the family member who is in it —
 * {"קבוצה א":"איתי"}. A club roster names groups, never children: it is one
 * message sent to every parent, and the row that matters is identified only by
 * the group. Without this table such a message is unreadable; with it, each
 * row either belongs to someone here or is somebody else's child.
 *
 * Keys match a row's group in full, never as a prefix. One age group is often
 * split into squads — "קבוצה א צפון", "קבוצה א מערב" — training at their own
 * times, and a child is in one of them or in none. Treating the squad rows as
 * belonging to the plain age group would write an event for every squad in the
 * year, week after week, so a squad counts only when it is listed by name. */
function teams() { return cfgJson('TEAMS', {}); }

/** Group names, longest first — presentation only, since matching is exact.
 *  A squad reads better listed above the age group it extends. */
function teamNames() {
  return Object.keys(teams()).sort(function (a, b) { return b.length - a.length; });
}

/** Title patterns for the events this family actually has. {VENUES} is
 *  replaced by the venue list, so the two stay in step. */
function templates() {
  return String(PROPS.getProperty('TEMPLATES') || '')
    .replace('{VENUES}', venues().join(' / '));
}

// ---------- entry point ----------
function doPost(e) {
  try {
    const req = JSON.parse(e.postData.contents);

    if (req.secret !== PROPS.getProperty('SHARED_SECRET')) {
      return json({ ok: false, error: 'unauthorized' });
    }

    switch (req.action) {
      /* "file" since a scan can be a PDF; "image" is what an older app sends */
      case 'parse':  return json(parseText(req.text, req.file || req.image, req.history));
      case 'amend':  return json(amendEvent(req.event, req.text, req.history, req.source));
      case 'day':    return json(dayEvents(req.date));
      case 'create': return json(createEvent(req.event, req.user));
      case 'update': return json(updateEvent(req.id, req.scope, req.event, req.user));
      case 'delete': return json(deleteEvent(req.id, req.scope));
      case 'colors': return json(colorSetting(req.colors));
      case 'ping':   return json({
        ok: true,
        calendar: calendar().getName(),
        version: BACKEND_VERSION,
        /* Derived, not the raw property: a child named only in TEAMS or only
           in PERSON_COLOR still gets a button. */
        people: knownPeople(),
        colors: personColor()
      });
      default:       return json({ ok: false, error: 'unknown action' });
    }
  } catch (err) {
    return json({ ok: false, error: String(err) });
  }
}

/* Bump on every deploy. `ping` reports it, so the app can prove which build is
 * actually live instead of guessing from behaviour. */
const BACKEND_VERSION = 65;

/* A term's timetable is a long list, so the ceiling is high. It is still a
 * ceiling: past this the message is more likely to have been misread than to
 * really hold that many events. Whatever is over it is reported rather than
 * dropped quietly — someone handing over a schedule expects all of it. */
const MAX_EVENTS = 30;

/* A weekly series is written once and then belongs to everyone looking at the
 * board. Two years is longer than any season, and short enough that a slip of
 * the finger in the year field cannot bury the calendar. */
const MAX_SERIES_DAYS = 730;

/* How far recolorExisting() reaches. Back far enough to cover the season just
 * gone, forward far enough to cover a series already written. */
const RECOLOR_BACK  = 180;
const RECOLOR_AHEAD = 400;

function json(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

/* Which colour belongs to whom is a fact about the calendar, not about a
 * phone: an event written from one device has to come out the same colour as
 * one written from another, or the board stops being readable at a glance.
 * So the app edits it here rather than keeping its own copy, and every device
 * picks the change up on its next ping.
 *
 * Behind the shared secret, like everything else — anyone holding it can
 * already write events into this calendar, so colouring them is no wider a
 * power than they had.
 *
 * @param {?Object} next name -> EventColor constant name. Omitted to read.
 */
function colorSetting(next) {
  if (next === undefined || next === null) return { ok: true, colors: personColor() };
  if (typeof next !== 'object' || Array.isArray(next)) {
    return { ok: false, error: 'colors must be an object' };
  }

  const clean = {};
  for (const name in next) {
    const who = String(name).trim();
    const color = String(next[name] || '').trim();
    if (!who || !color) continue;          // dropped entirely = back to no colour

    /* An unknown constant would be stored happily and then silently fail at
       every write, which is the kind of fault that is noticed a season late. */
    if (!CalendarApp.EventColor[color]) {
      return { ok: false, error: 'unknown colour: ' + color };
    }
    clean[who] = color;
  }

  PROPS.setProperty('PERSON_COLOR', JSON.stringify(clean));
  return { ok: true, colors: clean };
}

function calendar() {
  const cal = CalendarApp.getCalendarById(PROPS.getProperty('CALENDAR_ID'));
  if (!cal) throw new Error('calendar not found or not editable');
  return cal;
}

// ---------- step 1: free text and/or image -> structured event ----------
/* What an event is made of. Repetition is deliberately not part of this set:
 * it is a property of the series rather than of the occurrence, and the app
 * keeps it under the user's own hand. See AMEND_TOOL. */
const BASE_FIELDS = {
  title:      { type: 'string' },
  date:       { type: 'string', description: 'yyyy-MM-dd' },
  bareWeekday:{ type: 'string',
                description: 'שם היום שנאמר בלי תאריך מפורש ובלי המילה מחר, למשל "רביעי". ריק אחרת' },
  bareYear:   { type: 'boolean',
                description: 'true כאשר נאמרו יום וחודש בלי שנה, למשל "29/11"' },
  allDay:     { type: 'boolean',
                description: 'true כשהאירוע נמשך יום שלם או כמה ימים ולא נמסרו שעות' },
  endDate:    { type: 'string',
                description: 'yyyy-MM-dd — היום האחרון של אירוע רב-יומי, כולל. ריק ליום אחד' },
  wholeWeek:  { type: 'boolean',
                description: 'true כשההודעה אומרת שבוע שלם, למשל "כל השבוע של 29/11"' },
  start:      { type: 'string', description: 'HH:mm בשעון 24' },
  end:        { type: 'string', description: 'HH:mm בשעון 24. ריק כאשר לא נמסרה שעת סיום' },
  location:   { type: 'string' },
  needsEnd:   { type: 'boolean' },
  needsTitle: { type: 'boolean' },
  needsLocation: { type: 'boolean',
                description: 'true כשהמיקום נקרא מתמונה ואינו שם מוכר — כלומר עלול להיות משובש' },
  note:       { type: 'string' }
};

const EVENT_FIELDS = Object.assign({}, BASE_FIELDS, {
  /* Per event, because one message can revise several — "האימונים של איתי
     עוברים לשש, והמשחק של נועה נדחה לראשון" is two edits to two entries, and
     a single findText at the top level can only ever describe one of them.
     Deliberately not in BASE_FIELDS: a typed correction is about the event
     already on screen and has nothing to search for. */
  findText:   { type: 'string',
                description: 'מילות זיהוי של האירוע הקיים שאותו האירוע הזה מעדכן, כאשר intent=update' },
  findDate:   { type: 'string',
                description: 'yyyy-MM-dd — התאריך שבו האירוע הזה קיים כרגע, לפני השינוי' },
  repeat:     { type: 'string', enum: ['none', 'weekly'],
                description: 'weekly כאשר ההודעה אומרת שהאירוע חוזר כל שבוע. ברירת המחדל none' },
  repeatUntil:{ type: 'string',
                description: 'yyyy-MM-dd — היום האחרון של הסדרה, רק כשנאמר עד מתי. ריק אחרת' },
  /* Reported, never matched by the model: four attempts at wording could not
     stop it reading "<group> מזרח" as the plain group with a detail attached.
     It transcribes the line; the code decides whose it is. */
  group:      { type: 'string',
                description: 'בלוז של מועדון: שורת שם הקבוצה של הפריט הזה, בדיוק כפי שהיא כתובה בהודעה, עם כל מילה נוספת שבה. אל תקצר ואל תשמיט. ריק כשההודעה אינה לוז' }
});

/**
 * The model is given exactly one tool and forced to call it, so it cannot
 * answer in prose. Before this, a chatty reply ("I need more information…")
 * reached JSON.parse and crashed the whole request; now "I need more
 * information" is a first-class outcome — status:'question'.
 *
 * One message can describe several events — a weekly training schedule is the
 * ordinary case — so `events` is an array. That is the one piece of nesting
 * here: everything inside an event is still a flat scalar, because nested
 * objects and nullable types are where hand-written schemas start disagreeing
 * with the model. Everything that describes the message as a whole (status,
 * intent, the edit target) stays at the top level, where it belongs.
 */
const EVENT_TOOL = {
  name: 'submit',
  description: 'מחזיר את כל האירועים שבהודעה, או שאלת הבהרה אחת כאשר חסר מידע קריטי.',
  input_schema: {
    type: 'object',
    properties: {
      status: {
        type: 'string',
        enum: ['event', 'question'],
        description: 'question רק כשאי אפשר לבנות אף אירוע בלי תשובה נוספת'
      },
      question: {
        type: 'string',
        description: 'שאלה אחת קצרה בעברית. ריק כאשר status=event'
      },
      options: {
        type: 'array',
        items: { type: 'string' },
        description: 'כשלשאלה יש מספר קטן של תשובות קבועות — 2 עד 4 — התשובות עצמן, כל אחת קצרה. ריק בשאלה פתוחה'
      },
      intent:     { type: 'string', enum: ['create', 'update', 'delete', 'copy'] },
      copyFrom:   { type: 'string',
                    description: 'yyyy-MM-dd — יום כלשהו בשבוע שממנו מעתיקים, כאשר intent=copy' },
      copyTo:     { type: 'string',
                    description: 'yyyy-MM-dd — יום כלשהו בשבוע שאליו מעתיקים, כאשר intent=copy' },
      findText:   { type: 'string', description: 'מילות זיהוי של האירוע הקיים, כאשר intent=update או intent=delete' },
      findDate:   { type: 'string', description: 'התאריך שבו האירוע קיים כרגע לפני השינוי, בפורמט yyyy-MM-dd' },
      events: {
        type: 'array',
        description: 'אירוע אחד לכל מופע בהודעה, מסודרים מהמוקדם למאוחר. ריק כאשר status=question',
        items: {
          type: 'object',
          properties: EVENT_FIELDS,
          required: ['title', 'date', 'start']
        }
      }
    },
    required: ['status']
  }
};

/* Shared between `parse` and `amend`. A correction that read dates by
 * different rules than the parse it is correcting would be its own bug. */
function DATE_RULES() {
  const today = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd');
  const year  = Number(today.slice(0, 4));
  const weekday = HE_DAYS[new Date(
    Utilities.formatDate(new Date(), TZ, 'yyyy/MM/dd')
  ).getDay()];

  /* Sunday of the week we are in. Handing the model the actual dates of this
     week and the next is the whole point: every date bug so far has come from
     asking it to do calendar arithmetic, and "לשבוע הבא" on top of "the next
     occurrence of Sunday" quietly shifted a whole schedule a week late. */
  const sunday = plusDays(today, -new Date(
    Utilities.formatDate(new Date(), TZ, 'yyyy/MM/dd')
  ).getDay());

  return [
    'כללי תאריך:',
    '- היום הוא ' + today + ' (' + weekday + ').',
    '- שבוע מתחיל ביום ראשון ומסתיים בשבת.',
    weekLine('השבוע הזה', sunday),
    weekLine('השבוע הבא', plusDays(sunday, 7)),
    nextEachDay(today, new Date(
      Utilities.formatDate(new Date(), TZ, 'yyyy/MM/dd')
    ).getDay()),
    '- קח תאריכים מהטבלאות האלה. אל תחשב אותם בעצמך.',
    '- "הקרוב" או "הזה" אחרי שם יום — אותה משמעות בדיוק: היום הקרוב שיגיע.',
    '  "בשישי הקרוב", "בשישי הזה", "ביום שני הזה" = בדיוק השורה',
    '  "המופע הקרוב הבא". אל תוסיף עליה שבוע.',
    '  אבל "השבוע הזה" הוא חלון שבוע ולא יום — ראה את הכלל הבא.',
    '- ביטוי שחל על כל ההודעה קובע את חלון השבוע של כל הימים שמופיעים אחריו.',
    '  קרא אותו פעם אחת, קח את התאריכים מהשורה שלו, ואל תוסיף עליהם עוד שבוע:',
    '  "השבוע" או "השבוע הזה" = השורה "השבוע הזה", כלומר השבוע שמתנהל כרגע,',
    '    זה שהיום נמצא בתוכו. לא השבוע שאחריו.',
    '  "שבוע הבא" או "לשבוע הבא" = השורה "השבוע הבא".',
    '- כשיש חלון שבוע כזה, כל יום ברשימה נלקח מאותו חלון, גם אם הוא נופל מחר,',
    '  והשאר את bareWeekday ריק.',
    '- יום שכבר עבר עובר ליום המקביל בשבוע שאחרי החלון. אירוע נקבע קדימה ולא',
    '  אחורה, ולכן תאריך שנגזר משם של יום לעולם אינו לפני היום.',
    '  היום עצמו עדיין נחשב בתוך החלון, לא כיום שעבר.',
    '  דוגמה: היום יום רביעי, "השבוע ביום שני" = יום שני של השבוע הבא.',
    '- יום בשבוע בלי תאריך ובלי חלון שבוע = המופע הקרוב הבא של אותו יום,',
    '  אף פעם לא היום עצמו. אם היום שנאמר הוא היום הנוכחי, הכוונה לשבוע הבא.',
    '  במקרה הזה בלבד מלא גם bareWeekday בשם היום.',
    '  אם נאמר תאריך מפורש, או "מחר", או "היום" — השאר את bareWeekday ריק.',
    '- "מחר" = היום הבא.',
    '- טווח תאריכים בראש ההודעה — "לתאריכים 27.12 עד 1.1.27", "לשבוע 5-11.1" —',
    '  הוא חלון, בדיוק כמו "השבוע הבא": כל שם יום שמופיע אחריו נלקח מתוך הטווח',
    '  הזה, גם אם הוא נופל מחר, והשאר את bareWeekday ריק. אל תחזיר תאריך שנמצא',
    '  מחוץ לטווח, ואל תוסיף עליו שבוע. טווח כזה גובר על "המופע הקרוב הבא".',
    '- רשימת ימים באותה הודעה שייכת לשבוע אחד, לא לימים מפוזרים על פני חודש.',
    '- שמות ימים מקוצרים או עם שגיאת כתיב ("יום חמיש", "יום ג") — פרש לפי',
    '  הכוונה הברורה, אל תשאל עליהם.',
    '- תאריך בלי שנה ("29/11") = המופע הקרוב הבא של אותו יום וחודש,',
    '  בדיוק כמו שם של יום שכבר עבר: אם התאריך עדיין לא עבר — שנת ' + year + ',',
    '  ואם כבר עבר — שנת ' + (year + 1) + '. היום עצמו נחשב כאילו לא עבר.',
    '  סמן bareYear=true בכל מקרה כזה, גם כשהשנה שבחרת היא הנוכחית.',
    '  כשנאמרה שנה מפורשת — השאר bareYear ריק וקח את השנה שנאמרה.',
    '- אירוע שנמשך יום שלם ולא נמסרו בו שעות — טיול, מחנה, חופשה, נסיעה,',
    '  יום ספורט, שבתון — סמן allDay=true והשאר start ו-end ריקים.',
    '- אירוע רב-יומי ("12-14/11", "מ-20/12 עד 24/12"): date = היום הראשון,',
    '  endDate = היום האחרון וכולל אותו. ליום אחד — השאר endDate ריק.',
    '- שעה מפורשת גוברת: אם נאמרה שעה, זה אינו אירוע של יום שלם.',
    '- "כל השבוע של 29/11", "כל השבוע הבא", "השבוע כולו" = שבוע שלם:',
    '  סמן wholeWeek=true וגם allDay=true, ותן ב-date יום כלשהו מאותו שבוע —',
    '  התאריך או היום שנאמר. אל תחשב בעצמך את תחילת השבוע ואת סופו:',
    '  האפליקציה מותחת את זה מיום ראשון עד שבת. השאר endDate ריק.',
    '- לפני שאתה מחזיר תאריך, מצא אותו בטבלה למעלה וודא שהיום בשבוע שלו הוא',
    '  באמת היום שנאמר. אם לא — התאריך שגוי, תקן אותו.'
  ];
}

/** "- השבוע הבא: יום ראשון 2026-08-30, יום שני 2026-08-31, …" */
function weekLine(label, sundayIso) {
  const days = [];
  for (let i = 0; i < 7; i++) days.push(HE_DAYS[i] + ' ' + plusDays(sundayIso, i));
  return '- ' + label + ': ' + days.join(', ') + '.';
}

/**
 * The answer to "which שישי" without any week to pick first. The two week rows
 * still leave a step — decide the row, then read it — and a Wednesday message
 * saying "בשישי הקרוב" came back a week late. This is the lookup itself.
 */
function nextEachDay(todayIso, todayDow) {
  const days = [];
  for (let i = 0; i < 7; i++) {
    let ahead = (i - todayDow + 7) % 7;
    if (ahead === 0) ahead = 7;          // never today, same as the rule below
    days.push(HE_DAYS[i] + ' ' + plusDays(todayIso, ahead));
  }
  return '- המופע הקרוב הבא של כל יום (אף פעם לא היום עצמו): ' + days.join(', ') + '.';
}

/* Also shared between `parse` and `amend`. A bare 1 to 7 is read as the
 * afternoon: in this family's messages "ב-5" is five in the afternoon, and
 * almost nothing starts at five in the morning. This reverses the earlier rule,
 * which read such an hour literally; reading it literally was predictable and
 * wrong nearly every time, and the confirm screen shows the hour either way.
 * 8 to 12 are still read as said, and any stated part of the day wins. */
function TIME_RULES() {
  return [
    'כללי שעה:',
    '- כל השעות בפורמט HH:mm בשעון 24.',
    '- שעה 1 עד 7 שנאמרה בלי ציון חלק היום היא אחר הצהריים או ערב:',
    '  "ב-3" = 15:00, "ב-5" = 17:00, "ב-4:30" = 16:30. כך נאמרות השעות האלה',
    '  בהודעות במשפחה, וכמעט אף אירוע אינו מתחיל בשעות האלה בבוקר.',
    '- שעה 8 עד 12 בלי ציון נקראת כפי שנאמרה: "בשעה 8" = 08:00, "ב-12" = 12:00.',
    '- ציון מפורש גובר תמיד, לשני הכיוונים: "בערב", "אחה"צ", "אחר הצהריים",',
    '  "בלילה", "בבוקר", "לפנות בוקר", PM/AM. "5 בבוקר" = 05:00, "8 בערב" = 20:00,',
    '  "3 אחה"צ" = 15:00, "7 בבוקר" = 07:00.',
    '- שעה שנכתבה כבר בשעון 24 ("15:00", "16:30") נשארת כפי שהיא.',
    '- נקודה משמשת גם היא כמפריד שעה: "15.15" = 15:15, "16.45" = 16:45.',
    '  אבל צירוף של יום וחודש נשאר תאריך: "27.12", "1.1.27" הם תאריכים ולא שעות.',
    '  ההקשר מכריע: בשורה שכבר יש בה שם יום, המספר הזה הוא השעה; בכותרת של',
    '  טווח תאריכים הוא תאריך. מספר שאינו שעה תקינה (27.12) אינו שעה.',
    '- טווח ("16:30 - 18:00") הוא שעת התחלה ושעת סיום של אותו אירוע.',
    '- בטווח, ציון חלק היום שנאמר בצד אחד חל גם על הצד השני:',
    '  "4:45 אחר הצהריים עד 6:00" = 16:45 עד 18:00, ולא עד 06:00.',
    '  "מ-8 בבוקר עד 10" = 08:00 עד 10:00.',
    '- שעת סיום שיוצאת מוקדמת משעת ההתחלה באותו טווח היא סימן שהפירוש שגוי.',
    '  קרא את הסיום באותו חלק יום כמו ההתחלה, אלא אם נאמר במפורש שהאירוע',
    '  נמשך אל תוך הלילה.'
  ];
}

/* A club roster is a different shape of message from everything else the app
 * reads: many entries, each a day, a group and a time, and most of them
 * somebody else's child.
 *
 * These rules ask only for transcription. Deciding which entry belongs to
 * whom was asked of the model across four versions and it would not hold —
 * "<group> מזרח" kept being read as the plain group with a detail attached —
 * so applyTeams does it in code and the model is no longer told the table or
 * asked to skip anything. Still gated on TEAMS: with no table there is
 * nothing to filter with, and a roster is better left to the ordinary rules
 * than cut up by a half-configured one. */
function ROSTER_RULES() {
  if (!teamNames().length) return [];

  return [
    'לוז קבוצות:',
    '- לוז של מועדון הוא הודעה שחוזרת בה אותה שלישייה: יום, שם קבוצה ושעה.',
    '  השלישייה הזאת היא פריט אחד, והיא כמעט תמיד פרושה על שלוש שורות נפרדות,',
    '  לרוב עם שורה ריקה בין פריט לפריט. גם כשהכול בשורה אחת זה אותו דבר.',
    '  בתוך פריט: השורה עם שם היום היא היום, השורה שנראית כמו שעה היא השעה,',
    '  והשורה שנותרה — זו שאינה יום ואינה שעה — היא שם הקבוצה.',
    '  דוגמה לפריט אחד, שלוש שורות:',
    '    יום ראשון',
    '    קבוצה א צפון',
    '    15.15',
    '- החזר אירוע אחד לכל פריט בלוז, בלי יוצא מן הכלל. אל תדלג על אף פריט,',
    '  גם אם נראה לך שהוא אינו שייך למשפחה הזאת. הסינון נעשה אחריך, בקוד.',
    '- בכל אירוע כזה מלא את השדה group בשורת שם הקבוצה, בדיוק כפי שהיא כתובה',
    '  בהודעה: כל המילים, באותו סדר, בלי לתקן ובלי להשמיט. "קבוצה א מזרח"',
    '  נשאר "קבוצה א מזרח" ולא הופך ל"קבוצה א". זה השדה שעליו נעשה הסינון,',
    '  ומילה חסרה בו תיצור אירוע לילד של מישהו אחר.',
    '- אל תכניס את שם הקבוצה לכותרת ואל תשים חלק ממנו ב-note או ב-location.',
    '  הוא שייך ל-group בלבד.',
    '- אל תשים שם של בן משפחה בכותרת של פריט לוז. הכותרת היא שם הפעילות בלבד:',
    '  קח אותו מכותרת הלוז או מהפריט, וכשאין שם אחר — "אימון". הקוד יוסיף את',
    '  השם הנכון לפי טבלת הקבוצות.',
    '- לא כל לוז הוא לוז אימונים. כשכותרת הלוז או הפריט מזכירה פעילות שמופיעה',
    '  בתבניות השמות שלמעלה — קח את השם מהתבנית, גם אם הפעילות אינה אימון.',
    '  התבניות גוברות על ברירת המחדל "אימון", ולא להפך.',
    '- שורה רביעית בפריט, מעבר ליום, לשם הקבוצה ולשעה — הערה, שם מגרש — נכנסת',
    '  ל-note. זה חל רק על שורה נוספת שלמה, לעולם לא על מילה משם הקבוצה.',
    '- לפריט בלוז יש שעת התחלה בלבד. השאר end ריק וסמן needsEnd=true.'
  ];
}

/* Whose roster entry is this — decided here, not by the model.
 *
 * Four rounds of prompt wording could not stop the model claiming entries it
 * had been told to skip: it read "<group> מזרח" as the plain group training
 * somewhere else, and once matched "<group> א" to "<group> ב". A roster of
 * five entries came back as five events, every one plausible, two of them
 * other people's children. Comparing two strings is not a judgement call, so
 * it stopped being one: the model transcribes the group line, this decides.
 *
 * Only ever removes events, and only when TEAMS is set and the model actually
 * reported a group — anything that is not a roster passes through untouched.
 */
function applyTeams(list) {
  const map = teams();
  const empty = { kept: list, dropped: 0 };
  if (!Object.keys(map).length) return empty;
  if (!list.some(function (e) { return e.group; })) return empty;

  const owner = {};
  Object.keys(map).forEach(function (g) { owner[groupKey(g)] = map[g]; });

  const kept = [];
  let dropped = 0;
  list.forEach(function (ev) {
    const line = ev.group;
    delete ev.group;                      // never travels to the app
    if (!line) { kept.push(ev); return; } // not a roster entry
    const name = owner[groupKey(line)];
    if (!name) { dropped++; return; }     // somebody else's child
    /* The model picks the owner too, and picked wrong often enough to matter.
       Whatever it wrote, the table decides. */
    ev.title = name + ' - ' + (withoutTag(ev.title) || 'אימון');
    kept.push(ev);
  });
  return { kept: kept, dropped: dropped };
}

/* Titles that are fixed by a phrase, applied in code so that they always hold.
 * A TEMPLATES line is advice the model weighs; an entry here is not. */
function titleMap() { return cfgJson('TITLES', {}); }

/** The longest TITLES phrase found in `text`, as { at, length, title }, or null. */
function findPhrase(text) {
  const hay = groupKey(text);
  const map = titleMap();
  let best = null;
  Object.keys(map).forEach(function (phrase) {
    const key = groupKey(phrase);
    const at = key ? hay.indexOf(key) : -1;
    if (at === -1 || (best && best.length >= key.length)) return;
    best = { at: at, length: key.length, title: String(map[phrase]).trim() };
  });
  return best && best.title ? best : null;
}

/** Gives an event its fixed title, keeping whoever it belongs to. */
function retitle(ev, title) {
  ev.title = personTag(ev.title) + title;
  ev.needsTitle = false;
}

/* The phrase is often only in the header, so new events take their title from
 * the whole message. The exception is a message listing different activities:
 * there each event answers for its own title, which toEvent has already
 * settled, and a doctor's appointment beside a workshop keeps its name. */
function applyTitles(list, said, isRoster) {
  const hit = findPhrase(said);
  if (!hit || !list.length) return;
  const first = withoutTag(list[0].title);
  const alike = list.every(function (ev) { return withoutTag(ev.title) === first; });
  if (isRoster || alike) list.forEach(function (ev) { retitle(ev, hit.title); });
}

/* Search terms get the same substitution: the calendar holds the fixed title,
 * so looking for the phrase the message used would find nothing. */
function searchTerms(text) {
  const hit = findPhrase(text);
  // already substituted, when the title itself contains the phrase
  if (!hit || groupKey(text).indexOf(groupKey(hit.title)) !== -1) {
    return String(text || '').trim();
  }
  // same length as groupKey's output, so the position carries over
  const raw = String(text).replace(/[\u200e\u200f\u2066-\u2069\u202a-\u202e]/g, '')
    .trim().replace(/[\s\u00a0]+/g, ' ');
  return (raw.slice(0, hit.at) + hit.title + raw.slice(hit.at + hit.length)).trim();
}

/* Group names are compared folded: a phone paste carries invisible bidi marks,
 * a club writes one space or three, and a final letter may or may not be the
 * final form. None of that makes it a different group. */
function groupKey(text) {
  return foldHe(text).replace(/[\s\u00a0]+/g, ' ').trim().toLowerCase();
}

function CONTENT_RULES() {
  return [
    'כללי תוכן:',
    '- תמיד החזר כותרת. לעולם אל תשאיר את title ריק.',
    '- אם הכותרת ודאית — סמן needsTitle=false.',
    '  אם היא ניחוש סביר — החזר אותה בכל זאת וסמן needsTitle=true.',
    '  המשתמש רואה כל כותרת ומאשר אותה לפני היצירה, ולכן הצעה עדיפה על שאלה.',
    '- הוסף שם של אדם לכותרת רק כשההודעה באמת מציינת אותו.',
    '  אחרת תאר את האירוע עצמו: "אסיפת הורים", "ארוחה משפחתית", "תור לרופא".',
    '- כשמוזכר בהודעה אחד מבני המשפחה, הכותרת מתחילה בשמו ואחריו " - ":',
    '  "דנה - חוג ריקוד", "איתי - אימון". לא "אימון איתי", לא "אימון של איתי"',
    '  ולא "אימון - איתי". בן המשפחה שהוזכר לא נשמט מהכותרת לעולם.',
    '- רק שם מרשימת בני המשפחה בא לפני " - ". שם של כל אדם אחר — רופא, מאמן,',
    '  מארח, חבר — נשאר בתוך הכותרת, בצורה שבה ההודעה אמרה אותו: "איתי תור',
    '  למשה" = "איתי - תור למשה", ולעולם לא "משה - תור".',
    '- מילים שמתארות את ההודעה ולא את האירוע לא נכנסות לכותרת לעולם:',
    '  לוז, לו"ז, לו״ז, לוח זמנים, סדר יום, מערכת שעות, עדכון, תזכורת, הודעה.',
    '  הן כותרת של ההודעה, לא של מה שקורה ביומן.',
    '  "לוז אימונים לשבוע הבא" עם שורה של יום ראשון הוא אירוע בשם "אימון",',
    '  לא "לוז אימונים". קרא מהשורה של האירוע עצמו מה מתרחש בו.',
    /* Each of these is a hint about one family, and a deployment that has not
       been told about that family must not be handed an empty list to reason
       about — "the known venues are ." is worse than saying nothing. */
    ...(knownPeople().length
        ? ['- בני המשפחה, כשהם מוזכרים: ' + knownPeople().join(', ')] : []),
    ...(wholeNames().length ? [
      '- השמות האלה נכתבים במלואם, והאות הראשונה היא חלק מהשם: ' +
        wholeNames().join(', ') + '.',
      '  אל תוריד את האות הראשונה ואל תקרא אותה כמילת יחס.',
      '  שם כזה יכול להיות מקום ויכול להיות אדם — מאמן, מורה, רופא — ולכן שים',
      '  אותו במקום שבו ההודעה שמה אותו: בכותרת כשמדובר באדם, ב-location',
      '  כשמדובר במקום. אל תכריח אותו לאחד מהם.'
    ] : []),
    ...(templates()
        ? ['- תבניות שמות מקובלות, כשהן מתאימות:' + templates()] : []),
    ...(venues().length ? [
      '- מיקום: המקומות המוכרים הם ' + venues().join(' / ') + '.',
      '  כשמה שנקרא דומה לאחד מהם — החזר את השם המדויק מהרשימה, גם אם בהודעה',
      '  או בתמונה הוא כתוב אחרת או עם שגיאת כתיב. שם מוכר עדיף על תעתיק מילולי.',
      '  זה חשוב במיוחד בתמונה: שם מקום מצולם חוזר עם אותיות מוחלפות,',
      '  ואין לתקן אותו לפי הצורה שנראתה אלא לפי הרשימה.',
      '  כשהמקום אינו אחד מהם — החזר אותו כפי שנאמר, בלי לכפות עליו שם מהרשימה.',
      '- שם מקום יכול להתחיל באות ב׳ או ל׳ שהיא חלק מהשם עצמו, למשל "בלפור".',
      '  אל תוריד אותה ואל תקרא אותה כמילת יחס: המיקום הוא "בלפור", לא "לפור".',
      '  אותו כלל חל על שם המקום בתוך הכותרת.'
    ] : []),
    '- כשהמיקום נקרא מתמונה ואינו אחד המקומות המוכרים — סמן needsLocation=true.',
    '  שם מקום לא מוכר שנקרא מצילום עלול לחזור עם אות מוחלפת, ואין ממה לוודא',
    '  אותו. סמן אותו כדי שהמשתמש יבדוק, במקום להחזיר ניחוש כאילו הוא ודאי.',
    '  מיקום שהוקלד כטקסט, או מגרש מוכר, אינו צריך את הסימון הזה.',
    '- location ו-note יכולים להיות ריקים.'
  ];
}

/**
 * @param {string}  text     free-form text (may be empty when an image is sent)
 * @param {Object=} file     { mediaType, data } — a photo, or a scanned PDF
 * @param {Array=}  history  prior [{role,content}] turns, oldest first
 */
function parseText(text, file, history) {
  const system = [
    'אתה מחלץ אירועים מטקסט חופשי בעברית או באנגלית.',
    'עליך תמיד לקרוא לכלי submit. אין להשיב בטקסט חופשי.',
    '',
    'כמה אירועים להחזיר:',
    '- הודעה אחת יכולה לתאר כמה אירועים, למשל לוח אימונים שבועי,',
    '  רשימת מפגשים בתאריכים שונים, או כמה שורות בהודעה אחת.',
    '  כל יום או תאריך עם שעה משלו הוא אירוע נפרד ברשימה.',
    '- כשההודעה מתארת אירוע אחד בלבד, החזר רשימה עם אירוע אחד. זה המצב הרגיל.',
    '- סדר את הרשימה לפי תאריך ושעה, מהמוקדם למאוחר.',
    '- לוח שבועי = מופע אחד לכל יום שנאמר, בשבוע הקרוב בלבד.',
    '  אל תשכפל את אותו אירוע לשבועות קדימה — לעולם.',
    '- כשנאמר שהאירוע חוזר ("כל שבוע", "כל יום ראשון", "מדי שבוע", "קבוע") —',
    '  סמן repeat="weekly" על אותו אירוע. זה יוצר סדרה שבועית אחת ביומן,',
    '  ולכן עדיין מופע אחד ברשימה ולא כמה.',
    '- אם נאמר עד מתי ("עד סוף העונה", "עד דצמבר", "לחודשיים") מלא גם repeatUntil.',
    '  אם לא נאמר — השאר את repeatUntil ריק; המשתמש יבחר את תאריך הסיום.',
    '- אל תמציא אירוע שלא נאמר, ואל תפצל אירוע אחד לשניים.',
    '- intent="update" יכול לכלול כמה אירועים, כשההודעה מעדכנת כמה אירועים',
    '  קיימים בבת אחת. לכל אירוע ברשימה מלא findText משלו — ו-findDate אם ידוע —',
    '  שמזהים את האירוע הקיים שאותו הוא מעדכן.',
    '- פרטים משותפים שנאמרו פעם אחת (מיקום, שם, סוג האימון) חלים על כל',
    '  האירועים ברשימה. מלא אותם בכל אירוע, אל תשאיר אותם רק בראשון.',
    '',
    'מתי לשאול שאלה (status="question"):',
    '- כמעט אף פעם. באירוע חדש — רק כאשר אי אפשר לקבוע תאריך או שעת התחלה,',
    '  או כשיש סתירה ממשית בהודעה.',
    '- אל תשאל על שעת התחלה של פעילות שנשמעת קיימת ("האימון", "החוג") רק',
    '  משום שלא נאמרה שעה. אין שעה = זה לא אירוע חדש. החזר intent="update".',
    '- בעדכון, בביטול ובהעתקה של אירוע קיים — אל תשאל לעולם על תאריך או על',
    '  שעת התחלה. לאירוע שביומן כבר יש אותם. מלא רק את מה שההודעה משנה, השאר',
    '  ריק את כל השאר, והאפליקציה תשלים אותו מהאירוע הקיים.',
    '- שאלה אחת בלבד בכל פעם, קצרה, בעברית.',
    '- אל תשאל על שעת סיום חסרה — החזר status="event" עם end ריק ו-needsEnd=true.',
    '- אל תשאל לעולם למי האירוע או לאיזה ילד הוא שייך. לא כל אירוע קשור לילד:',
    '  יש אירועים של ההורים, של כל המשפחה, או של אף אחד מסוים.',
    '  כשלא ברור למי האירוע — הצע כותרת בלי שם וסמן needsTitle=true.',
    '- אל תשאל על פרט שאפשר להסיק מההקשר או מהתבניות למטה.',
    '- אל תשאל לעולם באיזה אירוע קיים מדובר, או איזה מהם לעדכן. אינך רואה',
    '  את היומן; החיפוש נעשה אחריך. החזר intent="update" עם findText, והאפליקציה',
    '  תמצא את האירוע ותציג למשתמש את ההתאמות אם יש יותר מאחת.',
    '- כשחלק מהאירועים ברורים וחלק לא — אל תשאל. החזר את הברורים,',
    '  והשמט את מה שאי אפשר לתארך או לתזמן.',
    '- זה כלל על אופן השאלה, לא סיבה לשאול: כששאלה נשאלת בכל זאת ויש לה מספר',
    '  קטן של תשובות קבועות, מלא options בתשובות האלה (2 עד 4), כל אחת קצרה,',
    '  והמשתמש יבחר בלחיצה במקום להקליד. בשאלה פתוחה השאר את options ריק.',
    '',
    'כללי intent:',
    '- intent="update" רק אם ההודעה מתייחסת לאירוע שכבר קיים ביומן: שינוי שעה,',
    '  דחייה, הקדמה, העברה למגרש אחר, ביטול והחלפה. מילים אופייניות: הועבר, נדחה,',
    '  הוקדם, שונה, במקום, עבר ל, לא ב... אלא ב...',
    '- גם בלי מילת שינוי מפורשת: הודעה על פעילות מוכרת בה"א הידיעה — "האימון",',
    '  "החוג", "המפגש", "השיעור" — יחד עם יום או תאריך, היא עדכון של אירוע קיים.',
    '  "האימון של איתי היום בבריכה" = intent="update", findText="אימון איתי",',
    '  location="בריכה", start ריק. הכותב מספר מה השתנה בפעילות שכבר ביומן,',
    '  ולא מודיע על אירוע חדש. אותו דבר ב"האימון של איתי מחר יהיה בבריכה".',
    '- אירוע חדש כמעט תמיד נאמר עם שעת התחלה. כשאין בהודעה שעת התחלה והיא',
    '  מדברת על פעילות שנשמעת קבועה — זה עדכון, לא אירוע חדש ולא שאלה. החזר',
    '  intent="update", מלא findText, והשאר את start ריק; האפליקציה תחפש את',
    '  האירוע ביומן ותשלים ממנו את השעה.',
    '- בעדכון תמיד מלא גם events: אירוע אחד לכל אירוע קיים שמשתנה, ובו רק מה',
    '  שההודעה משנה — למשל location בלבד — וכל השאר ריק. findText אומר איזה',
    '  אירוע ביומן, ו-events אומר מה משתנה בו; בלי events אין מה לעדכן.',
    '  רק ב-delete וב-copy לא ממלאים events כלל. למשל "האימון של איתי היום',
    '  בבריכה": findText="אימון איתי", events=[{location:"בריכה"}].',
    '- intent="delete" כאשר ההודעה אומרת שאירוע קיים מבוטל ואין לו תחליף:',
    '  בוטל, מבוטל, לא מתקיים, אין אימון, לא יהיה אימון.',
    '- ביטול שיש לו תחליף — "האימון בוטל, במקוםו אימון בחמישי" — הוא',
    '  intent="update" ולא delete: האירוע עובר, לא נעלם.',
    '- intent="copy" כשמבקשים להעתיק אירועים שכבר קיימים משבוע אחד לאחר:',
    '  "תעתיק את האימונים של השבוע לשבוע הבא". מלא copyFrom ו-copyTo — יום',
    '  כלשהו בכל אחד מהשבועות, מהטבלאות למעלה — ואת findText כמילים שמזהות מה',
    '  להעתיק: שם הפעילות, ואם נאמר שם של אדם אז גם הוא. למשל "אימון איתי".',
    '  בלי מילות קישור. השאר את findText ריק כדי להעתיק את כל השבוע.',
    '  אל תמלא events: אינך רואה את היומן, והאפליקציה',
    '  היא שתקרא אותו ותציג את הרשימה לאישור.',
    '- בכל מקרה אחר intent="create", כולל הודעה שמתארת אירוע חדש לגמרי.',
    '- שדות האירוע תמיד מתארים את המצב הסופי הרצוי, לא את השינוי בלבד.',
    '- כאשר intent="update" או intent="delete" מלא גם findText, ו-findDate אם ידוע.',
    '',
    ...DATE_RULES(),
    '',
    ...TIME_RULES(),
    '',
    ...CONTENT_RULES(),
    ...(ROSTER_RULES().length ? [''].concat(ROSTER_RULES()) : []),
    '',
    'אם צורף קובץ — תמונה או מסמך סרוק — קרא ממנו את הטקסט (צילום מסך של הודעה,',
    'לוח אימונים, טופס, פתק או סריקה) והתייחס אליו כאילו הוקלד. אם יש בו כמה',
    'אירועים, החזר את כולם, בדיוק לפי אותם כללים שחלים על טקסט.',
    'בסריקה של כמה עמודים — עבור על כולם, לא רק על הראשון.',
    '',
    'בשיחה מתמשכת: השתמש בכל מה שנאמר קודם. אל תחזור על שאלה שכבר נענתה.'
  ].join('\n');

  // Earlier turns arrive as plain strings; only the current turn can carry an image.
  const messages = [];
  if (Array.isArray(history)) {
    for (const turn of history) {
      if (!turn || !turn.content) continue;
      if (turn.role !== 'user' && turn.role !== 'assistant') continue;
      messages.push({ role: turn.role, content: String(turn.content) });
    }
  }

  const content = [];
  /* A scan arrives as a PDF, which the API takes as a document block rather
     than an image one — same request, different wrapper. Anything else is
     treated as a picture. */
  if (file && file.data) {
    const pdf = String(file.mediaType || '') === 'application/pdf';
    content.push(pdf
      ? { type: 'document',
          source: { type: 'base64', media_type: 'application/pdf', data: file.data } }
      : { type: 'image',
          source: { type: 'base64', media_type: file.mediaType || 'image/jpeg', data: file.data } });
  }
  content.push({ type: 'text', text: text || 'חלץ את האירועים מהקובץ המצורף.' });
  messages.push({ role: 'user', content: content });

  const res = UrlFetchApp.fetch('https://api.anthropic.com/v1/messages', {
    method: 'post',
    contentType: 'application/json',
    headers: {
      'x-api-key': PROPS.getProperty('ANTHROPIC_KEY'),
      'anthropic-version': '2023-06-01'
    },
    payload: JSON.stringify({
      model: (file && file.data) ? MODEL_IMAGE : MODEL_TEXT,
      /* A full weekly schedule is many events long, and Sonnet 5 thinks before
         it answers — that reasoning counts against this ceiling too. */
      /* Thirty events of JSON plus the reasoning that precedes them. Running
         out here does not fail loudly — it returns a shorter list — so there
         is room to spare and `overflow` reports it if it happens anyway. */
      max_tokens: 24000,
      system: system,
      messages: messages,
      tools: [EVENT_TOOL],
      tool_choice: { type: 'tool', name: 'submit' }
    }),
    muteHttpExceptions: true
  });

  if (res.getResponseCode() !== 200) {
    return { ok: false, error: 'model error: ' + res.getContentText().slice(0, 300) };
  }

  const body = JSON.parse(res.getContentText());
  const call = (body.content || []).filter(function (b) { return b.type === 'tool_use'; })[0];

  // tool_choice makes this near-impossible, but a missing call must not throw.
  if (!call || !call.input) {
    return { ok: false, error: 'לא הצלחתי לקרוא את ההודעה. נסו לנסח אותה אחרת.' };
  }

  const out = call.input;

  if (out.status === 'question' && out.question) {
    return { ok: true, status: 'question', question: String(out.question),
             options: questionOptions(out.options),
             /* for the diagnostic log: whether the message was read as an
                edit at all, which decides where a wrong question comes from */
             intent: out.intent || 'create' };
  }

  /* Everything the user said, answers to questions included: the owner is
     read from these words, never from a title the model wrote back. */
  const said = [text].concat((history || [])
      .filter(function (t) { return t && t.role === 'user'; })
      .map(function (t) { return typeof t.content === 'string' ? t.content : ''; }))
    .filter(Boolean).join(' ');
  const rawEvents = (Array.isArray(out.events) ? out.events : [])
    .filter(function (raw) { return raw && typeof raw === 'object'; });
  /* One event, and the message is about it. Several, and a name the message
     says belongs to one of its lines, not to every event in it. */
  const who = { said: said, owner: rawEvents.length === 1 ? soleOwner(said) : '' };
  const parsed = rawEvents.map(function (raw) { return toEvent(raw, who); });

  /* One unusable event is still worth showing — the form lets the user fill in
     what the message left out. Several, and the undated ones are noise between
     the real ones, so they are dropped rather than queued.

     That is a rule about new events. An edit to something already in the
     calendar only says what changes — "the trainings move to the other pitch"
     rightly carries no date and no time for any of them — and dropping those
     would lose the whole message. */
  const creating = !out.intent || out.intent === 'create';

  /* A club roster is split by the TEAMS table here, in code, before anything
     else looks at the list. */
  const isRoster = parsed.some(function (e) { return e.group; });
  const roster = applyTeams(parsed);
  if (creating) applyTitles(roster.kept, said, isRoster);
  out.findText = searchTerms(out.findText);
  if (!roster.kept.length && roster.dropped) {
    return { ok: false, error: 'אף אחת מהקבוצות בלוז אינה ברשימת הקבוצות שלך. ' +
                               'בדקו את TEAMS, ושהשמות כתובים כמו בהודעה.' };
  }

  const usable = (creating && roster.kept.length > 1)
    ? roster.kept.filter(function (e) { return e.date && e.start; })
    : roster.kept;
  const events = usable.slice(0, MAX_EVENTS);

  /* Deletion is settled before anything below, and the order is the point.
     A cancellation has nothing to create, so the model rightly returns no
     events for it — which the empty-events guard would reject — and it is
     not an update, which the create branch below treats as everything else.
     Both of those swallowed it silently.

     Nothing is created here and nothing is editable: the reply carries the
     calendar's own event and the app asks one yes-or-no question. Falling
     back to create, the way an unmatched update does, would answer "cancel
     the training" by adding a training. */
  /* Like a deletion, this one describes no event to create — the model is
     told not to invent any — so it is settled before the empty-events guard
     and before the create branch below. */
  if (out.intent === 'copy') return copyWeek(out);

  if (out.intent === 'delete') {
    const target = findCandidates(
      { text: out.findText || '', date: out.findDate || null }, events[0] || {});
    if (!target.list.length) {
      return { ok: true, status: 'nomatch', intent: 'delete', matching: target.report };
    }
    return {
      ok: true,
      status: 'event',
      intent: 'delete',
      match: target.list[0],
      alternatives: target.list.slice(1),
      matching: target.report
    };
  }

  /* An edit that named its target and described no change: findText filled,
     `events` empty — which is exactly what a copy is told to return, and the
     nearest wrong answer to the rule above. The message was understood, so it
     is not thrown away: the search terms become a bare event, the calendar
     fills the rest, and the screen says the change has to be made by hand. */
  if (!events.length && out.intent === 'update' && (out.findText || out.findDate)) {
    const bare = toEvent({ findText: out.findText || '', findDate: out.findDate || '' });
    bare.notice = 'ההודעה זוהתה כעדכון של אירוע קיים, אבל לא היה בה מה לשנות. ' +
                  'בדקו את הפרטים ועדכנו ידנית.';
    events.push(bare);
  }

  if (!events.length) {
    return { ok: false, error: 'לא זיהיתי אירוע בהודעה. נסו לנסח אותה אחרת.' };
  }

  /* Two ways the list can come back short of what was really there, and the
     app is told about both. Silence would be the worst answer: someone handing
     over a whole timetable has no way of noticing that four of it are missing.

     `cap` — more events were read than we are willing to queue at once.
     `cut`  — the model ran out of room mid-answer, so its own list is
              unfinished. stop_reason is the only sign of that; the tool call
              still arrives, just with fewer events in it. */
  const overflow = usable.length > MAX_EVENTS ? 'cap'
                 : body.stop_reason === 'max_tokens' ? 'cut'
                 : '';

  /* An edit always refers to one existing event; the extra readings, if the
     model offered any, would each rewrite the same calendar entry. */
  if (out.intent !== 'update') {
    return {
      ok: true,
      status: 'event',
      intent: 'create',
      events: events,
      found: usable.length,          // how many were read, before any ceiling
      overflow: overflow || undefined,
      /* An app built before batches reads `event` and ignores `events`, and so
         creates the first one — the old behaviour, not a crash. */
      event: events[0],
      ambiguousDay: events[0].ambiguousDay || undefined
    };
  }

  /* Each event is matched against the calendar on its own, since each names
     its own target. The message-level findText remains the fallback for the
     first of them, which is how a single edit has always arrived. */
  const searches = events.map(function (ev, i) {
    return findCandidates({
      text: ev.findText || (i === 0 ? (out.findText || '') : ''),
      date: ev.findDate || (i === 0 ? (out.findDate || null) : null)
    }, ev);
  });

  events.forEach(function (ev, i) {
    const hits = searches[i].list;
    if (hits.length) {
      ev.match = hits[0];
      ev.alternatives = hits.slice(1);
      /* An edit that never restated the event's name gets the placeholder every
         blank title gets, and the app would take "אירוע" as the new name and
         write it over the real one. Emptied, the calendar's own title stands. */
      if (ev.needsTitle && ev.title === 'אירוע') {
        ev.title = '';
        ev.needsTitle = false;
      }
      keepFoundName(ev);
    } else {
      /* An update with nothing to update would be a lie, so this one becomes
         an ordinary new event — said out loud, rather than left to be noticed
         in the calendar afterwards. It travels beside the note rather than
         inside it: `note` is the event's own description, and a sentence about
         the search has no business being written into the calendar. */
      ev.notice = 'לא נמצא ביומן אירוע קיים שמתאים לעדכון — ייווצר אירוע חדש.';
    }
  });

  const matched = events.filter(function (ev) { return !!ev.match; });

  return {
    ok: true,
    status: 'event',
    /* Nothing found to update at all is a batch of creates, which is what it
       has always been. */
    intent: matched.length ? 'update' : 'create',
    events: events,
    event: events[0],
    found: events.length,
    /* An app that reads only the top level sees the first event's match — the
       one thing it could ever act on before several were possible. */
    match: events[0].match,
    alternatives: events[0].alternatives || [],
    matching: searches[0].report,
    ambiguousDay: events[0].ambiguousDay || undefined
  };
}

// ---------- step 1b: "no, that one is next week" -> corrected event ----------
/**
 * The confirm screen has editable fields, but some corrections are far easier
 * to say than to type — "זה בשבוע הבא", "ראשון זה ה-6.9". This takes the event
 * as it currently stands on screen plus one sentence, and returns the whole
 * event again with the correction applied.
 *
 * Repetition is not in this tool's schema: the chips on the confirm screen own
 * that, and a model that quietly dropped repeat="weekly" while fixing a date
 * would be an unpleasant surprise. amendEvent carries it across untouched.
 */
const AMEND_TOOL = {
  name: 'submit',
  description: 'מחזיר את האירוע המתוקן במלואו, או שאלת הבהרה אחת.',
  input_schema: {
    type: 'object',
    properties: Object.assign({
      status: {
        type: 'string',
        enum: ['event', 'question'],
        description: 'question רק כשאי אפשר להבין את התיקון'
      },
      question: {
        type: 'string',
        description: 'שאלה אחת קצרה בעברית. ריק כאשר status=event'
      },
      options: {
        type: 'array',
        items: { type: 'string' },
        description: 'כשלשאלה יש מספר קטן של תשובות קבועות — 2 עד 4 — התשובות עצמן, כל אחת קצרה. ריק בשאלה פתוחה'
      }
    }, BASE_FIELDS),
    required: ['status']
  }
};

/**
 * @param {Object}  current  the event as the confirm screen currently shows it
 * @param {string}  text     one sentence of correction
 * @param {Array=}  history  prior [{role,content}] turns of this correction
 * @param {string=} source   the original message, for context the fields lost
 */
function amendEvent(current, text, history, source) {
  if (!current || typeof current !== 'object') return { ok: false, error: 'missing event' };
  if (!String(text || '').trim())              return { ok: false, error: 'missing correction' };

  const system = [
    'אתה מתקן אירוע יחיד לפי הערה של המשתמש.',
    'עליך תמיד לקרוא לכלי submit. אין להשיב בטקסט חופשי.',
    '',
    'כללי תיקון:',
    '- החזר תמיד את כל שדות האירוע במצבם הסופי, לא רק את מה שהשתנה.',
    '- שנה רק את מה שההערה נוגעת בו. כל שאר השדות נשארים בדיוק כפי שהם.',
    '- ההערה מתייחסת לאירוע שמוצג למטה, לא להודעה המקורית כולה.',
    '- אם ההערה מתקנת תאריך, חשב אותו מחדש מהיסוד לפי כללי התאריך.',
    '- status="question" רק כשההערה באמת לא מובנת. אחרת תקן והחזר אירוע.',
    '',
    ...DATE_RULES(),
    '',
    ...TIME_RULES(),
    '',
    ...CONTENT_RULES()
  ].join('\n');

  const messages = [];
  if (Array.isArray(history)) {
    for (const turn of history) {
      if (!turn || !turn.content) continue;
      if (turn.role !== 'user' && turn.role !== 'assistant') continue;
      messages.push({ role: turn.role, content: String(turn.content) });
    }
  }

  const shown = [
    'האירוע כפי שהוא מוצג עכשיו:',
    'כותרת: '     + (current.title    || ''),
    'תאריך: '     + (current.date     || ''),
    'שעת התחלה: ' + (current.start    || ''),
    'שעת סיום: '  + (current.end      || ''),
    'מיקום: '     + (current.location || '')
  ];
  if (String(source || '').trim()) {
    shown.push('', 'ההודעה המקורית שממנה נוצר: ' + String(source).trim());
  }
  shown.push('', 'ההערה של המשתמש: ' + String(text).trim());

  messages.push({ role: 'user', content: [{ type: 'text', text: shown.join('\n') }] });

  const res = UrlFetchApp.fetch('https://api.anthropic.com/v1/messages', {
    method: 'post',
    contentType: 'application/json',
    headers: {
      'x-api-key': PROPS.getProperty('ANTHROPIC_KEY'),
      'anthropic-version': '2023-06-01'
    },
    payload: JSON.stringify({
      model: MODEL_TEXT,          // a correction is always typed, never a photo
      max_tokens: 1000,
      system: system,
      messages: messages,
      tools: [AMEND_TOOL],
      tool_choice: { type: 'tool', name: 'submit' }
    }),
    muteHttpExceptions: true
  });

  if (res.getResponseCode() !== 200) {
    return { ok: false, error: 'model error: ' + res.getContentText().slice(0, 300) };
  }

  const body = JSON.parse(res.getContentText());
  const call = (body.content || []).filter(function (b) { return b.type === 'tool_use'; })[0];
  if (!call || !call.input) {
    return { ok: false, error: 'לא הצלחתי לקרוא את התיקון. נסו לנסח אותו אחרת.' };
  }

  const out = call.input;
  if (out.status === 'question' && out.question) {
    return { ok: true, status: 'question', question: String(out.question),
             options: questionOptions(out.options),
             /* for the diagnostic log: whether the message was read as an
                edit at all, which decides where a wrong question comes from */
             intent: out.intent || 'create' };
  }

  const ev = toEvent(out, { owner: soleOwner(text), said: text });

  /* A field the model left empty is one it had nothing to say about, not one
     the user asked to clear — clearing is what the field on screen is for. */
  ['title', 'date', 'start', 'location', 'endDate'].forEach(function (f) {
    if (!ev[f]) ev[f] = current[f] || '';
  });
  if (!ev.end) ev.end = current.end || null;

  /* allDay is a boolean and always arrives as one, so "false" cannot be told
     apart from "was not mentioned" — and a correction about the location would
     otherwise turn a school trip back into a timed event. It is turned on by
     saying so, and off by giving times, never merely by being about something
     else. */
  if (!ev.allDay) ev.allDay = hhmm(ev.start) ? false : !!current.allDay;
  if (ev.allDay) { ev.start = ''; ev.end = null; }

  // repetition is the app's business, not this tool's
  ev.repeat      = current.repeat === 'weekly' ? 'weekly' : 'none';
  ev.repeatUntil = current.repeatUntil || '';

  return { ok: true, status: 'event', event: ev };
}

/* Hebrew writes five letters differently at the end of a word, so אימון and
 * אימונים share no substring at all — ן and נ are simply different characters.
 * Folding them, along with the invisible direction marks that ride along on
 * text copied out of a message, is what lets a root word find its own plural.
 * @returns {string} the same text, comparable.
 */
const HE_FINALS = { 'ך':'כ', 'ם':'מ', 'ן':'נ', 'ף':'פ', 'ץ':'צ' };
function foldHe(text) {
  return String(text || '')
    .replace(/[\u200e\u200f\u2066-\u2069\u202a-\u202e]/g, '')
    .replace(/[ךםןףץ]/g, function (c) { return HE_FINALS[c]; })
    .trim();
}

/** Every name this board knows: the buttons' list, anyone with a colour, and
 *  anyone a group in TEAMS belongs to.
 *
 *  The three lists are each a partial view of the same family, and a name in
 *  any of them is a family member. Deriving rather than demanding all three be
 *  kept in step matters most for TEAMS: the roster rules tell the model to
 *  title an event "[שם] - אימון" while the content rules allow only a name
 *  from the family list before the dash, so a TEAMS name missing from that
 *  list leaves the model holding two instructions it cannot both obey — and
 *  what it drops is the roster. */
function knownPeople() {
  const seen = {};
  const list = [];
  const add = function (n) {
    const name = String(n || '').trim();
    if (!name || seen[name]) return;
    seen[name] = true;
    list.push(name);
  };
  people().forEach(add);
  const colors = personColor();
  for (const name in colors) add(name);
  const groups = teams();
  for (const group in groups) add(groups[group]);
  return list;
}

/* The app writes "דנה - חוג", but an event typed by hand in Google Calendar
 * comes as "דנה-חוג" or "דנה- חוג" just as often, and a phone keyboard may give
 * an en dash. It is the same event and the same owner either way, so the
 * separator is read loosely wherever a name is looked for — which is what
 * recolorExisting needs to reach those events at all.
 * @returns {number} how many characters of `title` the name and its separator
 *   take up, or 0 when the title does not begin with this name
 */
function leadLength(title, name) {
  const raw = String(title || '');
  const n = String(name || '');
  if (!n || raw.length <= n.length) return 0;
  const head = raw.slice(0, n.length);
  if (head !== n && foldHe(head) !== foldHe(n)) return 0;
  const sep = raw.slice(n.length).match(/^[ \u00a0]*[-–—][ \u00a0]*/);
  return sep ? n.length + sep[0].length : 0;
}

/* Whose event it is, by the same loose reading, said back in the house form.
 * The canonical spelling is what comes back — two titles written differently
 * are the same owner, and callers compare these to each other.
 * @returns {string} "דנה - ", or ''
 */
function personTag(title) {
  const names = knownPeople();
  for (const name of names) {
    if (leadLength(title, name)) return name + ' - ';
  }
  return '';
}

/** The title without its owner, whichever way that owner was written. */
function withoutTag(title) {
  const raw = String(title || '');
  const names = knownPeople();
  for (const name of names) {
    const lead = leadLength(raw, name);
    if (lead) return raw.slice(lead).trim();
  }
  return raw.trim();
}

/* The house form for a title that belongs to someone: "דנה - חוג ריקוד". The
 * name buttons write it, the colour rule reads it, and it is what a person
 * scanning the week reads first — yet a model asked for a title writes "חוג
 * ריקוד של דנה", "אימון איתי" or "מפגש - נועה" just as readily. So a title that
 * names exactly one known person, anywhere in it, gets that name in front.
 *
 * A title naming two people is left as it is: "דנה ואיתי - בריכה" is a joint
 * event, and putting one of them first would be a guess.
 * @returns {string} the title with its owner in front, or unchanged
 */
function personFirst(title) {
  const raw = String(title || '').trim();
  if (!raw || personTag(raw)) return raw;
  const who = soleOwner(raw);
  if (!who) return raw;
  const rest = demoteStray(withoutPerson(raw, who), '');
  return rest ? who + ' - ' + rest : raw;   // a title that was only the name stays
}

/* Does this word name this person: the name alone, or with a joined particle
 * or two — לדנה, ולדנה, שדנה. Only those letters count, so תנועה is never read
 * as נועה. */
function namesPerson(word, name) {
  const w = foldHe(word).replace(/^[-–—("']+|[-–—,.:;)"'!?]+$/g, '');
  const n = foldHe(name);
  if (!w || !n) return false;
  if (w === n) return true;
  return n.length >= 3 && w.length > n.length && w.slice(-n.length) === n &&
         /^[ובלמשה]{1,2}$/.test(w.slice(0, -n.length));
}

/* The one family member a piece of text names, or '' for none — and for two,
 * since "דנה ואיתי" is a joint event and choosing one of them would be a guess. */
function soleOwner(text) {
  const words = String(text || '').split(/\s+/);
  const owners = knownPeople().filter(function (name) {
    return words.some(function (w) { return namesPerson(w, name); });
  });
  return owners.length === 1 ? owners[0] : '';
}

/* The title with this person taken out of it — with a של before the name, and
 * the dashes and invisible direction marks that leaves behind. */
function withoutPerson(title, name) {
  const words = String(title || '').trim().split(/\s+/);
  const drop = {};
  words.forEach(function (w, i) {
    if (!namesPerson(w, name)) return;
    drop[i] = true;
    if (i > 0 && foldHe(words[i - 1]) === 'של') drop[i - 1] = true;   // "חוג של דנה"
  });
  return words.filter(function (w, i) { return !drop[i]; }).join(' ')
    .replace(/[\u200e\u200f\u2066-\u2069\u202a-\u202e]/g, '')
    .replace(/\s+[-–—]\s+[-–—]\s+/g, ' - ')    // a dash left on each side
    .replace(/^[\s\-–—]+|[\s\-–—]+$/g, '')      // or at either end
    .trim();
}

/* A single word the model promoted into a prefix — "משה - תור" — belongs back
 * inside the title once the real owner goes in front, in the form the user said
 * it: "איתי - תור למשה".
 *
 * But a word in front of a dash is just as often the activity itself —
 * "שחייה - מתקדמים" — and moving that one wrecks the title. So it is moved only
 * on evidence, from the user's own words, that it names a person: joined to ל
 * ("למשה"), or after אצל / עם / של / אל ("אצל משה"). With no such sign, and
 * with no words to look at (a photo), the title stays as the model wrote it.
 */
function demoteStray(rest, said) {
  const stray = String(rest || '').match(/^(\S+)\s+[-–—]\s+(.+)$/);
  if (!stray) return rest;
  const words = String(said || '').split(/\s+/).map(function (w) {
    return w.replace(/[\u200e\u200f\u2066-\u2069\u202a-\u202e]/g, '')
            .replace(/^[("']+|[,.:;)"'!?]+$/g, '');
  });
  const name = foldHe(stray[1]);
  for (let i = 0; i < words.length; i++) {
    if (!namesPerson(words[i], stray[1])) continue;
    const w = foldHe(words[i]);
    const lead = w.slice(0, w.length - name.length);
    if (/ל/.test(lead) && !/ה/.test(lead)) return stray[2] + ' ' + words[i];
    const before = i > 0 ? foldHe(words[i - 1]) : '';
    if (!lead && /^(אצל|עמ|של|אל)$/.test(before)) {
      return stray[2] + ' ' + words[i - 1] + ' ' + words[i];
    }
  }
  return rest;
}

/* The owner as the user named them, not as the model's title did. Asked for
 * "Name - activity", a model will sometimes put the wrong person in front:
 * "איתי תור למשה" came back as "משה - תור", with the one family member dropped
 * altogether. The title only knows what the model kept; what the user said
 * still has the rest. So when those words name exactly one family member, that
 * is whose event this is —
 *
 * - a title already led by a family member is left alone: that was a choice
 *   about a name the user did say;
 * - otherwise the owner is lifted out of wherever it sits and put in front,
 *   and a word the model had promoted goes back inside: "איתי - תור למשה".
 */
function ownerFirst(title, owner, said) {
  const raw = String(title || '').trim();
  if (!raw || !owner || personTag(raw)) return raw;
  const rest = demoteStray(withoutPerson(raw, owner), said);
  return rest ? owner + ' - ' + rest : raw;
}

/* An edit is not a rename. "החוג של דנה עובר ל-17:00" says the name so the
 * event can be found, and a model asked for a title will duly answer "חוג" —
 * which then lands on top of "דנה - חוג ריקוד" in the calendar, taking both the
 * real name and the prefix the colour is read from with it.
 *
 * So a title that only says again what was found is dropped, and the calendar's
 * own name stands; the app treats an empty field as "leave this alone", the
 * same way an unusable time is treated. Only what the found title does not
 * already contain counts as a new name.
 *
 * A real rename still goes through, and only gets back the prefix it forgot: a
 * new name that already names somebody is left exactly as it came, since moving
 * an event from one child to another is a rename like any other.
 *
 * One name does change: when the message says whose the event is and the
 * calendar never did, the owner goes in front of the calendar's own words —
 * "המפגש אצל הסבא הוא של נועה" turns "מפגש אצל הסבא" into "נועה - מפגש אצל
 * הסבא", which also gives it her colour. The words themselves are untouched.
 */
function keepFoundName(ev) {
  const have = String((ev.match && ev.match.title) || '');
  const want = String(ev.title || '');
  if (!have || !want) return;

  /* The calendar's name read in the house form, so an event saved before it —
     "מפגש - נועה" — is known to be hers. */
  const own = personFirst(have);
  const tagHave = personTag(own);
  const tagWant = personTag(want);

  /* Whose event it is counts as a name: "החוג של דנה עובר לאיתי" keeps every
     other word, and is still a rename. */
  if (tagWant && tagHave && tagWant !== tagHave) return;

  const bare = function (t) { return withoutTag(t); };

  if (titleMatches(bare(own), foldHe(bare(want)))) {
    /* Only said again. The calendar's name stands exactly as it is — unless the
       message named its owner, in which case it comes back in the house form. */
    const keep = !tagWant ? have : tagHave ? own : tagWant + own;
    ev.title = keep === have ? '' : keep;
    ev.needsTitle = false;
    return;
  }

  /* A separator already in the new name means it carries a prefix of its own —
     someone this board has never been told about — and two prefixes read worse
     than the wrong one. */
  if (tagHave && !tagWant && want.indexOf(' - ') === -1) ev.title = tagHave + want;
}

/* A request says what to copy and usually whose it is — "האימונים של איתי" —
 * and both have to hold. Matching on any one of those words was enough to
 * sweep in every other child's training, which is exactly what it did.
 *
 * Each word is tested in both directions, because folding gets a root to its
 * plural (אימונ is inside אימונימ) but not the reverse, and the model is as
 * likely to say האימונים as אימון whatever it is asked for. Guessing at
 * morphology instead would strip the מ off מחוננים.
 *
 * Words shorter than three letters are the joins — של, את, עם — and there is
 * nothing in them to match on.
 * @returns {boolean} whether this title is one the request meant.
 */
function titleMatches(title, needle) {
  if (!needle) return true;                 // no filter: the whole week
  const folded = foldHe(title);
  const titleWords = folded.split(/\s+/).filter(function (w) { return w.length >= 3; });
  const wanted = needle.split(/\s+/).filter(function (w) { return w.length >= 3; });

  // nothing substantial to go on: fall back to the phrase as written
  if (!wanted.length) return folded.indexOf(needle) !== -1;

  return wanted.every(function (w) {
    if (folded.indexOf(w) !== -1) return true;
    return titleWords.some(function (tw) { return w.indexOf(tw) !== -1; });
  });
}

/* A week here runs Sunday to Saturday, and "the whole week of 29/11" names one
 * by a single day inside it. Finding that week's Sunday is arithmetic, so it
 * is done here rather than asked of the model, for the same reason every other
 * date calculation is.
 * @param {string} iso any day in the week
 * @returns {string} the Sunday of that week
 */
function sundayOf(iso) {
  return plusDays(iso, -toDate(iso, '12:00').getDay());
}

/* A date said without a year means the next time that date comes round — the
 * same rule a bare weekday follows, and for the same reason: an event is set
 * forward, never backward. The model is told this, and is checked on it here,
 * because calendar arithmetic is where it has gone wrong every time before.
 * @param {string} dateStr yyyy-MM-dd
 * @returns {string} the same date, moved to next year if it has already gone.
 */
function rollYear(dateStr) {
  const today = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd');
  // yyyy-MM-dd compares correctly as text, so no date objects are needed
  if (!isDate(dateStr) || dateStr >= today) return dateStr;
  return String(Number(dateStr.slice(0, 4)) + 1) + dateStr.slice(4);
}

/* A question with a handful of fixed answers is answered with a tap. The model
 * offers the answers; what reaches the app is checked first, since a button
 * labelled with a paragraph, a single button, or a dozen of them is worse than
 * typing. Fewer than two is not a choice, so none are sent.
 * @returns {string[]} two to four short, distinct answers, or none.
 */
function questionOptions(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = {};
  const list = raw
    .map(function (o) { return String(o == null ? '' : o).trim(); })
    .filter(function (o) {
      if (!o || o.length > 40 || seen[o]) return false;
      seen[o] = true;
      return true;
    })
    .slice(0, 4);
  return list.length >= 2 ? list : [];
}

/** One raw item from the model's `events` array, cleaned into what the app reads. */
/**
 * @param {Object=} who  { owner, said } — the family member the user's own words
 *   named, when there was exactly one and the reply is a single event
 */
function toEvent(raw, who) {
  const ev = {
    title:      String(raw.title || '').trim(),
    date:       raw.bareYear ? rollYear(raw.date || '') : (raw.date || ''),
    findText:   searchTerms(raw.findText),
    findDate:   isDate(raw.findDate) ? raw.findDate : '',
    allDay:     !!raw.allDay,
    /* Inclusive here, and everywhere the app can see. Google's exclusive end is
       computed at the write and nowhere else, so there is one place to get it
       wrong instead of five. */
    endDate:    isDate(raw.endDate)
                ? (raw.bareYear ? rollYear(raw.endDate) : raw.endDate) : '',
    start:      hhmm(raw.start),
    end:        hhmm(raw.end) || null,  // null, never a guess
    location:   raw.location || '',
    needsEnd:   !!raw.needsEnd,
    needsTitle: !!raw.needsTitle,
    needsLocation: !!raw.needsLocation,
    note:       raw.note     || '',
    repeat:     raw.repeat === 'weekly' ? 'weekly' : 'none',
    /* An end date the model invented is worse than none: the app offers a
       default the user can see and change, and a bad date here would look
       just as confirmed as a good one. */
    repeatUntil: isDate(raw.repeatUntil) ? raw.repeatUntil : ''
  };

  /* Only on roster entries, and only as far as applyTeams, which removes it. */
  if (raw.group) ev.group = String(raw.group).trim();

  ev.title    = keepWhole(ev.title);
  ev.location = snapVenue(keepWhole(ev.location));
  if (who && who.said) afternoonHours(ev, who.said);
  if (who && who.owner) ev.title = ownerFirst(ev.title, who.owner, who.said);
  ev.title = personFirst(ev.title);
  const fixed = findPhrase(ev.title);
  if (fixed) retitle(ev, fixed.title);

  /* A whole week is a day-long event whose ends nobody stated: the message
     names one day in it, and both ends follow from that. */
  if (raw.wholeWeek && isDate(ev.date)) {
    ev.allDay  = true;
    ev.date    = sundayOf(ev.date);
    ev.endDate = plusDays(ev.date, 6);
  }

  /* A day-long event has no clock, and a stray time from the model would put
     one back on screen for someone to wonder about. */
  if (ev.allDay) { ev.start = ''; ev.end = null; ev.needsEnd = false; }
  // a last day before the first is not a span, it is a misreading
  if (ev.endDate && ev.date && ev.endDate < ev.date) ev.endDate = '';

  /* The app must always have something to show and confirm. A blank title is
     the one case where the form has nothing to offer, so it never ships. */
  if (!ev.title) {
    ev.title = 'אירוע';
    ev.needsTitle = true;
  }

  /* "ביום רביעי" said on a Tuesday is the one genuinely ambiguous case: it
     resolves to tomorrow, but someone who meant tomorrow would have said מחר.
     Rather than guess, hand both dates back and let the app ask. */
  if (bareWeekdayIsTomorrow(raw.bareWeekday, ev.date)) {
    ev.ambiguousDay = {
      tomorrow: ev.date,
      nextWeek: plusDays(ev.date, 7),
      weekday:  String(raw.bareWeekday)
    };
  }

  return ev;
}

/** True when a bare weekday landed on tomorrow — the one case worth asking about. */
function bareWeekdayIsTomorrow(bare, date) {
  if (!bare || !/^\d{4}-\d{2}-\d{2}$/.test(date || '')) return false;
  return date === plusDays(Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd'), 1);
}

function isDate(iso) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(iso || ''));
}

/** Day arithmetic anchored at noon, so a DST shift cannot move the date. */
function plusDays(iso, n) {
  const d = toDate(iso, '12:00');
  d.setDate(d.getDate() + n);
  return Utilities.formatDate(d, TZ, 'yyyy-MM-dd');
}

// ---------- finding the event an edit refers to ----------
/** Words worth matching on: drops punctuation and one-letter noise. */
/* Folded before splitting: ן and נ are different characters, so אימון and
 * אימונים share no word at all until the final letters are levelled. That is
 * the same trap that made a calendar search for "אימון" find nothing, and it
 * was still sitting in the matcher that decides which event an edit means. */
function tokens(s) {
  return foldHe(String(s || ''))
    .toLowerCase()
    .split(/[^\u0590-\u05FFa-z0-9]+/)   // keep Hebrew, latin, digits
    .filter(w => w.length > 1);
}

/* Hebrew glues its particles onto the front of a word: האימון is אימון,
 * לשיעור is שיעור. Someone writing a correction in ordinary Hebrew uses
 * them; the event title does not. One letter only, so אימון and אימונים
 * stay apart. */
const PARTICLES = 'בלהומשכ';

/* Whether `small` is the opening of `big` — אימונ opens אימונימ. Three letters
 * is the shortest root worth treating as one, and three of ending is as far as
 * this reaches; beyond that אימ would open אימונימ.
 */
function opens(big, small) {
  if (big === small) return true;
  return small.length >= 3 &&
         big.length >= small.length &&
         big.length - small.length <= 3 &&
         big.indexOf(small) === 0;
}

/* The same word wearing a particle in front, an ending behind, or both at
 * once: האימונים is אימון in both. Both forms are tried rather than one,
 * because the particle letters are ordinary letters too — strip מ on the way
 * in and מחוננים stops being itself.
 */
function rootish(big, small) {
  if (big.length <= small.length) return false;
  if (opens(big, small)) return true;
  return PARTICLES.indexOf(big.charAt(0)) !== -1 && opens(big.slice(1), small);
}

function sameWord(a, b) {
  if (a === b) return true;
  return rootish(a, b) || rootish(b, a);
}

/** @returns {number} the fraction of b's words that appear in a. */
function overlap(a, b) {
  if (!a.length || !b.length) return 0;
  let hits = 0;
  for (const w of b) if (a.some(function (x) { return sameWord(x, w); })) hits++;
  return hits / b.length;
}

function shape(e) {
  const s = e.getStartTime(), t = e.getEndTime();
  return {
    id:        e.getId(),
    title:     e.getTitle(),
    date:      Utilities.formatDate(s, TZ, 'yyyy-MM-dd'),
    start:     Utilities.formatDate(s, TZ, 'HH:mm'),
    end:       Utilities.formatDate(t, TZ, 'HH:mm'),
    location:  e.getLocation() || '',
    recurring: e.isRecurringEvent(),
    allDay:    e.isAllDayEvent(),
    /* Google's stored end is the morning after; the app is told the last day
       the event actually covers. */
    endDate:   e.isAllDayEvent()
               ? Utilities.formatDate(new Date(t.getTime() - 864e5), TZ, 'yyyy-MM-dd')
               : ''
  };
}

// ---------- what else is already on that day ----------
/**
 * Read-only: the confirm screen shows this so an event is never added blind
 * into a day that is already full.
 */
function dayEvents(dateStr) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || ''))) {
    return { ok: false, error: 'bad date' };
  }
  const from = toDate(dateStr, '00:00');
  const to   = new Date(from.getTime() + 864e5);

  const events = calendar().getEvents(from, to)
    .map(shape)
    .sort(function (a, b) {
      if (a.allDay !== b.allDay) return a.allDay ? -1 : 1;   // all-day first
      return a.start < b.start ? -1 : a.start > b.start ? 1 : 0;
    });

  return { ok: true, date: dateStr, events: events };
}

/**
 * Searches a two-week window centred on where the event is said to live now,
 * and ranks by how much of the search text appears in each title. Returns the
 * best match first, then up to four alternatives for the user to choose from.
 */
/**
 * @returns {{list: Array, report: Object}} the candidates, and an account of
 *   how they were arrived at. "It did not find my event" is unanswerable
 *   without knowing what it searched for, where, and what it scored — so the
 *   reply carries that back rather than leaving it to be guessed at.
 */
function findCandidates(find, ev) {
  /* A cancellation often names no date — "האימון של דנה בוטל" — and the
     search still has to happen somewhere. Today is the useful centre, since
     the window already reaches a week either side of it. */
  const anchor = (find && find.date) || ev.date ||
                 Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd');
  const needle = tokens((find && find.text) || ev.title);
  const report = {
    searchedFor: ((find && find.text) || ev.title || ''),
    words: needle.join(' '),
    anchor: anchor || '',
    scanned: 0,
    best: []
  };
  if (!anchor) return { list: [], report: report };

  // a full week either side of the anchor day (864e5 ms = one day)
  const base = toDate(anchor, '00:00');
  const from = new Date(base.getTime() - 7 * 864e5);
  const to   = new Date(base.getTime() + 8 * 864e5);
  const anchorDay = Utilities.formatDate(base, TZ, 'yyyy-MM-dd');

  const noon = toDate(anchorDay, '12:00');

  const scored = calendar().getEvents(from, to).map(function (e) {
    const c = shape(e);
    /* Both directions: "תזיז את האימון של דנה לשלוש" carries eight words for a
       three-word title, and scoring only how much of the sentence the title
       covered left every real match near zero. */
    const t = tokens(c.title);
    const name = Math.max(overlap(t, needle), overlap(needle, t));

    /* The name decides, and nothing else can stand in for it. An edit that
       moves an event to another time has nothing in common with it but what
       it is called — the old and the new need not even overlap — so an
       unrelated event that happens to sit on the day named is not a candidate
       at all. It used to be: a day bonus of 0.25 cleared the bar by itself and
       could outrank a real match.

       The day, and nearness to it, now only separate candidates the name
       already fits: a schedule repeats, and the occurrence being moved is the
       one about to happen rather than the one five weeks out. */
    const apart = Math.abs(Math.round(
      (toDate(c.date, '12:00').getTime() - noon.getTime()) / 864e5));
    const s = name > 0 ? name + (apart === 0 ? 0.05 : 0) - apart * 0.001 : 0;

    return { c: c, s: s };
  });

  report.scanned = scored.length;
  /* the highest scorers whether or not they passed, so a near miss is visible */
  report.best = scored.slice()
    .sort(function (a, b) { return b.s - a.s; })
    .slice(0, 5)
    .map(function (x) { return x.c.date + ' ' + x.c.title + '  = ' + x.s.toFixed(2); });

  const hits = scored
    .filter(function (x) { return x.s > 0; })
    .sort(function (a, b) { return b.s - a.s; })
    .slice(0, 5)
    .map(function (x) { return x.c; });

  return { list: hits, report: report };
}

// ---------- step 2: confirmed event -> calendar ----------
/**
 * The EventColor for whoever the title names, or null for an event that names
 * nobody. A colour name that is not in the enum resolves to null rather than
 * throwing — a typo in the config block must not stop an event being created.
 *
 * Both sides of the separator count: the name buttons write "[name] - event",
 * but the haircut template above is "תספורת - [name]", and that is just as
 * much that person's event. Prefixes are checked first so "דנה - משחק מול
 * איתי" belongs to דנה, whichever order the config happens to be written in.
 */
function colorFor(title) {
  const t = String(title || '');
  /* the other way round — "חוג - דנה" — which is how the model used to write it
     and how an event may still sit in the calendar */
  const trailing = function (name) {
    if (t.length <= name.length) return false;
    const end = t.slice(-name.length);
    if (end !== name && foldHe(end) !== foldHe(name)) return false;
    return /[-–—][ \u00a0]*$/.test(t.slice(0, t.length - name.length));
  };

  const colors = personColor();
  for (const name in colors) {
    if (leadLength(t, name)) return CalendarApp.EventColor[colors[name]] || null;
  }
  for (const name in colors) {
    if (trailing(name)) return CalendarApp.EventColor[colors[name]] || null;
  }
  return null;
}

/* One event of the source week, moved by the same number of days as the week
 * itself, and stripped of everything that belonged to the original: its id,
 * its series, whoever created it. What comes back is an ordinary new event.
 */
function shiftedCopy(c, shift) {
  return {
    title:    c.title,
    date:     plusDays(c.date, shift),
    start:    c.allDay ? '' : c.start,
    end:      c.allDay ? null : c.end,
    location: c.location || '',
    allDay:   !!c.allDay,
    endDate:  (c.allDay && isDate(c.endDate)) ? plusDays(c.endDate, shift) : '',
    needsEnd: false, needsTitle: false, needsLocation: false,
    note: '', repeat: 'none', repeatUntil: ''
  };
}

/* Copying a week is a read of the calendar followed by an ordinary batch of
 * new events — so the reply is shaped exactly like a parse of a message that
 * happened to describe them, and the app's existing queue shows them, edits
 * them and confirms them with nothing new to learn.
 *
 * Nothing is written here. Every copy still passes the confirm screen, which
 * matters more than usual: this is the one request that can propose twenty
 * events from six words.
 */
function copyWeek(out) {
  if (!isDate(out.copyFrom) || !isDate(out.copyTo)) {
    return { ok: false, error: 'לא הבנתי מאיזה שבוע ולאיזה שבוע להעתיק.' };
  }

  const srcSun = sundayOf(out.copyFrom);
  const dstSun = sundayOf(out.copyTo);
  const shift  = Math.round(
    (toDate(dstSun, '12:00').getTime() - toDate(srcSun, '12:00').getTime()) / 864e5);
  if (!shift) return { ok: false, error: 'שבוע המקור ושבוע היעד הם אותו שבוע.' };

  const needle = foldHe(out.findText);
  const found = calendar()
    .getEvents(toDate(srcSun, '00:00'), toDate(plusDays(srcSun, 7), '00:00'))
    .filter(function (e) { return titleMatches(e.getTitle(), needle); })
    .map(function (e) { return shiftedCopy(shape(e), shift); });

  if (!found.length) {
    return { ok: false, error: needle
      ? 'לא נמצאו אירועים שמתאימים ל"' + out.findText + '" בשבוע שביקשת להעתיק.'
      : 'לא נמצאו אירועים בשבוע שביקשת להעתיק.' };
  }

  const events = found.slice(0, MAX_EVENTS);
  return {
    ok: true,
    status: 'event',
    intent: 'create',          // from here on they are new events like any other
    events: events,
    found: found.length,
    overflow: found.length > MAX_EVENTS ? 'cap' : undefined,
    event: events[0]
  };
}

/* Google takes an exclusive end for an all-day event: one day passes only its
 * own date, and a span passes the morning after the last day. Every other part
 * of this app treats the last day as inclusive, so the conversion lives here
 * alone rather than at each call.
 * @returns {{from: Date, to: ?Date, last: string}} `to` is null for a single day.
 */
function allDaySpan(ev) {
  const last = (isDate(ev.endDate) && ev.endDate > ev.date) ? ev.endDate : ev.date;
  return {
    from: toDate(ev.date, '00:00'),
    to:   last === ev.date ? null : toDate(plusDays(last, 1), '00:00'),
    last: last
  };
}

/* A day-long event is not a series: "every week, all of next week" is not a
 * thing the app offers, so repetition is simply not part of this path. */
function createAllDay(ev, user) {
  if (!isDate(ev.date)) return { ok: false, error: 'missing date' };

  const span = allDaySpan(ev);
  const opts = {
    location: ev.location || '',
    description: [ev.note || '', user ? 'נוצר על ידי: ' + user : '']
      .filter(String).join('\n')
  };

  const created = span.to
    ? calendar().createAllDayEvent(ev.title, span.from, span.to, opts)
    : calendar().createAllDayEvent(ev.title, span.from, opts);

  const color = colorFor(ev.title);
  if (color) created.setColor(color);

  return { ok: true, id: created.getId(), when: whenAllDay(ev.date, span.last) };
}

function createEvent(ev, user) {
  if (ev.allDay) return createAllDay(ev, user);
  if (!hhmm(ev.start)) return { ok: false, error: 'missing start time' };
  if (!hhmm(ev.end))   return { ok: false, error: 'missing end time' };

  const start = toDate(ev.date, ev.start);
  const end   = toDate(ev.date, ev.end);
  if (end <= start) end.setDate(end.getDate() + 1); // crosses midnight

  const opts = {
    location: ev.location || '',
    description: [ev.note || '', user ? 'נוצר על ידי: ' + user : '']
      .filter(String).join('\n')
  };

  const color = colorFor(ev.title);

  if (ev.repeat !== 'weekly') {
    const created = calendar().createEvent(ev.title, start, end, opts);
    if (color) created.setColor(color);
    return { ok: true, id: created.getId(), when: whenHe(start, end) };
  }

  /* A series is bounded on purpose. The app always sends an end date — these
     checks are here because the calendar is shared and an unbounded or
     mistyped series is not something anyone wants to undo by hand. */
  const until = String(ev.repeatUntil || '');
  if (!isDate(until)) {
    return { ok: false, error: 'סדרה חוזרת חייבת תאריך סיום.' };
  }
  if (until < ev.date) {
    return { ok: false, error: 'תאריך סיום הסדרה מוקדם מהאירוע עצמו.' };
  }
  if (until > plusDays(ev.date, MAX_SERIES_DAYS)) {
    return { ok: false, error: 'סדרה חוזרת מוגבלת לשנתיים קדימה.' };
  }

  /* until() is inclusive of the moment it is given, not of the day: handing it
     midnight would drop the last occurrence, so it gets the end of that day. */
  const rule = CalendarApp.newRecurrence()
    .addWeeklyRule()
    .until(toDate(until, '23:59'));

  const series = calendar().createEventSeries(ev.title, start, end, rule, opts);
  if (color) series.setColor(color);

  return {
    ok: true,
    id: series.getId(),
    when: whenHe(start, end),
    repeat: 'weekly',
    count: weeklyCount(ev.date, until)
  };
}

/** How many weekly occurrences fit between two dates, both ends included. */
function weeklyCount(fromIso, untilIso) {
  const days = Math.round(
    (toDate(untilIso, '12:00').getTime() - toDate(fromIso, '12:00').getTime()) / 864e5
  );
  return days < 0 ? 0 : Math.floor(days / 7) + 1;
}

// ---------- step 2b: confirmed edit -> existing calendar event ----------
/**
 * `scope` is 'instance' or 'series'. getEventById returns the single
 * occurrence for a recurring event, so the default touches nothing else; a
 * series edit is asked for explicitly, by a button the app shows only for a
 * recurring event. Any other scope is refused rather than quietly widened.
 */
/* The one action with nothing to undo. It never searches: it takes the id of
 * an event the user has already seen on screen and confirmed, so what is
 * deleted is always what was shown. */
function deleteEvent(id, scope) {
  if (!id) return { ok: false, error: 'missing event id' };
  if (scope && scope !== 'instance' && scope !== 'series') {
    return { ok: false, error: 'unsupported scope' };
  }

  const target = calendar().getEventById(id);
  if (!target) return { ok: false, error: 'event not found' };

  /* Read before deleting — afterwards there is nothing left to ask. */
  const title = target.getTitle();
  const when  = whenHe(target.getStartTime(), target.getEndTime());
  const whole = scope === 'series' && target.isRecurringEvent();

  if (whole) target.getEventSeries().deleteEventSeries();
  else       target.deleteEvent();

  return { ok: true, title: title, when: when, scope: whole ? 'series' : 'instance' };
}

function updateEvent(id, scope, ev, user) {
  if (!id)       return { ok: false, error: 'missing event id' };
  if (!ev.allDay && !hhmm(ev.start)) return { ok: false, error: 'missing start time' };
  if (!ev.allDay && !hhmm(ev.end))   return { ok: false, error: 'missing end time' };
  if (scope && scope !== 'instance' && scope !== 'series') {
    return { ok: false, error: 'unsupported scope' };
  }

  const target = calendar().getEventById(id);
  if (!target) return { ok: false, error: 'event not found' };

  if (scope === 'series') return updateSeries(target, ev, user);

  target.setTitle(ev.title);

  /* setAllDayDates and setTime each convert the event to their own kind, so an
     event can move between timed and day-long without being made again. */
  let when;
  if (ev.allDay) {
    const span = allDaySpan(ev);
    target.setAllDayDates(span.from, span.to || toDate(plusDays(ev.date, 1), '00:00'));
    when = whenAllDay(ev.date, span.last);
  } else {
    const start = toDate(ev.date, ev.start);
    const end   = toDate(ev.date, ev.end);
    if (end <= start) end.setDate(end.getDate() + 1); // crosses midnight
    target.setTime(start, end);
    when = whenHe(start, end);
  }

  /* An edit that moves an event to another child should move its colour too.
     Only ever set, never cleared: an event whose name was removed keeps the
     colour it had, because setColor has no "back to the board default". */
  const color = colorFor(ev.title);
  if (color) target.setColor(color);

  target.setLocation(ev.location || '');
  target.setDescription(
    [ev.note || '', user ? 'עודכן על ידי: ' + user : ''].filter(String).join('\n')
  );

  return { ok: true, id: target.getId(), when: when };
}

/* Every occurrence at once. CalendarApp can retitle, relocate and recolour a
 * series through the series object, but it cannot say when a series happens:
 * setRecurrence() wants the rule built again from nothing and there is no
 * getRecurrence() to read the old one back, so a weekly-on-Tuesday series
 * would return as whatever this code had guessed. Patching the series' own
 * first event over the REST API leaves the rule untouched, and every
 * occurrence nobody has edited by hand follows it.
 *
 * The date is left alone on purpose. Moving a series to another weekday means
 * rewriting its rule, so a date change stays an edit of one occurrence — the
 * app says so, and withholds this button, before it is asked for.
 *
 * @param {CalendarEvent} target the occurrence the user was looking at
 */
function updateSeries(target, ev, user) {
  if (!target.isRecurringEvent()) return { ok: false, error: 'not a recurring event' };
  const series = target.getEventSeries();

  /* The clock first: it is the only part that can fail, and a series left
     half-edited is worse than one not edited at all. */
  if (!ev.allDay) {
    /* Normalised, not as typed: "4:45" parses fine for CalendarApp but would
       build an invalid timestamp for the REST API. */
    const moved = seriesClock(series.getId(), hhmm(ev.start), hhmm(ev.end));
    if (!moved.ok) return moved;
  }

  series.setTitle(ev.title);

  const color = colorFor(ev.title);
  if (color) series.setColor(color);

  series.setLocation(ev.location || '');
  series.setDescription(
    [ev.note || '', user ? 'עודכן על ידי: ' + user : ''].filter(String).join('\n')
  );

  /* What comes back describes the occurrence the user had on screen: the
     series' other dates did not move, so its own is the honest one to show. */
  const when = ev.allDay
    ? whenAllDay(ev.date, allDaySpan(ev).last || ev.date)
    : whenHe(toDate(ev.date, ev.start), toDate(ev.date, ev.end));

  return { ok: true, id: series.getId(), when: when, scope: 'series' };
}

/* Moves a whole series to another time of day, keeping the day it falls on.
 * The advanced Calendar service is not enabled here and turning it on means
 * editing a manifest that never appears on screen, so this goes straight to
 * the REST API with the token CalendarApp has already been granted — the same
 * scope, no extra consent. Only start and end are sent: a PATCH leaves the
 * recurrence rule, and everything else, as it was.
 *
 * @returns {{ok: boolean, moved?: boolean, error?: string}} moved is false for
 *   an all-day series, which has no clock to move.
 */
function seriesClock(seriesId, start, end) {
  const base = 'https://www.googleapis.com/calendar/v3/calendars/' +
               encodeURIComponent(calendar().getId()) + '/events/' +
               encodeURIComponent(String(seriesId).replace(/@.*$/, ''));
  const auth = { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() };

  const got = UrlFetchApp.fetch(base, { headers: auth, muteHttpExceptions: true });
  if (got.getResponseCode() !== 200) {
    return { ok: false, error: 'לא ניתן לקרוא את הסדרה מהיומן (' + got.getResponseCode() + ')' };
  }

  const master = JSON.parse(got.getContentText());
  if (!master.start || !master.start.dateTime) return { ok: true, moved: false };

  /* The series' own first day, in its own timezone — the rule hangs off it. */
  const first = String(master.start.dateTime).slice(0, 10);
  const last  = end <= start ? plusDays(first, 1) : first;   // crosses midnight
  const res = UrlFetchApp.fetch(base, {
    method: 'patch',
    contentType: 'application/json',
    headers: auth,
    payload: JSON.stringify({
      start: { dateTime: first + 'T' + start + ':00', timeZone: TZ },
      end:   { dateTime: last  + 'T' + end   + ':00', timeZone: TZ }
    }),
    muteHttpExceptions: true
  });
  if (res.getResponseCode() >= 300) {
    return { ok: false, error: 'עדכון שעת הסדרה נכשל: ' + res.getContentText().slice(0, 200) };
  }
  return { ok: true, moved: true };
}

/* The same name written back whole, wherever it sits in a line. The model drops
 * the opening letter when it reads it as a word — "בלפור" becomes "לפור" — and
 * that happens in a title as readily as in a location, since such a name can be
 * a coach as easily as a place.
 *
 * A word is only restored when it is exactly a configured name minus that one
 * letter, so nothing else in the line can be touched. Venues count as names
 * here too: a venue in a title has the same letter to lose.
 */
function keepWhole(text) {
  const raw = String(text || '');
  const names = wholeNames().concat(venues());
  if (!raw.trim() || !names.length) return raw;

  const bare = function (w) {
    return w.replace(/^[("'\[]+/, '').replace(/[,.:;!?)"'\]]+$/, '');
  };
  const lead = function (w) { return (w.match(/^[("'\[]+/) || [''])[0]; };
  const tail = function (w) { return (w.match(/[,.:;!?)"'\]]+$/) || [''])[0]; };

  const words = raw.trim().split(/\s+/);
  let changed = false;

  for (const name of names) {
    const full = foldHe(name).toLowerCase();
    if (full.length < 2 || !/^[בהלמשוכ]$/.test(full.charAt(0))) continue;
    /* the name as the model left it: its own first letter taken for a word.
       Matched across as many words as the name has, so a two-word place is
       found as a phrase and not one half of it. */
    const want = full.slice(1).trim().split(/\s+/).filter(Boolean);
    if (!want.length) continue;

    for (let i = 0; i + want.length <= words.length; i++) {
      let hit = true;
      for (let j = 0; j < want.length && hit; j++) {
        hit = foldHe(bare(words[i + j])).toLowerCase() === want[j];
      }
      if (!hit) continue;
      words.splice(i, want.length,
                   lead(words[i]) + name + tail(words[i + want.length - 1]));
      changed = true;
    }
  }

  /* Only a line that was actually repaired is rebuilt, so nothing else about
     the spacing of a title is quietly rewritten. */
  return changed ? words.join(' ') : raw;
}

/* A venue whose own name opens with ב or ל — "בלפור" — loses that letter when
 * the model reads it as the word "at": "האימון בבלפור" comes back with the
 * place named "לפור". The configured list settles it, since a name that is one
 * letter short of a known venue, or one letter long, is that venue.
 *
 * Only the letters that are also words are allowed to differ, so this can never
 * turn one venue into another — and a place that is not on the list at all is
 * returned exactly as it was said.
 */
function snapVenue(where) {
  const raw = String(where || '').trim();
  const list = venues();
  if (!raw || !list.length) return raw;

  const want = foldHe(raw).toLowerCase();
  const particle = /^[בהלמשוכ]{1,2}$/;
  for (const v of list) {
    if (foldHe(v).toLowerCase() === want) return v;          // already the name
  }
  for (const v of list) {
    const name = foldHe(v).toLowerCase();
    /* the name with its opening letter eaten, or with one stuck on the front */
    if (name.length > want.length && name.slice(name.length - want.length) === want &&
        particle.test(name.slice(0, name.length - want.length))) return v;
    if (want.length > name.length && want.slice(want.length - name.length) === name &&
        particle.test(want.slice(0, want.length - name.length))) return v;
  }
  return raw;
}

/* The clock a family message keeps: "ב-5" is five in the afternoon. Hours 1 to 7
 * are the ones nobody means literally — practice, clubs, visits and meals all
 * fall after noon — while 8 to 12 are read as they were said, so "בשעה 8" stays
 * the morning.
 *
 * Anything in the message that states a part of the day stops this for every
 * event in it, in either direction: a person who wrote "בבוקר", "לפנות בוקר" or
 * AM anywhere said what they meant, and so did one who wrote a leading-zero
 * "05:00". Without such a word — and a photo carries none — the model's own
 * reading stands, since there is nothing here to check it against.
 *
 * @param {string} said  the user's own words, never the model's reply
 */
function afternoonHours(ev, said) {
  if (ev.allDay || !ev.start) return;
  const words = foldHe(said);
  if (!words) return;
  if (/בבוקר|לפנות בוקר|השכמ|בהשכמה/.test(words)) return;
  if (/\bam\b|a\.m\./i.test(words)) return;
  if (/0[1-7]:[0-5][0-9]/.test(words)) return;      // "05:00" was said in full

  const hour = function (t) { return Number(String(t).slice(0, 2)); };
  const bump = function (t) { return ('0' + (hour(t) + 12)).slice(-2) + String(t).slice(2); };

  if (hour(ev.start) < 1 || hour(ev.start) > 7) return;
  const was = ev.start;
  ev.start = bump(ev.start);
  if (!ev.end) return;

  /* The end follows the start it belongs to: "5 עד 8" is 17:00 to 20:00, not an
     event that runs to the following morning. */
  if (hour(ev.end) >= 1 && hour(ev.end) <= 7) ev.end = bump(ev.end);
  else if (ev.end < ev.start && hour(ev.end) <= 11 && ev.end > was) ev.end = bump(ev.end);
}

/** Builds a Date in Israel time — handles winter/summer clock automatically. */
/* The model is asked for HH:mm and usually obliges, but "4:45", "16.45" and a
 * stray space have all turned up. An unusable time has to become no time at
 * all rather than travel on as a value: in update mode the app prefers any
 * non-empty field over what the calendar already holds, so a time the model
 * could not express properly quietly erased a real one.
 * @returns {string} 'HH:mm', or '' when it is not a time.
 */
function hhmm(v) {
  const m = String(v == null ? '' : v).trim().match(/^(\d{1,2})[:.](\d{2})$/);
  if (!m) return '';
  const h = Number(m[1]), min = Number(m[2]);
  if (h > 23 || min > 59) return '';
  return ('0' + h).slice(-2) + ':' + ('0' + min).slice(-2);
}

function toDate(dateStr, timeStr) {
  return Utilities.parseDate(dateStr + ' ' + timeStr, TZ, 'yyyy-MM-dd HH:mm');
}

/**
 * "יום שלישי 4.11.2025 16:00–17:30" — 24h, Hebrew weekday. Both ends, since
 * this line is the whole summary of what was written, and after a batch it is
 * the only place any of it is read.
 *
 * SimpleDateFormat's EEEE has no locale here and emits English, so the day name
 * is looked up rather than formatted.
 *
 * @param {Date}  start
 * @param {Date=} end   omitted only where there is nothing to show
 */
/* An all-day event has no clock to report, so the line says the span instead.
 * Both ends are inclusive, which is how a person reads "12 עד 14 בנובמבר".
 * The word עד rather than a dash on purpose: a neutral dash between two runs
 * ending in digits gets reordered in a Hebrew line, which is the fault that
 * once had 16:30–18:00 reading back as 18:00–16:30.
 */
function whenAllDay(fromISO, lastISO) {
  const label = function (iso) {
    const p = iso.split('-').map(Number);
    const wd = new Date(Date.UTC(p[0], p[1] - 1, p[2])).getUTCDay();
    return HE_DAYS[wd] + ' ' + p[2] + '.' + p[1] + '.' + p[0];
  };
  if (!isDate(lastISO) || lastISO === fromISO) return label(fromISO) + ' · כל היום';

  const days = Math.round(
    (toDate(lastISO, '12:00').getTime() - toDate(fromISO, '12:00').getTime()) / 864e5) + 1;
  return label(fromISO) + ' עד ' + label(lastISO) + ' · ' + days + ' ימים';
}

function whenHe(start, end) {
  const iso = Utilities.formatDate(start, TZ, 'yyyy-MM-dd').split('-').map(Number);
  const wd  = new Date(Date.UTC(iso[0], iso[1] - 1, iso[2])).getUTCDay();
  const day = HE_DAYS[wd] + ' ' + iso[2] + '.' + iso[1] + '.' + iso[0];
  const from = Utilities.formatDate(start, TZ, 'HH:mm');
  if (!end) return day + ' ' + from;

  /* An event that runs past midnight ends on the following day, and saying so
     is worth more than keeping the line short. */
  const crosses = Utilities.formatDate(end, TZ, 'yyyy-MM-dd') !==
                  Utilities.formatDate(start, TZ, 'yyyy-MM-dd');
  const to = Utilities.formatDate(end, TZ, 'HH:mm');

  /* The dash between two times is a neutral character, and in a Hebrew line it
     takes the paragraph's direction — which splits the range into two runs laid
     out right to left, so "16:30–18:00" is read back as 18:00–16:30. Wrapping
     it in an isolate keeps the pair together and in order. */
  const range = LRI + from + '–' + to + PDI;
  return day + ' ' + range + (crosses ? ' (למחרת)' : '');
}

/* Unicode isolates: everything between them lays out left-to-right on its own,
   without disturbing the direction of the text around it. */
const LRI = '⁦';
const PDI = '⁩';

// ---------- one-off: clear out a batch that was entered by mistake ----------
/* Set these three, run listMatching() to see exactly what is caught, and only
 * then run removeMatching(). Nothing calls either of them.
 *
 * The two-step is the point: a title fragment is a blunt instrument, and the
 * difference between the right five events and someone's whole season is one
 * careless word. Read the list first. */
const PURGE_TEXT = '';              // a title fragment; nothing runs while empty
const PURGE_FROM = '2026-09-03';    // yyyy-MM-dd, inclusive
const PURGE_TO   = '2027-09-03';    // yyyy-MM-dd, exclusive

/** Everything whose title contains PURGE_TEXT in the window. Deletes nothing. */
function listMatching() {
  const hits = matchingEvents();
  hits.forEach(function (e) {
    const c = shape(e);
    Logger.log((c.recurring ? '[series] ' : '[single] ') +
               c.date + ' ' + c.start + '-' + c.end + '  ' + c.title);
  });
  Logger.log('--- ' + hits.length + ' event(s) match "' + PURGE_TEXT + '" between ' +
             PURGE_FROM + ' and ' + PURGE_TO + '. Nothing was deleted.');
}

/** Deletes what listMatching() showed. A recurring event goes as one series. */
function removeMatching() {
  const hits = matchingEvents();
  const doneSeries = {};
  let gone = 0, failed = 0;

  hits.forEach(function (e) {
    try {
      const title = e.getTitle();
      const when  = shape(e).date;
      if (e.isRecurringEvent()) {
        /* getEventSeries() hands back the series itself; there is no
           getEventSeriesId(), and an instance id is not a series id. */
        const series = e.getEventSeries();
        const id = series.getId();
        if (doneSeries[id]) return;
        doneSeries[id] = true;
        series.deleteEventSeries();
        Logger.log('deleted series: ' + title);
      } else {
        e.deleteEvent();
        Logger.log('deleted: ' + when + '  ' + title);
      }
      gone++;
    } catch (err) {
      failed++;
      Logger.log('could not delete "' + e.getTitle() + '": ' + err);
    }
  });

  Logger.log('--- deleted ' + gone + ', failed ' + failed);
}

function matchingEvents() {
  const needle = String(PURGE_TEXT).trim();
  if (!needle) throw new Error('PURGE_TEXT is empty — that would match everything');

  return calendar()
    .getEvents(toDate(PURGE_FROM, '00:00'), toDate(PURGE_TO, '00:00'))
    .filter(function (e) { return e.getTitle().indexOf(needle) !== -1; });
}

// ---------- one-off: bring existing events up to the current colours ----------
/**
 * Colour is applied when an event is written, so changing PERSON_COLOR leaves
 * everything already on the board as it was. Run this from the editor once
 * after changing the colours to bring the back catalogue into line.
 *
 * Nothing calls it — it is a bulk write across a shared calendar and should
 * happen because someone decided it should, not as a side effect of a deploy.
 * Safe to re-run: an event already the right colour is left untouched, and one
 * that names nobody is never given a colour it did not have.
 *
 * A recurring event is recoloured on its series, once, rather than per
 * occurrence — colouring instances one at a time would split the series into
 * exceptions.
 */
function recolorExisting() {
  const from = toDate(plusDays(Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd'), -RECOLOR_BACK), '00:00');
  const to   = toDate(plusDays(Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd'),  RECOLOR_AHEAD), '00:00');

  const events = calendar().getEvents(from, to);
  const doneSeries = {};
  let changed = 0, already = 0, skipped = 0, failed = 0;

  for (const e of events) {
    const want = colorFor(e.getTitle());
    if (!want) { skipped++; continue; }          // names nobody: leave it alone

    try {
      let target = e;
      if (e.isRecurringEvent()) {
        target = e.getEventSeries();             // the series, not an instance id
        const id = target.getId();
        if (doneSeries[id]) continue;            // the series was handled already
        doneSeries[id] = true;
      }
      if (String(target.getColor()) === String(want)) { already++; continue; }
      target.setColor(want);
      changed++;
      Logger.log('recoloured: ' + e.getTitle() + '  (' + shape(e).date + ')');
    } catch (err) {
      failed++;
      Logger.log('could not recolour "' + e.getTitle() + '": ' + err);
    }
  }

  Logger.log('scanned ' + events.length + ' events from ' +
             Utilities.formatDate(from, TZ, 'yyyy-MM-dd') + ' to ' +
             Utilities.formatDate(to, TZ, 'yyyy-MM-dd'));
  Logger.log('changed ' + changed + ', already right ' + already +
             ', no name ' + skipped + ', failed ' + failed);
}

// ---------- run this once from the editor to verify setup ----------
/* Run this from the editor after setting the Script Properties. It says what
 * is configured and what is missing, then proves the model can be reached. */
function testSetup() {
  Logger.log('version: ' + BACKEND_VERSION);

  ['ANTHROPIC_KEY', 'SHARED_SECRET', 'CALENDAR_ID'].forEach(function (k) {
    Logger.log(k + ': ' + (PROPS.getProperty(k) ? 'set' : 'MISSING — required'));
  });

  Logger.log('calendar: ' + calendar().getName());

  /* Optional, and worth naming individually: a deployment missing all four
     works, but reads a family's shorthand no better than a stranger would. */
  Logger.log('PEOPLE: ' + (people().length ? people().join(', ') : '(none)'));
  const colors = personColor();
  Logger.log('PERSON_COLOR: ' + (Object.keys(colors).length
    ? Object.keys(colors).map(function (n) { return n + '=' + colors[n]; }).join(', ')
    : '(none)'));
  Logger.log('VENUES: ' + (venues().length ? venues().join(' / ') : '(none)'));
  Logger.log('WHOLE_NAMES: ' +
             (wholeNames().length ? wholeNames().join(' / ') : '(none)'));
  const groups = teams();
  Logger.log('TEAMS: ' + (teamNames().length
    ? teamNames().map(function (g) { return g + '=' + groups[g]; }).join(', ')
    : '(none — club rosters will not be split by child)'));
  const titles = titleMap();
  Logger.log('TITLES: ' + (Object.keys(titles).length
    ? Object.keys(titles).map(function (p) { return p + ' -> ' + titles[p]; }).join(', ')
    : '(none)'));
  Logger.log('TEMPLATES: ' + (templates() ? 'set' : '(none)'));

  /* What the model and the app are actually given. PEOPLE on its own has been
     read as the whole family more than once; it is one of three sources. */
  Logger.log('names in use: ' + (knownPeople().length
    ? knownPeople().join(', ') : '(none — no name will ever be put in a title)'));

  const extra = knownPeople().filter(function (n) { return people().indexOf(n) === -1; });
  if (extra.length) {
    Logger.log('note: taken from PERSON_COLOR/TEAMS, not listed in PEOPLE — ' +
      extra.join(', ') + '. They work; adding them to PEOPLE makes it explicit.');
  }
  // all of these should come back as events with a title — never as a question
  /* v36 smoke-tested name recognition and venue snapping with one hardcoded
     sentence about one family. Built from this deployment's own configuration
     it tests the same two things, for whoever is actually running it. */
  const who = knownPeople()[0] || '';
  const where = venues()[0] || '';
  if (who || where) {
    Logger.log(JSON.stringify(parseText(
      'מחר אימון' + (who ? ' ל' + who : '') + (where ? ' ב' + where : '') + ' 16:00-17:30')));
  }

  Logger.log(JSON.stringify(parseText('מחר יש אימון ב-17:00')));
  Logger.log(JSON.stringify(parseText('אסיפת הורים ביום שלישי ב-20:00')));
  // three events, one per training day — not one event, and not three copies
  Logger.log(JSON.stringify(parseText(
    'לוח האימונים: ראשון 17:00-18:30, שלישי 17:00-18:30, חמישי 16:00-17:30'
  )));
  // still three — repeat="weekly" on each, rather than the same day duplicated
  Logger.log(JSON.stringify(parseText(
    'מהשבוע הבא יש אימונים קבועים כל שבוע: ראשון ושלישי 17:00-18:30, ' +
    'וחמישי 16:00-17:30, עד סוף העונה'
  )));

  /* A club roster, built from this deployment's own groups and laid out the
     way clubs actually send one: three lines an entry, blank line between,
     a date range in the header and a trailing space on each line.

     Four entries, and exactly ONE event should come out. The three that must
     be skipped are the ones that actually failed in the field: a group with a
     direction appended reads like the same group at another pitch, and the
     model happily stripped the direction into the note and claimed the row.
     An unrelated group is the easy case and is here only as a control.

     More than one event means the rules are not holding. Fewer means the
     group name in TEAMS is not spelled the way a message spells it. */
  if (teamNames().length) {
    const group = teamNames()[teamNames().length - 1];   // the plainest one
    Logger.log('roster test — expect exactly 1 event, titled "' +
               groups[group] + ' - ...", Sunday, 15:15, needsEnd=true:');
    Logger.log(JSON.stringify(parseText(
      'לוז לתאריכים הקרובים\n\n' +
      'יום ראשון \n' + group + ' \n15.15\n\n' +
      'יום ראשון \n' + group + ' מזרח \n16.45\n\n' +
      'יום שלישי \n' + group + ' מערב \n15.30\n\n' +
      'יום חמישי \nקבוצה אחרת \n17.00'
    )));
  }
}
