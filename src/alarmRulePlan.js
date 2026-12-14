// Pure timetable row validation, speech formatting, and alarm rule reconciliation.

/**
 * Total text coercion for values that arrive from outside this
 * script (sheet cells, API payloads): strings pass through, other
 * scalars stringify exactly as String() would, and a value whose
 * toString is not callable reads as empty instead of throwing and
 * taking the whole refresh / sync down with it.
 */
export function cellText_(value) {
  if (typeof value === 'string') {
    return value;
  }
  if (value === null || value === undefined) {
    return '';
  }
  try {
    return String(value);
  } catch (e) {
    return '';
  }
}

/**
 * Validates if the row contains a valid date and message text
 * @param {any} scheduledTime
 * @param {any} messageText
 * @returns {boolean}
 */
export function isValidTask(scheduledTime, messageText) {
  // An Invalid Date is still `instanceof Date`; without the NaN
  // check it produced a rule keyed "NaN:NaN" announcing
  // "12時ちょうどです" — a fabricated announcement.
  return (
    (scheduledTime instanceof Date) &&
    !Number.isNaN(scheduledTime.getTime()) &&
    !!messageText
  );
}

/**
 * Builds the message to be spoken by the speaker
 * @param {Date} time
 * @param {string} text
 * @returns {string}
 */
export function buildSpeakingMessage(time, text) {
  const hour = time.getHours() % 12 || 12;
  const minute = time.getMinutes();
  const minutePart = minute ? `${minute}分` : 'ちょうど';
  return `${hour}時${minutePart}です。${text}`;
}

/**
 * Builds the wire-form speech command the alarm app stores, from
 * this script's speaker API URL prefix and the spoken message:
 * "http://host/google-home-speaker-wrapper/-h/…/-v/60/-s/" plus a
 * message becomes "google-home-speaker-wrapper -h … -v 60 -s <…>".
 */
export function buildSyncSpeechCommand(apiUrl, message) {
  const path = String(apiUrl || '').replace(/^https?:\/\/[^/]+/i, '');
  const segments = path.split('/').filter((segment) => segment.length > 0);
  // encodeURIComponent throws URIError on a lone surrogate; speak it
  // as U+FFFD instead of letting one bad character kill the sync.
  // Well-formed text (pairs included) is byte-identical.
  const spoken = cellText_(message).replace(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
    '\uFFFD'
  );
  return `${segments.join(' ')} ${encodeURIComponent(spoken)}`;
}

/**
 * The desired alarm rules for the sheet rows, as a map of "HH:MM"
 * to { command }. Rows without a valid time or text are skipped,
 * a whitespace-only text means the time signal only, and when a
 * time appears twice the last row wins (the grid has unique times).
 */
export function desiredSyncRules(rows, apiUrl) {
  const desired = new Map();
  (Array.isArray(rows) ? rows : []).forEach((row) => {
    // One deformed row must not kill the whole sync.
    if (!Array.isArray(row)) {
      return;
    }
    const [scheduledTime, messageText] = row;
    if (!isValidTask(scheduledTime, messageText)) {
      return;
    }
    const hour = String(scheduledTime.getHours()).padStart(2, '0');
    const minute = String(scheduledTime.getMinutes()).padStart(2, '0');
    const rawText = cellText_(messageText);
    const text = rawText.trim() === '' ? '' : rawText;
    const message = buildSpeakingMessage(scheduledTime, text);
    desired.set(`${hour}:${minute}`, {
      command: buildSyncSpeechCommand(apiUrl, message),
    });
  });
  return Object.fromEntries(desired);
}

/**
 * Diffs the desired rules against the stored map and the rules the
 * alarm app currently holds. A stored rule is kept only when it
 * still exists in the alarm app and its command is unchanged;
 * anything else is deleted and (when still desired) recreated.
 */
export function planSync(desired, stored, currentRules) {
  const currentIds = new Set(
    (Array.isArray(currentRules) ? currentRules : []).map((rule) =>
      rule ? rule.id : undefined
    )
  );
  const toDelete = [];
  const toCreate = [];
  const kept = {};
  Object.entries(desired || {}).forEach(([time, entry]) => {
    const prev = (stored || {})[time];
    if (prev && currentIds.has(prev.id) && prev.command === entry.command) {
      kept[time] = prev;
      return;
    }
    if (prev && currentIds.has(prev.id)) {
      toDelete.push(prev.id);
    }
    toCreate.push({ time, command: entry.command });
  });
  Object.entries(stored || {}).forEach(([time, prev]) => {
    if (!desired || !(time in desired)) {
      if (prev && currentIds.has(prev.id)) {
        toDelete.push(prev.id);
      }
    }
  });
  return { toDelete, toCreate, kept };
}
