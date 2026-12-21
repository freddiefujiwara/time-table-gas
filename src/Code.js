import { buildSpeakingMessage, buildSyncSpeechCommand, desiredSyncRules, isValidTask, planSync } from './alarmRulePlan.js';

export { buildSpeakingMessage, buildSyncSpeechCommand, desiredSyncRules, isValidTask, planSync };

/**
 * Speaker API URL prefix. The real value (which contains a home
 * server host and a LAN address) lives in the script property
 * SPEAKER_API_URL, not in this public source code.
 */
export const getSpeakerApiUrl = () => {
  const url = PropertiesService.getScriptProperties().getProperty('SPEAKER_API_URL');
  if (!url) {
    throw new Error('script property SPEAKER_API_URL is not set');
  }
  return url;
};

/**
 * The web endpoint used to return the whole announcement timetable —
 * the household's daily routine — to anyone who knew the /exec URL,
 * with no authentication. Nothing in the current system consumes it
 * (the timetable is edited in the sheet and synced to alarm-gas by the
 * trigger-driven path below), so it is disabled. The stub stays so old
 * callers get a clear error instead of the data.
 */
export function doGet(e) {
  try {
    // The one exception to the disabled endpoint: the UrlFetch meter
    // readout, behind the URLFETCH_STATS_TOKEN script property.
    var stats = urlFetchStatsResponse_(e);
    if (stats) return stats;
    return ContentService.createTextOutput(
      JSON.stringify({ ok: false, error: 'this endpoint is disabled' })
    ).setMimeType(ContentService.MimeType.JSON);
  } finally {
    flushUrlFetchCountAtExit_();
  }
}

/**
 * Total error rendering for catch blocks: a thrown value whose
 * toString is not callable must not make the error handler itself
 * throw. Real errors render exactly as e.toString() did.
 */
function errorText_(e) {
  try {
    return e.toString();
  } catch (ignored) {
    return 'Unknown error';
  }
}

/**
 * Cleans spaces from the message text and updates the spreadsheet if not empty.
 */
export function refreshMessageText() {
  try {
    refreshMessageText_();
  } finally {
    flushUrlFetchCountAtExit_();
  }
}

function refreshMessageText_() {
  const sheet = SpreadsheetApp.getActiveSheet();
  const range = sheet.getDataRange();
  const values = range.getValues();

  const updatedValues = values.map(row => {
    // Preserve all columns in the row
    const [scheduledTime, messageText, ...rest] = row;
    if (typeof messageText !== 'string') return row;

    const cleaned = messageText.replace(/[\s\u3000]/g, '');
    if (cleaned !== '') {
      const rephrased = callGroq(`${cleaned}」を似たニュアンスで言い換えた文言のみ返せ。解説不要。`);
      Logger.log(`${cleaned} -> ${rephrased}`);
      // An answer that is only a <think> block strips down to '';
      // writing that back would erase the hand-written message, so
      // an empty rephrasing keeps the row, like an Error: result.
      if (typeof rephrased !== 'string' || rephrased === '' || rephrased.startsWith("Error:")) {
        return row;
      }
      return [scheduledTime, rephrased, ...rest];
    }
    return row;
  });

  range.setValues(updatedValues);
}

/**
 * Groq call.
 * Prefers the shared groq-gas wrapper (script property GROQ_GAS_URL,
 * the wrapper's /exec URL) so the Groq API key and model live in one
 * place. Falls back to a direct Groq API call using GROQ_API_KEY /
 * GROQ_MODEL when GROQ_GAS_URL is not set.
 */
export function callGroq(prompt) {
  const scriptProperties = PropertiesService.getScriptProperties();
  const wrapperUrl = scriptProperties.getProperty('GROQ_GAS_URL');
  if (wrapperUrl) {
    return callGroqViaWrapper(wrapperUrl, prompt, scriptProperties);
  }
  return callGroqDirect(scriptProperties, prompt);
}

function callGroqViaWrapper(wrapperUrl, prompt, scriptProperties) {
  const payload = { "p": prompt };
  // groq-gas requires the shared token from the GROQ_GAS_TOKEN script
  // property; send it when configured.
  const token = scriptProperties.getProperty('GROQ_GAS_TOKEN');
  if (token) {
    payload.token = token;
  }
  const options = {
    "method": "post",
    "contentType": "application/json",
    "payload": JSON.stringify(payload),
    "muteHttpExceptions": true
  };

  try {
    const response = meteredFetch_(wrapperUrl, options);
    const json = JSON.parse(response.getContentText());
    if (json && json.error) {
      return "Error: " + (typeof json.error === 'string' ? json.error : JSON.stringify(json.error));
    }
    if (json && typeof json.answer === 'string') {
      return json.answer.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
    }
    return "Error: Invalid response format from groq-gas";
  } catch (e) {
    return "Error: " + errorText_(e);
  }
}

function callGroqDirect(scriptProperties, prompt) {
  const apiKey = scriptProperties.getProperty('GROQ_API_KEY');
  const model = scriptProperties.getProperty('GROQ_MODEL') || "llama-3.1-8b-instant";
  const apiUrl = "https://api.groq.com/openai/v1/chat/completions";

  const payload = {
    "model": model,
    "messages": [{"role": "user", "content": prompt}],
    "temperature": 0.7
  };

  const options = {
    "method": "post",
    "contentType": "application/json",
    "headers": { "Authorization": "Bearer " + apiKey },
    "payload": JSON.stringify(payload),
    "muteHttpExceptions": true
  };

  try {
    const response = meteredFetch_(apiUrl, options);
    const json = JSON.parse(response.getContentText());
    if (json && json.error) {
      return "Error: " + (json.error.message || JSON.stringify(json.error));
    }
    if (json && json.choices && json.choices[0] && json.choices[0].message && json.choices[0].message.content !== undefined) {
      const content = json.choices[0].message.content;
      return content.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
    }
    return "Error: Invalid response format from Groq API";
  } catch (e) {
    return "Error: " + errorText_(e);
  }
}

/**
 * --- Sync to the alarm app ---
 * The sheet stays the single editing surface and stays private to
 * this script: the alarm project never reads it. Instead, this
 * script mirrors every announcement row into a recurring rule in
 * the alarm app (via its sync-token API), and the alarm trigger
 * does the firing. The mapping from sheet time to alarm rule id is
 * kept in the ALARM_SYNC_MAP script property, so the sheet itself
 * is never written to by the sync.
 *
 * Required script properties:
 *   ALARM_EXEC_URL    the alarm web app /exec URL
 *   ALARM_SYNC_TOKEN  the same value as the alarm project's
 *                     SYNC_TOKEN property
 * Setup: run setupTimetableSync() once (installs an on-edit
 * trigger and an hourly trigger, then syncs immediately). This
 * script no longer fires the announcements itself: its firing
 * trigger and firing code were retired in November 2026, once the
 * alarm app had taken over and proved stable.
 */

/**
 * Calls the alarm web app with the sync token. UrlFetchApp follows
 * the web app redirect, so the JSON answer comes back directly.
 */
export function callAlarmApi(body) {
  const properties = PropertiesService.getScriptProperties();
  const url = properties.getProperty('ALARM_EXEC_URL');
  const token = properties.getProperty('ALARM_SYNC_TOKEN');
  if (!url || !token) {
    throw new Error('script properties ALARM_EXEC_URL / ALARM_SYNC_TOKEN are not set');
  }
  const response = meteredFetch_(url, {
    method: 'post',
    contentType: 'text/plain',
    payload: JSON.stringify({ ...body, sync_token: token }),
    muteHttpExceptions: true,
  });
  const result = JSON.parse(response.getContentText());
  if (!result.ok) {
    throw new Error(`alarm API ${body.action} failed: ${result.error || 'unknown error'}`);
  }
  return result;
}

/**
 * Mirrors the sheet into alarm rules. Runs on sheet edits and
 * hourly; concurrent runs are skipped (the next run reconciles).
 */
export function syncTimetableToAlarm() {
  try {
    syncTimetableToAlarm_();
  } finally {
    flushUrlFetchCountAtExit_();
  }
}

function syncTimetableToAlarm_() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(30 * 1000)) {
    Logger.log('timetable sync skipped: another run holds the lock');
    return;
  }
  try {
    const rows = SpreadsheetApp.getActiveSheet().getDataRange().getValues();
    const desired = desiredSyncRules(rows, getSpeakerApiUrl());
    const properties = PropertiesService.getScriptProperties();
    let stored = {};
    try {
      stored = JSON.parse(properties.getProperty('ALARM_SYNC_MAP') || '{}') || {};
    } catch (e) {
      stored = {};
    }
    const current = callAlarmApi({ action: 'list_rules' }).rules || [];
    const plan = planSync(desired, stored, current);
    plan.toDelete.forEach((id) => callAlarmApi({ action: 'delete_rule', id }));
    const nextMap = { ...plan.kept };
    plan.toCreate.forEach((item) => {
      const created = callAlarmApi({
        action: 'set_rule',
        time: item.time,
        commands: [item.command],
      });
      nextMap[item.time] = { id: created.rule.id, command: item.command };
    });
    properties.setProperty('ALARM_SYNC_MAP', JSON.stringify(nextMap));
    Logger.log(
      `timetable sync: kept ${Object.keys(plan.kept).length}, ` +
        `created ${plan.toCreate.length}, deleted ${plan.toDelete.length}`
    );
  } finally {
    lock.releaseLock();
  }
}

/**
 * One-time setup: (re)installs the sync triggers — on sheet edit
 * and hourly — and runs the first sync.
 */
export function setupTimetableSync() {
  const spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
  ScriptApp.getProjectTriggers().forEach((trigger) => {
    if (trigger.getHandlerFunction() === 'syncTimetableToAlarm') {
      ScriptApp.deleteTrigger(trigger);
    }
  });
  ScriptApp.newTrigger('syncTimetableToAlarm').forSpreadsheet(spreadsheet).onEdit().create();
  ScriptApp.newTrigger('syncTimetableToAlarm').timeBased().everyHours(1).create();
  syncTimetableToAlarm();
}

/**
 * Utility function to list available Groq models for debugging
 */
export function listGroqModels() {
  try {
    return listGroqModels_();
  } finally {
    flushUrlFetchCountAtExit_();
  }
}

function listGroqModels_() {
  const scriptProperties = PropertiesService.getScriptProperties();
  const apiKey = scriptProperties.getProperty('GROQ_API_KEY');
  const apiUrl = "https://api.groq.com/openai/v1/models";

  const options = {
    "method": "get",
    "headers": { "Authorization": "Bearer " + apiKey },
    "muteHttpExceptions": true
  };

  try {
    const response = meteredFetch_(apiUrl, options);
    const content = response.getContentText();
    Logger.log("Available Models: " + content);
    return content;
  } catch (e) {
    const errorMsg = "Error: " + errorText_(e);
    Logger.log(errorMsg);
    return errorMsg;
  }
}

// --- UrlFetch usage meter ---
// Counts UrlFetchApp.fetch/fetchAll per Pacific-time day
// (urlfetch_count_YYYY-MM-DD in script properties, 14 days kept).
// Counts are buffered in memory for the life of one execution and
// written to script properties only on flush: when 50 are pending,
// when a fetch happens 10+ seconds after the first pending count
// AND at least 20 are pending, before urlfetch_stats is read
// (regardless of the pending count), and at the exit of the main
// entry points only when at least 20 are pending
// (flushUrlFetchCountAtExit_ in a finally). A flush is one
// getProperty + one setProperty per pending day (normally one day),
// under the script lock so concurrent executions cannot overwrite
// each other's increment; if the lock cannot be taken quickly the
// pending counts are discarded instead of blocking.
// Best-effort undercounting is accepted by design: an execution that
// fetched fewer than 20 times writes nothing at exit (its counts are
// discarded, so small executions cause no Properties read/write at
// all), and lock contention discards counts too. The meter therefore
// reports a lower bound, never an exact total. Metering failures
// never block the real request, and metering itself uses no
// UrlFetch. Pending counts that could not be flushed for other
// reasons stay in memory and are retried on a later flush.
var urlFetchPending_ = {};
var urlFetchPendingTotal_ = 0;
var urlFetchPendingSince_ = 0;
function urlFetchPacificDate_(date) {
  date = date || new Date();
  try {
    if (typeof Utilities !== 'undefined' && Utilities && Utilities.formatDate) {
      return Utilities.formatDate(date, 'America/Los_Angeles', 'yyyy-MM-dd');
    }
  } catch (e) { /* fall through */ }
  var parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date);
  var part = function (t) { return parts.find(function (p) { return p.type === t; }).value; };
  return part('year') + '-' + part('month') + '-' + part('day');
}
function discardUrlFetchPending_() {
  urlFetchPending_ = {};
  urlFetchPendingTotal_ = 0;
  urlFetchPendingSince_ = 0;
}
export function flushUrlFetchCount_() {
  var lock = null;
  var locked = false;
  try {
    if (urlFetchPendingTotal_ <= 0) return;
    // Serialize the get+set below across concurrent executions so
    // increments cannot overwrite each other. Short tryLock only:
    // metering must not block the real work, so on contention the
    // pending counts are discarded (best-effort undercount). Where
    // LockService is unavailable (unit tests), flush unlocked.
    try {
      if (typeof LockService !== 'undefined' && LockService
          && typeof LockService.getScriptLock === 'function') {
        lock = LockService.getScriptLock();
        if (lock && typeof lock.tryLock === 'function') {
          if (!lock.tryLock(1000)) {
            discardUrlFetchPending_();
            return;
          }
          locked = true;
        }
      }
    } catch (e) { lock = null; locked = false; }
    try {
      var props = PropertiesService.getScriptProperties();
      Object.keys(urlFetchPending_).forEach(function (day) {
        var n = urlFetchPending_[day];
        var key = 'urlfetch_count_' + day;
        var current = parseInt(props.getProperty(key), 10);
        props.setProperty(key, String((isFinite(current) && current > 0 ? current : 0) + n));
        delete urlFetchPending_[day];
        urlFetchPendingTotal_ -= n;
      });
      urlFetchPendingSince_ = 0;
      try {
        if (props.getProperties && props.deleteProperty) {
          var today = urlFetchPacificDate_();
          var cutoffDate = new Date(today + 'T00:00:00Z');
          cutoffDate.setUTCDate(cutoffDate.getUTCDate() - 13);
          var cutoff = cutoffDate.toISOString().slice(0, 10);
          Object.keys(props.getProperties()).forEach(function (k) {
            var m = k.match(/^urlfetch_count_(\d{4}-\d{2}-\d{2})$/);
            if (m && m[1] < cutoff) props.deleteProperty(k);
          });
        }
      } catch (e) { /* cleanup is best-effort */ }
    } finally {
      if (locked && lock && typeof lock.releaseLock === 'function') {
        try { lock.releaseLock(); } catch (e) { /* ignore */ }
      }
    }
  } catch (e) {
    // Keep whatever is still pending; retry on a later flush, but not
    // on every fetch in between.
    urlFetchPendingSince_ = Date.now();
  }
}
// Entry-point exit flush: only 20+ pending counts are worth a
// Properties read/write. Fewer are discarded, so an execution that
// fetched once (or a handful of times) touches Properties not at
// all for metering. Best-effort undercount by design (see above);
// urlfetch_stats still flushes regardless of the count.
export function flushUrlFetchCountAtExit_() {
  try {
    if (urlFetchPendingTotal_ < 20) {
      discardUrlFetchPending_();
      return;
    }
  } catch (e) { /* fall through to the flush below */ }
  flushUrlFetchCount_();
}
export function recordUrlFetch_(count) {
  try {
    var n = Math.floor(Number(count == null ? 1 : count));
    if (!isFinite(n) || n <= 0) return;
    var now = Date.now();
    if (urlFetchPendingTotal_ <= 0) urlFetchPendingSince_ = now;
    var day = urlFetchPacificDate_();
    urlFetchPending_[day] = (urlFetchPending_[day] || 0) + n;
    urlFetchPendingTotal_ += n;
    if (urlFetchPendingTotal_ >= 50
        || (urlFetchPendingTotal_ >= 20 && now - urlFetchPendingSince_ >= 10000)) {
      flushUrlFetchCount_();
    }
  } catch (e) { /* metering only */ }
}
export function meteredFetch_() {
  recordUrlFetch_(1);
  return UrlFetchApp.fetch.apply(UrlFetchApp, arguments);
}
export function meteredFetchAll_(requests) {
  recordUrlFetch_(requests && requests.length ? requests.length : 0);
  return UrlFetchApp.fetchAll(requests);
}
export function urlFetchStats_() {
  flushUrlFetchCount_();
  var counts = {};
  try {
    var all = PropertiesService.getScriptProperties().getProperties();
    Object.keys(all).forEach(function (k) {
      var m = k.match(/^urlfetch_count_(\d{4}-\d{2}-\d{2})$/);
      if (m) counts[m[1]] = parseInt(all[k], 10) || 0;
    });
  } catch (e) { /* empty */ }
  // Anything still pending could not be flushed; count it in memory
  // so the readout is not short by that much.
  Object.keys(urlFetchPending_).forEach(function (day) {
    counts[day] = (counts[day] || 0) + urlFetchPending_[day];
  });
  return counts;
}
// action=urlfetch_stats readout, behind the URLFETCH_STATS_TOKEN
// script property (fails closed while the property is unset: this
// endpoint has no other owner authentication to reuse). Returns null
// when the request is not for urlfetch_stats.
export function urlFetchStatsResponse_(e) {
  var action = e && e.parameter && e.parameter.action;
  var token = e && e.parameter && e.parameter.token;
  if (e && e.postData && e.postData.contents) {
    try {
      var body = JSON.parse(e.postData.contents);
      if (!action) action = body.action;
      if (!token) token = body.token;
    } catch (err) { /* ignore */ }
  }
  if (action !== 'urlfetch_stats') return null;
  var expected = null;
  try {
    expected = PropertiesService.getScriptProperties().getProperty('URLFETCH_STATS_TOKEN');
  } catch (err) { /* fail closed below */ }
  var payload = expected && token === expected
    ? { ok: true, counts: urlFetchStats_() }
    : { ok: false, error: 'Unauthorized.' };
  return ContentService.createTextOutput(JSON.stringify(payload))
    .setMimeType(ContentService.MimeType.JSON);
}
