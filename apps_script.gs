    /**
    * Budget Tracker — Apps Script for a fresh Google Sheet.
    *
    * Three things this script does:
    *   1. onOpen()  — pulls every account_statement_*.csv attachment from your Gmail
    *                  (last 30 days) into the "Bank Statement" tab. Full refresh each time.
    *   2. doGet(e)  — returns JSON of all tabs to the budget_tracker.html app.
    *   3. doPost(e) — handles writes from the app (append history, save budget/rules/settings).
    *
    * SETUP (one-time, ~5 min):
    *   1. Create a new Google Sheet, name it (e.g.) "Budget Tracker 2026".
    *   2. Extensions → Apps Script. Delete the placeholder Code.gs. Paste this whole file.
    *   3. Set your SHARED_TOKEN — a long random string (~32 chars; any password
    *      generator works). You'll paste the same string into the HTML's Setup tab.
    *      RECOMMENDED: store it as a Script Property, not in the code below, so it
    *      survives script updates — see "KEYS: STORE THEM AS PROPERTIES" below.
    *      Quick alternative: just edit the SHARED_TOKEN constant below.
    *   4. Save (disk icon, Ctrl+S).
    *   5. Click "Deploy" → "New deployment" → gear icon → "Web app".
    *        Description:    anything
    *        Execute as:     Me
    *        Who has access: Anyone with the link
    *      Click "Deploy". Authorize when prompted:
    *        - Pick your Google account.
    *        - On the "Google hasn't verified this app" screen: click "Advanced"
    *          → "Go to Untitled project (unsafe)" → "Allow". This is normal for
    *          your own personal Apps Script projects.
    *      Copy the "Web app URL" that appears. Paste it (and SHARED_TOKEN)
    *      into the budget tracker HTML's Setup tab.
    *   6. Close the Apps Script tab and reload the Sheet. onOpen() fires:
    *      tabs auto-create with sensible defaults, and Gmail starts getting pulled.
    *
    * KEYS: STORE THEM AS PROPERTIES (important — read this before updating):
    *   Anything hardcoded in the code below (i.e. the SHARED_TOKEN constant) is
    *   WIPED every time you paste a newer version of this script to update it.
    *   Keys kept in Script Properties survive updates untouched. So store secrets
    *   there, not in the code:
    *     Apps Script editor → ⚙️ Project Settings → Script properties → Add:
    *       SHARED_TOKEN   = <your long random string>
    *       GEMINI_API_KEY = <your AIza... key>   (only if you use AI PDF parsing)
    *   getSharedToken_() reads SHARED_TOKEN from Properties first, falling back to
    *   the constant only if the Property is absent. GEMINI_API_KEY is ALWAYS read
    *   from Properties (it never lives in code). Bonus: a token in Properties can
    *   be rotated without redeploying — reads pick up the new value on each call.
    *
    * UPDATING THE SCRIPT LATER:
    *   Paste the new version over the old, Save, then Deploy → Manage deployments
    *   → ✏️ → New version → Deploy. If your keys are in Script Properties, that's
    *   it — they're preserved. If you left SHARED_TOKEN in the constant, you must
    *   re-enter it after every paste, or the app's requests start failing.
    */

    // ============================================================================
    // CONFIG — set these once
    // ============================================================================
    const SHARED_TOKEN = 'CHANGE-ME-TO-A-LONG-RANDOM-STRING';
    const BANK_EMAIL   = 'your-email@example.com';
    // We accept statements from:
    //   1. Yourself (CSVs you forward)                → from:me
    //   2. Any major SA bank's automated email sender → bank domain match
    // Per-attachment filters inside pullStatements_ narrow down to actual
    // statement files, so a broader Gmail query is safe.
    const GMAIL_QUERY  = '(from:me OR from:capitecbank.co.za OR from:fnb.co.za OR from:standardbank.co.za OR from:nedbank.co.za OR from:absa.co.za OR from:tymebank.co.za OR from:investec.com OR from:discoverybank.co.za) newer_than:30d has:attachment';

    // ============================================================================
    // TAB DEFINITIONS
    // ============================================================================
    const T_RAW       = 'Bank Statement';
    const T_HISTORY   = 'Transactions';
    const T_BUDGET    = 'Budget';
    const T_OVERRIDES = 'Budget Overrides';  // per-cycle adjustments to budget lines
    const T_CYCLEDATES= 'Cycle Dates';       // per-cycle start-date overrides (early paydays etc)
    const T_RULES     = 'Rules';
    const T_SETTINGS  = 'Settings';

    const HEADERS = {
      // 'Source' tags how a row got here: 'csv' (regenerated from email every
      // pull) or 'pdf' (parsed once by Gemini, then preserved — never re-parsed).
      [T_RAW]:       ['Nr','Account','Posting Date','Transaction Date','Description','Original Description','Parent Category','Category','Money In','Money Out','Fee','Balance','Source'],
      [T_HISTORY]:   ['Account','Posting Date','Transaction Date','Description','Original Description','Parent Category','Category','Money In','Money Out','Fee','Line','Splits','Budget Date','Posted At'],
      // Forecast columns:
      //   Forecast = 'daily' | 'fixed' | 'petrol' | '' (none)
      //   L/100    = litres per 100 km (only used when Forecast='petrol')
      //   Km/Day   = average km driven per day (only used when Forecast='petrol')
      [T_BUDGET]:    ['Line','Amount','Forecast','L/100','Km/Day'],
      [T_OVERRIDES]: ['Cycle','Line','Amount'],
      // Cycle = the cycle's natural (anchor-derived) start key; Start = the custom
      // start date for that cycle. A cycle runs until the day before the next
      // cycle's effective start, so cycles stay contiguous.
      [T_CYCLEDATES]:['Cycle','Start'],
      [T_RULES]:     ['Line','Type','Value'],
      [T_SETTINGS]:  ['Key','Value'],
    };

    // ============================================================================
    // DEFAULTS (seeded on first run only)
    // ============================================================================
    // Generic example budget — replace with your own categories and amounts.
    // Line names can be in any language; the app preserves them verbatim.
    const DEFAULT_BUDGET = [
      ['Rent', 0],            ['Transport', 0],
      ['Groceries', 0],       ['Utilities', 0],
      ['Subscriptions', 0],   ['Eating Out', 0],
      ['Savings', 0],         ['Medical', 0],
      ['Insurance', 0],       ['Personal', 0],
      ['Reimbursable', 0],    ['Review', 0],
    ];

    // Generic example rules so the Rules tab isn't empty on first run.
    // 'desc' matches a substring of the transaction description (case-insensitive).
    // 'cat'  matches the bank's Category field exactly.
    // 'pcat' matches the bank's Parent Category field exactly.
    // First match wins — order matters.
    const DEFAULT_RULES = [
      ['Rent',          'desc', 'landlord-name-here'],
      ['Subscriptions', 'desc', 'netflix'],
      ['Subscriptions', 'desc', 'spotify'],
      ['Groceries',     'cat',  'Groceries'],
      ['Transport',     'cat',  'Fuel'],
      ['Utilities',     'cat',  'Electricity'],
      ['Eating Out',    'cat',  'Restaurants'],
      ['Eating Out',    'cat',  'Takeaways'],
      ['Medical',       'cat',  'Pharmacy'],
    ];

    const DEFAULT_SETTINGS = [
      ['Net Income', 0],
      ['Anchor Day', 25],
    ];

    // ============================================================================
    // LIFECYCLE
    // ============================================================================
    function onOpen() {
      ensureTabs_();
      // CSV only on open — fast and safe. PDF parsing is a multi-minute Gemini
      // call that belongs behind the explicit "Sync PDF" button, not a sheet open
      // (onOpen runs under tight time limits and can't show an auth prompt).
      try { pullStatements_('csv'); }
      catch (e) { Logger.log('Email pull failed: ' + e); }
    }

    function ensureTabs_() {
      const ss = SpreadsheetApp.getActiveSpreadsheet();
      for (const tabName of [T_RAW, T_HISTORY, T_BUDGET, T_OVERRIDES, T_CYCLEDATES, T_RULES, T_SETTINGS]) {
        if (ss.getSheetByName(tabName)) continue;
        const sheet = ss.insertSheet(tabName);
        const h = HEADERS[tabName];
        sheet.getRange(1, 1, 1, h.length).setValues([h]).setFontWeight('bold');
        sheet.setFrozenRows(1);
        seedDefaults_(sheet, tabName);
      }
      migrateSchema_();
    }

    // Add any HEADERS columns that don't exist yet in pre-existing tabs.
    // Idempotent — safe to call on every load. Lets us evolve the schema
    // (e.g. adding "Splits" later) without breaking users' existing sheets.
    function migrateSchema_() {
      const ss = SpreadsheetApp.getActiveSpreadsheet();
      for (const tabName of Object.keys(HEADERS)) {
        const sheet = ss.getSheetByName(tabName);
        if (!sheet) continue;
        const expected = HEADERS[tabName];
        const lastCol = Math.max(sheet.getLastColumn(), 1);
        const existing = sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(v => String(v).trim());
        for (const h of expected) {
          if (existing.includes(h)) continue;
          const newCol = sheet.getLastColumn() + 1;
          sheet.getRange(1, newCol).setValue(h).setFontWeight('bold');
          existing.push(h);
        }
      }
    }

    function seedDefaults_(sheet, tabName) {
      let rows = null;
      if (tabName === T_BUDGET)        rows = DEFAULT_BUDGET;
      else if (tabName === T_RULES)    rows = DEFAULT_RULES;
      else if (tabName === T_SETTINGS) rows = DEFAULT_SETTINGS;
      if (rows && rows.length) {
        sheet.getRange(2, 1, rows.length, rows[0].length).setValues(rows);
      }
    }

    // ============================================================================
    // EMAIL PULL — gathers statement attachments from Gmail and writes T_RAW.
    // Handles both:
    //   - CSV: account_statement_*.csv (user-forwarded from Capitec app)
    //   - PDF: account_statement.pdf etc. (sent directly by Capitec, parsed
    //          by Gemini if GEMINI_API_KEY is set in Script Properties)
    // ============================================================================
    // PDF parsing budget. Each PDF is one Gemini call (~2-3 min) and Apps Script
    // kills web-app executions at 6 min, so we parse a few new PDFs per sync and
    // leave the rest queued for the next "Sync PDF" click. A per-attachment
    // registry (getParsedPdfs_) records what's done, so we never re-parse — email
    // a whole batch and click Sync PDF a few times to drain the queue.
    const MAX_PDFS_PER_SYNC   = 2;                 // hard cap of new PDFs per sync
    // Only START a new PDF if we're still under this much elapsed time. A single
    // PDF can take ~3 min, so 2.5 min keeps the worst case (this + one more) safely
    // under the 6-min wall: fast statements do 2 per sync, a slow first one falls
    // back to 1 and queues the rest. An overrun would waste the run, so stay clear.
    const PDF_TIME_BUDGET_MS  = 2.5 * 60 * 1000;
    // Only consider PDFs emailed within this window. Batch-email a fresh stack and
    // they all qualify; a years-old statement still sitting in your inbox won't get
    // re-read. (CSV forwarding uses the wider GMAIL_QUERY window.)
    const PDF_NEWER_THAN_DAYS = 7;

    // mode = 'all' | 'csv' | 'pdf' — controls which attachments get processed.
    // CSV is fast; PDF goes through Gemini and can take minutes. Buttons in the
    // app split these so users on one source aren't waiting for the other.
    //
    // Batch-friendly PDF handling:
    //   - CSV rows are cheap, so they're regenerated from email on every pull.
    //   - PDF rows are expensive (one Gemini call each) and can't be regenerated,
    //     so once parsed they're PRESERVED in the sheet and never re-parsed. A
    //     per-attachment registry (Settings → "ParsedPdfs") records what's done.
    //   - Each sync parses up to MAX_PDFS_PER_SYNC *new* PDFs within a wall-clock
    //     budget. Email a stack and click Sync PDF a few times — each click
    //     advances through the queue.
    // Returns a summary { ok, parsed, queued, ... } so the app can tell the user
    // how many PDFs are still waiting.
    function pullStatements_(mode) {
      mode = mode || 'all';
      const includeCsv = (mode === 'all' || mode === 'csv');
      const includePdf = (mode === 'all' || mode === 'pdf');
      const startMs = new Date().getTime();

      const ss = SpreadsheetApp.getActiveSpreadsheet();
      const sheet = ss.getSheetByName(T_RAW);
      if (!sheet) return { ok: false, error: 'no Bank Statement tab' };

      const h = HEADERS[T_RAW];

      // Persistent "merged away" list — rows the user has explicitly hidden via
      // the Merge button. Skipped on every pull so they don't keep coming back.
      const hiddenSet = getHiddenHashes_();

      // Dedup + hidden filter, shared across CSV and PDF rows. Rows are
      // header-keyed objects so both paths build the same shape.
      const collected = [];
      const seenHashes = new Set();
      const pushRow = (obj) => {
        const hash = hashRow_(obj);
        if (seenHashes.has(hash)) return;
        if (hiddenSet.has(hash)) return;
        seenHashes.add(hash);
        collected.push(obj);
      };

      // Existing rows, split by source. PDF rows are preserved no matter what
      // (we can't re-parse them cheaply); CSV rows are kept only when we're not
      // regenerating them from email this pull.
      const existing = readTab_(T_RAW);
      const existingPdfRows = existing.filter(r => String(r.Source || '') === 'pdf');
      const existingCsvRows = existing.filter(r => String(r.Source || '') !== 'pdf');

      let csvCount = 0, pdfTxCount = 0, parsed = 0, queued = 0;
      const aiEnabled = includePdf && !!PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');

      // ---- CSV rows: regenerate from email, or carry over the old ones ----
      if (includeCsv) {
        const threads = GmailApp.search(GMAIL_QUERY, 0, 30);
        for (const thread of threads) {
          for (const msg of thread.getMessages()) {
            for (const att of msg.getAttachments()) {
              const name = (att.getName() || '').toLowerCase();
              if (att.isGoogleType && att.isGoogleType()) continue;
              if (!(name.startsWith('account_statement') && name.endsWith('.csv'))) continue;
              csvCount++;
              let csv;
              try { csv = Utilities.parseCsv(att.getDataAsString()); }
              catch (e) { Logger.log('CSV parse failed for ' + name + ': ' + e); continue; }
              if (csv.length < 2) continue;
              const idx = {};
              csv[0].forEach((c, i) => { idx[String(c).trim()] = i; });
              for (let r = 1; r < csv.length; r++) {
                const row = csv[r];
                if (!row[idx['Posting Date']]) continue;
                const obj = {};
                for (const col of h) {
                  if (col === 'Nr') obj[col] = '';
                  else if (col === 'Source') obj[col] = 'csv';
                  else obj[col] = (idx[col] === undefined) ? '' : row[idx[col]];
                }
                pushRow(obj);
              }
            }
          }
        }
      } else {
        existingCsvRows.forEach(pushRow);
      }

      // ---- PDF rows: always preserve prior ones, optionally parse new ones ----
      existingPdfRows.forEach(pushRow);

      if (includePdf && aiEnabled) {
        const parsedSet = getParsedPdfs_();
        const cutoffMs = startMs - PDF_NEWER_THAN_DAYS * 86400000;
        const threads = GmailApp.search(GMAIL_QUERY, 0, 30);
        let registryDirty = false;
        for (const thread of threads) {
          for (const msg of thread.getMessages()) {
            if (msg.getDate().getTime() < cutoffMs) continue;  // too old to bother
            for (const att of msg.getAttachments()) {
              const name = (att.getName() || '').toLowerCase();
              if (att.isGoogleType && att.isGoogleType()) continue;
              if (!name.endsWith('.pdf')) continue;
              if (!isBankStatementPdf_(att, msg)) continue;
              const key = pdfAttKey_(msg, att);
              if (parsedSet.has(key)) continue;  // already parsed in a previous sync
              // Out of budget? Leave it queued for the next Sync PDF click.
              if (parsed >= MAX_PDFS_PER_SYNC || (new Date().getTime() - startMs) > PDF_TIME_BUDGET_MS) {
                queued++;
                continue;
              }
              Logger.log('Parsing PDF: ' + att.getName() + ' (' + Math.round(att.getSize() / 1024) + 'KB)');
              try {
                const txs = parseStatementPdf_(att);
                for (const tx of txs) {
                  if (!tx.postingDate) continue;
                  const mi = Number(tx.moneyIn) || 0;
                  const mo = Number(tx.moneyOut) || 0;
                  const fe = Number(tx.fee) || 0;
                  const obj = {};
                  for (const col of h) {
                    if (col === 'Nr')                       obj[col] = '';
                    else if (col === 'Source')              obj[col] = 'pdf';
                    else if (col === 'Account')             obj[col] = String(tx.accountNumber || '').trim();
                    else if (col === 'Posting Date')        obj[col] = tx.postingDate || '';
                    else if (col === 'Transaction Date')    obj[col] = tx.transactionDate || tx.postingDate || '';
                    else if (col === 'Description')         obj[col] = tx.description || '';
                    else if (col === 'Original Description')obj[col] = tx.originalDescription || tx.description || '';
                    else if (col === 'Parent Category')     obj[col] = String(tx.parentCategory || '').trim();
                    else if (col === 'Category')            obj[col] = String(tx.category || '').trim();
                    else if (col === 'Money In')            obj[col] = mi;
                    else if (col === 'Money Out')           obj[col] = mo;
                    else if (col === 'Fee')                 obj[col] = fe;
                    else if (col === 'Balance')             obj[col] = Number(tx.balance) || 0;
                    else                                    obj[col] = '';
                  }
                  pushRow(obj);
                  pdfTxCount++;
                }
                parsedSet.add(key);
                registryDirty = true;
                parsed++;
              } catch (e) {
                Logger.log('PDF parse failed for ' + name + ': ' + e);
                // Not marked parsed → retried on the next sync.
              }
            }
          }
        }
        if (registryDirty) writeParsedPdfs_(parsedSet);
      }

      // Sort by Posting Date ascending, then assign Nr and write.
      collected.sort((a, b) => String(a['Posting Date']).localeCompare(String(b['Posting Date'])));
      collected.forEach((obj, i) => { obj['Nr'] = i + 1; });

      sheet.clearContents();
      sheet.getRange(1, 1, 1, h.length).setValues([h]).setFontWeight('bold');
      if (collected.length) {
        const arr = collected.map(obj => h.map(col => (obj[col] !== undefined ? obj[col] : '')));
        sheet.getRange(2, 1, arr.length, h.length).setValues(arr);
      }

      Logger.log('Pulled ' + collected.length + ' rows [mode=' + mode + ']. CSV files: ' + csvCount +
                 ', PDFs parsed this sync: ' + parsed + ' (' + pdfTxCount + ' tx), queued: ' + queued +
                 (includePdf && !aiEnabled ? ' [AI disabled — set GEMINI_API_KEY]' : ''));

      return { ok: true, mode: mode, parsed: parsed, queued: queued,
               csvFiles: csvCount, pdfTx: pdfTxCount, aiEnabled: aiEnabled };
    }

    // Decide whether a PDF looks like a bank statement worth sending to Gemini.
    // Avoids spending API calls on invoices, receipts, random PDFs in your inbox.
    // Bank-agnostic: matches any major SA bank by sender domain or by common
    // statement filename patterns.
    const BANK_DOMAINS_ = [
      'capitec', 'fnb', 'standardbank', 'nedbank', 'absa', 'tymebank',
      'investec', 'discovery', 'sbsa',
    ];
    function isBankStatementPdf_(att, msg) {
      const name = (att.getName() || '').toLowerCase();
      if (name.includes('statement') || name.startsWith('account_')) return true;
      const from = (msg.getFrom() || '').toLowerCase();
      return BANK_DOMAINS_.some(d => from.includes(d));
    }

    // ============================================================================
    // WEB APP — doGet / doPost
    // ============================================================================
    function doGet(e) {
      const params = (e && e.parameter) || {};

      // WhatsApp webhook verification handshake. Meta hits this URL once
      // when you save the webhook in the Meta dashboard. We echo back
      // hub.challenge IF the verify token matches what we configured.
      // No CapiTracker token needed because Meta doesn't have it.
      if (params['hub.mode'] === 'subscribe' && params['hub.verify_token']) {
        const expected = PropertiesService.getScriptProperties().getProperty('WHATSAPP_VERIFY_TOKEN');
        if (expected && params['hub.verify_token'] === expected) {
          return ContentService.createTextOutput(params['hub.challenge'] || '')
            .setMimeType(ContentService.MimeType.TEXT);
        }
        return ContentService.createTextOutput('verify token mismatch')
          .setMimeType(ContentService.MimeType.TEXT);
      }

      if (!checkToken_(params.token)) {
        return jsonOut_({ ok: false, error: 'bad token' });
      }
      const action = params.action || 'load';
      try {
        // Reads / data pulls — handled inline because they don't need a body.
        if (action === 'load') return jsonOut_(loadAll_());
        if (action === 'pull')     { const info = pullStatements_('all'); const out = loadAll_(); out.pullInfo = info; return jsonOut_(out); }
        if (action === 'pull-csv') { const info = pullStatements_('csv'); const out = loadAll_(); out.pullInfo = info; return jsonOut_(out); }
        if (action === 'pull-pdf') { const info = pullStatements_('pdf'); const out = loadAll_(); out.pullInfo = info; return jsonOut_(out); }
        if (action === 'ping') return jsonOut_({ ok: true, message: 'pong' });

        // Everything else routes through the shared dispatcher. State-changing
        // actions arrive with a body= query param (URL-encoded JSON); read-only
        // actions that don't need input (petrol-price, find-pending-merges)
        // arrive without a body. handleAction_ handles both via destructuring.
        const body = params.body ? JSON.parse(params.body) : {};
        return jsonOut_(handleAction_(action, body));
      } catch (err) {
        return jsonOut_({ ok: false, error: String(err) });
      }
    }

    // Shared action dispatcher — used by both doPost (canonical) and doGet
    // (when called with action + body= query params). Kept identical so the
    // client can pick GET or POST per call without surprises.
    function handleAction_(action, body) {
      switch (action) {
        case 'append-history':       return appendHistory_(body.rows || []);
        case 'update-history':       return updateHistoryLine_(body.hash, body.line);
        case 'update-splits':        return updateHistorySplits_(body.hash, body.splits || '');
        case 'update-budget-date':   return updateHistoryBudgetDate_(body.hash, body.budgetDate || '');
        case 'delete-history':       return deleteHistoryRow_(body);
        case 'find-pending-merges':  return findPendingMerges_();
        case 'apply-pending-merges': return applyPendingMerges_(body.proposals || []);
        case 'merge-two-rows':       return mergeTwoRows_(body.pending, body.cleared);
        case 'add-hidden-hash':      return addHiddenHashServer_(body.hash);
        case 'remove-hidden-hash':   return removeHiddenHashServer_(body.hash);
        case 'purge-row':            return purgeRow_(body);
        case 'save-budget':          return overwriteTab_(T_BUDGET, body.rows || []);
        case 'save-budget-overrides':return overwriteTab_(T_OVERRIDES, body.rows || []);
        case 'save-cycle-dates':     return overwriteTab_(T_CYCLEDATES, body.rows || []);
        case 'save-rules':           return overwriteTab_(T_RULES, body.rows || []);
        case 'save-settings':        return overwriteSettings_(body.settings || {});
        case 'chat':                 return chatWithGemini_(body.messages || [], body.context || {});
        case 'petrol-price':         return getPetrolPriceCached_(body.grade);
        case 'fuel-price-history':   return getFuelPriceHistoryCached_(body.grade, body.months);
        default:                     return { ok: false, error: 'unknown action: ' + action };
      }
    }

    function doPost(e) {
      let body;
      try { body = JSON.parse(e && e.postData && e.postData.contents); }
      catch (_) { return jsonOut_({ ok: false, error: 'bad json' }); }
      if (!body) return jsonOut_({ ok: false, error: 'no body' });

      // Telegram webhook calls don't carry our SHARED_TOKEN — they're
      // POSTed by Telegram's servers. Detect by the Telegram update shape
      // (update_id + a message OR a callback_query from an inline button) and
      // route to the bot handler. callback_query has NO top-level message, so
      // it must be matched explicitly or button taps get rejected as bad-token.
      if (body.update_id && (body.message || body.callback_query)) {
        return handleTelegramUpdate_(body);
      }

      // WhatsApp Cloud API webhook. Meta POSTs message events here with
      // object='whatsapp_business_account'. Same deal as Telegram — no
      // CapiTracker token, auth is handled by chat-ID allowlist inside.
      if (body.object === 'whatsapp_business_account') {
        return handleWhatsAppUpdate_(body);
      }

      if (!checkToken_(body.token)) {
        return jsonOut_({ ok: false, error: 'bad token' });
      }

      try {
        return jsonOut_(handleAction_(body.action, body));
      } catch (err) {
        return jsonOut_({ ok: false, error: String(err) });
      }
    }

    // Prefer the token stored in Script Properties (encrypted, never in code).
    // Falls back to the SHARED_TOKEN constant for backwards compatibility with
    // existing setups. To migrate: open Project Settings → Script Properties,
    // add SHARED_TOKEN = <your-token>, then optionally clear the constant above
    // (set it back to 'CHANGE-ME-TO-A-LONG-RANDOM-STRING'). Rotate without
    // redeploying — Property reads pick up the current value on each request.
    function getSharedToken_() {
      return PropertiesService.getScriptProperties().getProperty('SHARED_TOKEN') || SHARED_TOKEN;
    }

    function checkToken_(t) {
      const expected = getSharedToken_();
      const ok = t && expected && t === expected && expected !== 'CHANGE-ME-TO-A-LONG-RANDOM-STRING';
      if (!ok) {
        // Diagnostic: shows up in Executions log so we can see WHY the
        // token mismatched without ever printing either value in full.
        Logger.log('checkToken_ FAIL — got: ' + (t ? '"' + String(t).slice(0, 3) + '…' + String(t).slice(-3) + '" (len ' + String(t).length + ')' : '(empty)')
          + ', expected: ' + (expected ? '"' + String(expected).slice(0, 3) + '…' + String(expected).slice(-3) + '" (len ' + String(expected).length + ')' : '(empty)')
          + ', placeholder?: ' + (expected === 'CHANGE-ME-TO-A-LONG-RANDOM-STRING'));
      }
      return ok;
    }

    function jsonOut_(obj) {
      return ContentService
        .createTextOutput(JSON.stringify(obj))
        .setMimeType(ContentService.MimeType.JSON);
    }

    // ============================================================================
    // READ HELPERS
    // ============================================================================
    function loadAll_() {
      return {
        ok: true,
        rawStatements:    readTab_(T_RAW),
        transactions:     readTab_(T_HISTORY),
        budget:           readTab_(T_BUDGET),
        budgetOverrides:  readTab_(T_OVERRIDES),
        cycleDates:       readTab_(T_CYCLEDATES),
        rules:            readTab_(T_RULES),
        settings:         readSettings_(),
      };
    }

    function readTab_(name) {
      const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(name);
      if (!sheet) return [];
      const data = sheet.getDataRange().getValues();
      if (data.length < 2) return [];
      const headers = data[0].map(String);
      const tz = Session.getScriptTimeZone();
      const out = [];
      for (let r = 1; r < data.length; r++) {
        if (data[r].every(v => v === '' || v === null)) continue;
        const obj = {};
        for (let c = 0; c < headers.length; c++) {
          let v = data[r][c];
          if (v instanceof Date) v = Utilities.formatDate(v, tz, 'yyyy-MM-dd');
          obj[headers[c]] = v;
        }
        out.push(obj);
      }
      return out;
    }

    function readSettings_() {
      const rows = readTab_(T_SETTINGS);
      const out = {};
      rows.forEach(r => { if (r.Key !== undefined && r.Key !== '') out[String(r.Key)] = r.Value; });
      return out;
    }

    // Hidden Hashes — rows the user has merged away.
    // Stored as a single Settings row "HiddenHashes" with a JSON-array value.
    // We DON'T overwrite the whole Settings tab here; we just touch this one
    // key, so net income, anchor day, etc. are untouched.
    const SETTING_HIDDEN_HASHES = 'HiddenHashes';

    function getHiddenHashes_() {
      const settings = readSettings_();
      const raw = settings[SETTING_HIDDEN_HASHES];
      if (!raw) return new Set();
      try {
        const arr = JSON.parse(String(raw));
        return new Set(Array.isArray(arr) ? arr : []);
      } catch (_) {
        return new Set();
      }
    }

    function writeHiddenHashes_(set) {
      const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(T_SETTINGS);
      if (!sheet) return { ok: false, error: 'no Settings tab' };
      const data = sheet.getDataRange().getValues();
      const json = JSON.stringify(Array.from(set));
      // Find existing row to update in place; otherwise append.
      for (let r = 1; r < data.length; r++) {
        if (String(data[r][0] || '') === SETTING_HIDDEN_HASHES) {
          sheet.getRange(r + 1, 2).setValue(json);
          return { ok: true };
        }
      }
      sheet.appendRow([SETTING_HIDDEN_HASHES, json]);
      return { ok: true };
    }

    function addHiddenHashServer_(hash) {
      if (!hash) return { ok: false, error: 'hash required' };
      const set = getHiddenHashes_();
      set.add(String(hash));
      return writeHiddenHashes_(set);
    }

    function removeHiddenHashServer_(hash) {
      if (!hash) return { ok: false, error: 'hash required' };
      const set = getHiddenHashes_();
      set.delete(String(hash));
      return writeHiddenHashes_(set);
    }

    // Parsed-PDF registry — which PDF attachments we've already sent to Gemini.
    // Mirrors the HiddenHashes pattern: one Settings row "ParsedPdfs" holding a
    // JSON array of attachment keys. Lets each Sync PDF advance through a batch
    // instead of re-parsing (and re-charging for) the newest statement each time.
    const SETTING_PARSED_PDFS = 'ParsedPdfs';

    // Stable per-attachment key: message id + filename + byte size. Same PDF
    // re-emailed in a new message counts as new (different message id) — fine,
    // dedup by row hash still stops duplicate transactions reaching the sheet.
    function pdfAttKey_(msg, att) {
      return msg.getId() + '|' + (att.getName() || '') + '|' + att.getSize();
    }

    function getParsedPdfs_() {
      const settings = readSettings_();
      const raw = settings[SETTING_PARSED_PDFS];
      if (!raw) return new Set();
      try {
        const arr = JSON.parse(String(raw));
        return new Set(Array.isArray(arr) ? arr : []);
      } catch (_) {
        return new Set();
      }
    }

    function writeParsedPdfs_(set) {
      const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(T_SETTINGS);
      if (!sheet) return { ok: false, error: 'no Settings tab' };
      const data = sheet.getDataRange().getValues();
      const json = JSON.stringify(Array.from(set));
      for (let r = 1; r < data.length; r++) {
        if (String(data[r][0] || '') === SETTING_PARSED_PDFS) {
          sheet.getRange(r + 1, 2).setValue(json);
          return { ok: true };
        }
      }
      sheet.appendRow([SETTING_PARSED_PDFS, json]);
      return { ok: true };
    }

    // Full-spectrum row removal — the nuclear option for a row the user has
    // explicitly chosen to get rid of (via merge or delete). Hits all three
    // surfaces so the row can't sneak back:
    //   1. Deletes any matching row from Transactions (history)
    //   2. Deletes any matching row from Bank Statement (raw)
    //   3. Adds the hash to HiddenHashes so future syncs skip it
    //
    // Matching is forgiving: amount + (transactionDate || postingDate) +
    // normalized description. Caters for Capitec's pending→cleared rewrites
    // where punctuation/spacing shifts but the underlying tx is the same.
    //
    // body shape: { hash, account, postingDate, transactionDate,
    //               originalDescription, description, amount }
    function purgeRow_(body) {
      if (!body) return { ok: false, error: 'no body' };
      const ss = SpreadsheetApp.getActiveSpreadsheet();
      const tz = Session.getScriptTimeZone();

      const targetDate   = String(body.transactionDate || body.postingDate || '');
      const targetDesc   = normalizeDesc_(body.originalDescription || body.description);
      const targetAmount = Number(body.amount || 0).toFixed(2);
      const targetAcc    = String(body.account || '').trim();

      const rowMatches = (data, headers, rowIdx) => {
        const pdCol = headers.indexOf('Posting Date');
        const tdCol = headers.indexOf('Transaction Date');
        const odCol = headers.indexOf('Original Description');
        const dCol  = headers.indexOf('Description');
        const miCol = headers.indexOf('Money In');
        const moCol = headers.indexOf('Money Out');
        const feCol = headers.indexOf('Fee');
        const accCol = headers.indexOf('Account');
        const fmtDate = v => {
          if (v instanceof Date) return Utilities.formatDate(v, tz, 'yyyy-MM-dd');
          return String(v || '').slice(0, 10);
        };
        const pd  = pdCol >= 0 ? fmtDate(data[rowIdx][pdCol]) : '';
        const td  = tdCol >= 0 ? fmtDate(data[rowIdx][tdCol]) : '';
        const rowDesc = normalizeDesc_(data[rowIdx][odCol] || data[rowIdx][dCol]);
        const mi = Number(data[rowIdx][miCol]) || 0;
        const mo = Number(data[rowIdx][moCol]) || 0;
        const fe = Number(data[rowIdx][feCol]) || 0;
        const rowAmt = (mi + mo + fe).toFixed(2);
        const rowAcc = accCol >= 0 ? String(data[rowIdx][accCol] || '').trim() : '';
        const dateOk = (td === targetDate) || (pd === targetDate);
        const accOk = !targetAcc || !rowAcc || rowAcc === targetAcc;
        return dateOk && rowDesc === targetDesc && rowAmt === targetAmount && accOk;
      };

      const deleteMatches = (sheetName) => {
        const sheet = ss.getSheetByName(sheetName);
        if (!sheet) return 0;
        const data = sheet.getDataRange().getValues();
        if (data.length < 2) return 0;
        const headers = data[0].map(String);
        let deleted = 0;
        for (let r = data.length - 1; r >= 1; r--) {
          if (rowMatches(data, headers, r)) {
            sheet.deleteRow(r + 1);
            deleted++;
          }
        }
        return deleted;
      };

      const fromHistory = deleteMatches(T_HISTORY);
      const fromRaw     = deleteMatches(T_RAW);

      // Persist a hide entry so a future CSV sync skips a re-imported copy.
      if (body.hash) {
        const set = getHiddenHashes_();
        set.add(String(body.hash));
        writeHiddenHashes_(set);
      }

      return { ok: true, fromHistory, fromRaw };
    }

    // ============================================================================
    // WRITE HELPERS
    // ============================================================================
    function appendHistory_(rows) {
      if (!rows.length) return { ok: true, appended: 0 };
      const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(T_HISTORY);
      const existing = readTab_(T_HISTORY);
      const existingHashes = new Set(existing.map(hashRow_));
      const headers = HEADERS[T_HISTORY];
      const now = new Date().toISOString();

      const fresh = rows.filter(r => !existingHashes.has(hashRow_(r)));
      if (!fresh.length) return { ok: true, appended: 0 };

      const arr = fresh.map(r => headers.map(h => {
        if (h === 'Posted At') return now;
        return r[h] !== undefined ? r[h] : '';
      }));
      sheet.getRange(sheet.getLastRow() + 1, 1, arr.length, headers.length).setValues(arr);
      return { ok: true, appended: arr.length };
    }

    function findHistoryRowByHash_(hash) {
      const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(T_HISTORY);
      if (!sheet) return { sheet: null, rowIdx: -1, headers: null };
      const data = sheet.getDataRange().getValues();
      if (data.length < 2) return { sheet, rowIdx: -1, headers: null };
      const headers = data[0].map(String);
      const tz = Session.getScriptTimeZone();
      for (let r = 1; r < data.length; r++) {
        const obj = {};
        for (let c = 0; c < headers.length; c++) {
          let v = data[r][c];
          if (v instanceof Date) v = Utilities.formatDate(v, tz, 'yyyy-MM-dd');
          obj[headers[c]] = v;
        }
        if (hashRow_(obj) === hash) return { sheet, rowIdx: r + 1, headers };
      }
      return { sheet, rowIdx: -1, headers };
    }

    function updateHistoryLine_(hash, line) {
      if (!hash || !line) return { ok: false, error: 'hash and line required' };
      const { sheet, rowIdx, headers } = findHistoryRowByHash_(hash);
      if (rowIdx < 0) return { ok: false, error: 'row not found' };
      const lineCol = headers.indexOf('Line');
      if (lineCol < 0) return { ok: false, error: 'no Line column' };
      sheet.getRange(rowIdx, lineCol + 1).setValue(line);
      return { ok: true };
    }

    // Splits is stored as a pipe-delimited string: "Line1:Amount1|Line2:Amount2".
    // Empty string clears the splits and reverts the row to using its single Line.
    function updateHistorySplits_(hash, splits) {
      if (!hash) return { ok: false, error: 'hash required' };
      const { sheet, rowIdx, headers } = findHistoryRowByHash_(hash);
      if (rowIdx < 0) return { ok: false, error: 'row not found' };
      const splitsCol = headers.indexOf('Splits');
      if (splitsCol < 0) return { ok: false, error: 'no Splits column — older sheet, reopen to migrate' };
      sheet.getRange(rowIdx, splitsCol + 1).setValue(splits || '');
      return { ok: true };
    }

    // Budget Date overrides the cycle a row falls into for budgeting purposes,
    // without changing its actual Posting Date. Empty string clears the override.
    function updateHistoryBudgetDate_(hash, budgetDate) {
      if (!hash) return { ok: false, error: 'hash required' };
      const { sheet, rowIdx, headers } = findHistoryRowByHash_(hash);
      if (rowIdx < 0) return { ok: false, error: 'row not found' };
      const col = headers.indexOf('Budget Date');
      if (col < 0) return { ok: false, error: 'no Budget Date column — older sheet, reopen to migrate' };
      sheet.getRange(rowIdx, col + 1).setValue(budgetDate || '');
      return { ok: true };
    }

    // Deletes ALL rows matching the request, not just the first.
    //
    // Accepts either:
    //   { hash: 'xxx' }                                     (legacy)
    //   { match: { postingDate, originalDescription, amount } }  (preferred)
    //
    // Field-based matching is more robust than hash because client and
    // server hash logic can drift across versions and silently miss rows.
    // Field match compares raw posting date + (case-insensitive trimmed)
    // description + amount-to-2dp — what the user sees on screen.
    function deleteHistoryRow_(req) {
      if (!req) return { ok: false, error: 'no request' };

      // Try field-based match first (more robust to hash drift).
      if (req.match) {
        const res = deleteHistoryByMatch_(req.match);
        if (res.ok) return res;
        // Fall through to hash matching if field match found nothing —
        // covers edge cases where description normalization differs.
      }

      if (!req.hash) {
        return { ok: false, error: req.match ? 'no row matched fields, no hash provided' : 'provide hash or match' };
      }
      let deleted = 0;
      while (true) {
        const { sheet, rowIdx } = findHistoryRowByHash_(req.hash);
        if (rowIdx < 0) break;
        sheet.deleteRow(rowIdx);
        deleted++;
        if (deleted > 50) break;
      }
      if (deleted === 0) return { ok: false, error: 'row not found (tried match + hash)' };
      return { ok: true, deleted };
    }

    // Delete rows where raw fields (posting date + description + amount)
    // match. Used when hash matching is unreliable.
    function deleteHistoryByMatch_(m) {
      const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(T_HISTORY);
      if (!sheet) return { ok: false, error: 'no Transactions tab' };
      const data = sheet.getDataRange().getValues();
      if (data.length < 2) return { ok: false, error: 'no rows' };
      const headers = data[0].map(String);
      const tz = Session.getScriptTimeZone();

      const pdCol = headers.indexOf('Posting Date');
      const odCol = headers.indexOf('Original Description');
      const dCol  = headers.indexOf('Description');
      const miCol = headers.indexOf('Money In');
      const moCol = headers.indexOf('Money Out');
      const feCol = headers.indexOf('Fee');

      const targetDate   = String(m.postingDate || '');
      const targetDesc   = normalizeDesc_(m.originalDescription || m.description);
      const targetAmount = Number(m.amount || 0).toFixed(2);

      let deleted = 0;
      // Bottom-up so deletes don't shift indices we're iterating over.
      for (let r = data.length - 1; r >= 1; r--) {
        let pd = data[r][pdCol];
        if (pd instanceof Date) pd = Utilities.formatDate(pd, tz, 'yyyy-MM-dd');
        pd = String(pd || '');
        const rowDesc = normalizeDesc_(data[r][odCol] || data[r][dCol]);
        const mi = Number(data[r][miCol]) || 0;
        const mo = Number(data[r][moCol]) || 0;
        const fe = Number(data[r][feCol]) || 0;
        const rowAmt = (mi + mo + fe).toFixed(2);

        if (pd === targetDate && rowDesc === targetDesc && rowAmt === targetAmount) {
          sheet.deleteRow(r + 1);
          deleted++;
          if (deleted > 50) break;
        }
      }

      if (deleted === 0) return { ok: false, error: 'no row matched' };
      return { ok: true, deleted };
    }

    // Find pending rows in Transactions that have a cleared counterpart in
    // Bank Statement (same account + amount, transaction date within 7 days).
    // Returns a list of merge PROPOSALS — does NOT modify the sheet. The
    // client shows the user the proposals; they tick the ones to apply and
    // call applyPendingMerges_ with the selected list.
    //
    // Why find/apply split: Capitec sometimes rewrites the merchant string
    // between pending and cleared, so two real different purchases can look
    // like a pending+cleared pair by accident. User-in-the-loop confirmation
    // catches those before they corrupt history.
    function findPendingMerges_() {
      const ss = SpreadsheetApp.getActiveSpreadsheet();
      const txnsSheet = ss.getSheetByName(T_HISTORY);
      const rawSheet  = ss.getSheetByName(T_RAW);
      if (!txnsSheet || !rawSheet) return { ok: false, error: 'tabs missing' };

      const txnsData = txnsSheet.getDataRange().getValues();
      const rawData  = rawSheet.getDataRange().getValues();
      if (txnsData.length < 2) return { ok: true, proposals: [] };

      const tH = txnsData[0].map(String);
      const rH = rawData[0].map(String);
      const tz = Session.getScriptTimeZone();
      const tCol = (n) => tH.indexOf(n);
      const rCol = (n) => rH.indexOf(n);

      const fmtDate = v => {
        if (v instanceof Date) return Utilities.formatDate(v, tz, 'yyyy-MM-dd');
        return String(v || '').slice(0, 10);
      };
      const daysBetween = (a, b) => {
        if (!a || !b) return Infinity;
        return Math.abs((new Date(a) - new Date(b)) / 86400000);
      };

      // Index cleared candidates by account + amount.
      // Candidates can come from Bank Statement (T_RAW) OR from the
      // Transactions tab itself — the user may have posted both pending and
      // cleared versions to history already, in which case the cleared one
      // also needs to be deleted after merge.
      const clearedByKey = {};
      const pushCandidate = (entry) => {
        const key = entry.account + '|' + entry.amount;
        if (!clearedByKey[key]) clearedByKey[key] = [];
        clearedByKey[key].push(entry);
      };
      if (rawData.length > 1) {
        for (let r = 1; r < rawData.length; r++) {
          const desc = String(rawData[r][rCol('Original Description')] || rawData[r][rCol('Description')] || '');
          if (isPendingDesc_(desc)) continue;
          const acc = String(rawData[r][rCol('Account')] || '');
          const mi = Number(rawData[r][rCol('Money In')]) || 0;
          const mo = Number(rawData[r][rCol('Money Out')]) || 0;
          const fe = Number(rawData[r][rCol('Fee')]) || 0;
          pushCandidate({
            source:          'raw',
            sourceRowIdx:    null,
            account:         acc,
            amount:          (mi + mo + fe).toFixed(2),
            postingDate:     fmtDate(rawData[r][rCol('Posting Date')]),
            transactionDate: fmtDate(rawData[r][rCol('Transaction Date')] || rawData[r][rCol('Posting Date')]),
            description:     String(rawData[r][rCol('Description')] || ''),
            originalDesc:    String(rawData[r][rCol('Original Description')] || ''),
          });
        }
      }
      // Also index cleared rows already in Transactions (user posted both
      // pending and cleared versions to history).
      for (let r = 1; r < txnsData.length; r++) {
        const desc = String(txnsData[r][tCol('Original Description')] || txnsData[r][tCol('Description')] || '');
        if (isPendingDesc_(desc)) continue;  // skip pending — we want cleared candidates
        const acc = String(txnsData[r][tCol('Account')] || '');
        const mi = Number(txnsData[r][tCol('Money In')]) || 0;
        const mo = Number(txnsData[r][tCol('Money Out')]) || 0;
        const fe = Number(txnsData[r][tCol('Fee')]) || 0;
        pushCandidate({
          source:          'history',
          sourceRowIdx:    r + 1,
          account:         acc,
          amount:          (mi + mo + fe).toFixed(2),
          postingDate:     fmtDate(txnsData[r][tCol('Posting Date')]),
          transactionDate: fmtDate(txnsData[r][tCol('Transaction Date')] || txnsData[r][tCol('Posting Date')]),
          description:     String(txnsData[r][tCol('Description')] || ''),
          originalDesc:    String(txnsData[r][tCol('Original Description')] || ''),
        });
      }

      const proposals = [];
      const usedKeys = new Set();

      for (let r = 1; r < txnsData.length; r++) {
        const desc = String(txnsData[r][tCol('Original Description')] || txnsData[r][tCol('Description')] || '');
        if (!isPendingDesc_(desc)) continue;

        const acc = String(txnsData[r][tCol('Account')] || '');
        const mi = Number(txnsData[r][tCol('Money In')]) || 0;
        const mo = Number(txnsData[r][tCol('Money Out')]) || 0;
        const fe = Number(txnsData[r][tCol('Fee')]) || 0;
        const amount = mi + mo + fe;
        const amt = amount.toFixed(2);
        const txnDate = fmtDate(txnsData[r][tCol('Transaction Date')] || txnsData[r][tCol('Posting Date')]);
        const pendingPostingDate = fmtDate(txnsData[r][tCol('Posting Date')]);
        const lineVal = tCol('Line') >= 0 ? String(txnsData[r][tCol('Line')] || '') : '';

        const key = acc + '|' + amt;
        const candidates = clearedByKey[key] || [];

        let best = null;
        let bestDelta = Infinity;
        let bestIdx = -1;
        for (let i = 0; i < candidates.length; i++) {
          const id = key + '|' + i;
          if (usedKeys.has(id)) continue;
          const delta = daysBetween(txnDate, candidates[i].transactionDate);
          if (delta <= 7 && delta < bestDelta) {
            best = candidates[i];
            bestDelta = delta;
            bestIdx = i;
          }
        }
        if (!best) continue;
        usedKeys.add(key + '|' + bestIdx);

        proposals.push({
          rowIdx: r + 1,  // 1-based sheet row of the pending row
          pending: {
            postingDate: pendingPostingDate,
            description: desc,
            amount: amount,
            account: acc,
            line: lineVal,
          },
          cleared: {
            source:          best.source,        // 'raw' or 'history'
            sourceRowIdx:    best.sourceRowIdx,  // set when source='history'
            postingDate:     best.postingDate,
            transactionDate: best.transactionDate,
            description:     best.description,
            originalDesc:    best.originalDesc,
          },
          daysApart: bestDelta,
        });
      }

      return { ok: true, proposals };
    }

    // Apply only the proposals the user has approved.
    // Two write paths depending on where the cleared candidate came from:
    //   - source='raw'     → just update the pending row in Transactions
    //   - source='history' → update the pending row AND delete the cleared
    //                        row that's also sitting in Transactions
    //
    // Deletions are queued and applied bottom-up at the end so row indices
    // referenced during the update phase stay valid.
    function applyPendingMerges_(proposals) {
      if (!proposals || !proposals.length) return { ok: true, merged: 0 };
      const txnsSheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(T_HISTORY);
      if (!txnsSheet) return { ok: false, error: 'no Transactions tab' };
      const headers = txnsSheet.getRange(1, 1, 1, txnsSheet.getLastColumn()).getValues()[0].map(String);
      const tCol = (n) => headers.indexOf(n);

      let merged = 0;
      const toDelete = [];
      for (const p of proposals) {
        if (!p.rowIdx || !p.cleared) continue;
        const odCol = tCol('Original Description');
        const dCol  = tCol('Description');
        if (odCol < 0 && dCol < 0) continue;
        const checkRange = txnsSheet.getRange(p.rowIdx, 1, 1, txnsSheet.getLastColumn()).getValues()[0];
        const checkDesc = String((odCol >= 0 ? checkRange[odCol] : '') || (dCol >= 0 ? checkRange[dCol] : ''));
        if (!isPendingDesc_(checkDesc)) continue;  // row no longer pending — skip

        if (tCol('Posting Date')         >= 0) txnsSheet.getRange(p.rowIdx, tCol('Posting Date') + 1).setValue(p.cleared.postingDate);
        if (tCol('Transaction Date')     >= 0 && p.cleared.transactionDate) txnsSheet.getRange(p.rowIdx, tCol('Transaction Date') + 1).setValue(p.cleared.transactionDate);
        if (tCol('Description')          >= 0 && p.cleared.description)    txnsSheet.getRange(p.rowIdx, tCol('Description') + 1).setValue(p.cleared.description);
        if (tCol('Original Description') >= 0 && p.cleared.originalDesc)   txnsSheet.getRange(p.rowIdx, tCol('Original Description') + 1).setValue(p.cleared.originalDesc);

        // If the cleared candidate was also in Transactions, queue its row
        // for deletion. Don't delete the pending row itself.
        if (p.cleared.source === 'history' && p.cleared.sourceRowIdx && p.cleared.sourceRowIdx !== p.rowIdx) {
          toDelete.push(p.cleared.sourceRowIdx);
        }
        merged++;
      }

      // Delete bottom-up to keep remaining indices stable.
      toDelete.sort((a, b) => b - a);
      for (const idx of toDelete) {
        try { txnsSheet.deleteRow(idx); } catch (_) {}
      }

      return { ok: true, merged };
    }

    // Manual merge: user has selected one pending row and one cleared row in
    // the Transactions tab UI and explicitly said "these are the same tx".
    // Update the pending row in-place with the cleared row's date/desc and
    // delete the cleared row. Both are identified by raw field match — no
    // hash agreement needed.
    //
    // pending / cleared shape: { postingDate, originalDescription, amount }
    function mergeTwoRows_(pending, cleared) {
      if (!pending || !cleared) return { ok: false, error: 'need pending and cleared' };
      const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(T_HISTORY);
      if (!sheet) return { ok: false, error: 'no Transactions tab' };
      const data = sheet.getDataRange().getValues();
      if (data.length < 2) return { ok: false, error: 'no rows' };
      const headers = data[0].map(String);
      const tz = Session.getScriptTimeZone();
      const pdCol = headers.indexOf('Posting Date');
      const tdCol = headers.indexOf('Transaction Date');
      const odCol = headers.indexOf('Original Description');
      const dCol  = headers.indexOf('Description');
      const miCol = headers.indexOf('Money In');
      const moCol = headers.indexOf('Money Out');
      const feCol = headers.indexOf('Fee');

      const fmtDate = v => {
        if (v instanceof Date) return Utilities.formatDate(v, tz, 'yyyy-MM-dd');
        return String(v || '');
      };
      const matchRow = (target) => {
        const tDate = String(target.postingDate || '');
        const tDescOd = String(target.originalDescription || '').toLowerCase().trim();
        const tDescD  = String(target.description || '').toLowerCase().trim();
        const tAmt  = Number(target.amount || 0).toFixed(2);
        for (let r = 1; r < data.length; r++) {
          const pd = fmtDate(data[r][pdCol]);
          const rod = String(data[r][odCol] || '').toLowerCase().trim();
          const rd  = String(data[r][dCol]  || '').toLowerCase().trim();
          const mi = Number(data[r][miCol]) || 0;
          const mo = Number(data[r][moCol]) || 0;
          const fe = Number(data[r][feCol]) || 0;
          const ra = (mi + mo + fe).toFixed(2);
          // Match if posting date + amount agree AND either description
          // field on the row matches either description field the client
          // sent. Caters for Capitec's (Pending) prefix landing in one
          // column but not the other.
          if (pd === tDate && ra === tAmt) {
            const descMatches =
              (tDescOd && (rod === tDescOd || rd === tDescOd)) ||
              (tDescD  && (rod === tDescD  || rd === tDescD));
            if (descMatches) return r + 1;
          }
        }
        return -1;
      };

      const pendingRowIdx = matchRow(pending);
      const clearedRowIdx = matchRow(cleared);
      if (pendingRowIdx < 0) return { ok: false, error: 'pending row not found in Transactions tab' };
      if (clearedRowIdx < 0) return { ok: false, error: 'cleared row not found in Transactions tab' };
      if (pendingRowIdx === clearedRowIdx) return { ok: false, error: 'same row picked twice' };

      // Fetch the cleared row's values BEFORE we delete it.
      const clearedRow = sheet.getRange(clearedRowIdx, 1, 1, headers.length).getValues()[0];
      const newPostingDate     = pdCol >= 0 ? fmtDate(clearedRow[pdCol]) : '';
      const newTransactionDate = tdCol >= 0 ? fmtDate(clearedRow[tdCol]) : '';
      const newDesc            = dCol  >= 0 ? String(clearedRow[dCol]  || '') : '';
      const newOriginalDesc    = odCol >= 0 ? String(clearedRow[odCol] || '') : '';

      // Update the pending row in place.
      if (pdCol >= 0 && newPostingDate)     sheet.getRange(pendingRowIdx, pdCol + 1).setValue(newPostingDate);
      if (tdCol >= 0 && newTransactionDate) sheet.getRange(pendingRowIdx, tdCol + 1).setValue(newTransactionDate);
      if (dCol  >= 0 && newDesc)            sheet.getRange(pendingRowIdx, dCol  + 1).setValue(newDesc);
      if (odCol >= 0 && newOriginalDesc)    sheet.getRange(pendingRowIdx, odCol + 1).setValue(newOriginalDesc);

      // Delete the cleared row. Do this AFTER fetching the pending row's
      // values since deleting shifts indices >= clearedRowIdx down by 1.
      sheet.deleteRow(clearedRowIdx);

      return { ok: true, merged: 1 };
    }

    // Strip transient bank markers AND collapse non-alphanumeric characters
    // so the same transaction hashes the same even when Capitec subtly
    // rewrites the description between pending and cleared. Examples:
    //   "(Pending) Bootlegger Vredehoek - Cape Town  ZA"
    //   "Bootlegger Vredehoek   Cape Town    ZA"
    // Both normalize to "bootlegger vredehoek cape town za".
    function normalizeDesc_(s) {
      return String(s || '')
        .toLowerCase()
        .replace(/^\s*\(pending\)\s*/i, '')
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
    }

    // True if a description marks the row as still-pending.
    function isPendingDesc_(s) {
      return /^\s*\(pending\)\s*/i.test(String(s || ''));
    }

    // Anchor on Transaction Date — it stays stable when Capitec shifts a row's
    // Posting Date as it clears from pending to settled. Posting Date is the
    // fallback for rows that never had a separate Transaction Date.
    function hashRow_(r) {
      const mi = Number(r['Money In']) || 0;
      const mo = Number(r['Money Out']) || 0;
      const fe = Number(r['Fee']) || 0;
      const desc = normalizeDesc_(r['Original Description'] || r['Description']);
      const dateKey = r['Transaction Date'] || r['Posting Date'];
      return [dateKey, desc, (mi + mo + fe).toFixed(2)].join('|');
    }

    function overwriteTab_(name, rows) {
      const ss = SpreadsheetApp.getActiveSpreadsheet();
      let sheet = ss.getSheetByName(name);
      const headers = HEADERS[name];
      // Self-heal: if the tab doesn't exist (e.g. user hasn't reloaded the Sheet
      // since a new tab was added in a script update), create it now.
      if (!sheet) {
        sheet = ss.insertSheet(name);
        sheet.setFrozenRows(1);
      }
      sheet.clearContents();
      sheet.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
      if (rows.length) {
        const arr = rows.map(r => headers.map(h => r[h] !== undefined ? r[h] : ''));
        sheet.getRange(2, 1, arr.length, headers.length).setValues(arr);
      }
      return { ok: true, saved: rows.length };
    }

    function overwriteSettings_(obj) {
      const rows = Object.keys(obj).map(k => ({ Key: k, Value: obj[k] }));
      return overwriteTab_(T_SETTINGS, rows);
    }

    // ============================================================================
    // AI PDF PARSING (opt-in) — sends PDF statements to Google Gemini, returns
    // structured transactions. Cost: free tier covers ~1500 PDFs/day. Privacy:
    // the PDF bytes are sent to Google's Gemini API; nothing else.
    //
    // ENABLE:
    //   1. Get a key from https://aistudio.google.com (free, ~30 seconds)
    //   2. In the Apps Script editor: gear icon (Project Settings) → scroll
    //      to "Script properties" → "Add script property":
    //         Property: GEMINI_API_KEY
    //         Value:    <your AIza... key>
    //   3. Save & redeploy (Deploy → Manage deployments → ✏ → New version)
    //   4. Run testPdfParse() from the editor to verify the parsing on a
    //      recent PDF. Check View → Executions for the log output.
    // ============================================================================
    const GEMINI_MODEL = 'gemini-2.5-flash';

    const GEMINI_PROMPT = [
      'You are parsing a South African bank statement into structured transaction data.',
      'The statement could be from any SA bank — Capitec, FNB, Standard Bank, Nedbank, ABSA, TymeBank, Investec, Discovery, or similar. The layout, column headings, and terminology vary by bank; infer the structure from context.',
      '',
      'BEFORE you list transactions, find the ACCOUNT NUMBER for this statement. It is on the first page or in a header/summary block, NOT inside the transaction rows themselves. Labels to look for: "Account number", "Account:", "Account no.", "Acc no", "Card number", or similar. Capitec usually shows it near the top under the account holder name. Copy it as a string (digits only — strip spaces, dashes, label text). Every transaction object in your response should include this same accountNumber value.',
      '',
      'For each transaction row, extract:',
      '- accountNumber (the account-level number from the header — SAME value on every transaction in this response)',
      '- postingDate (YYYY-MM-DD)',
      '- transactionDate (YYYY-MM-DD; same as posting date if not separately shown)',
      '- description (the merchant or transaction description, cleaned up)',
      '- originalDescription (raw description verbatim from the statement)',
      '- moneyIn  (POSITIVE number for deposits/credits, 0 otherwise)',
      '- moneyOut (NEGATIVE number for debits/spending, 0 otherwise)',
      '- fee      (NEGATIVE number for fees, 0 otherwise)',
      '- balance  (running balance after the transaction)',
      '- category (the per-transaction spending category the statement itself prints for that row — e.g. "Groceries", "Fuel", "Restaurants". ONLY use a value the statement actually shows; copy it verbatim. If the statement has no category column, return an empty string. Do NOT guess or invent a category from the merchant name.)',
      '- parentCategory (a broader/parent grouping if the statement prints one above or alongside the category; empty string if there is none. Do NOT invent one.)',
      '',
      'Many SA banks present amounts as a single signed column (e.g. -100.00) or as "Debit" / "Credit" columns. Map them onto moneyIn / moneyOut / fee with the sign rules above, regardless of the source layout.',
      '',
      'category / parentCategory are OPTIONAL: most statements do not print categories at all. When in doubt, leave them as empty strings rather than guessing — a wrong category is worse than a blank one.',
      '',
      'Skip header rows, footer rows, page numbers, totals, summary lines, account holder details, and anything that is not an actual transaction.',
      '',
      'CRITICAL: moneyOut and fee MUST be NEGATIVE numbers. A R100 debit appears as moneyOut: -100. A R5 fee appears as fee: -5. Positive moneyOut values break downstream budget math.',
      '',
      'If you genuinely cannot find an account number in the statement, return accountNumber as an empty string — do not invent one.',
      '',
      'Return a JSON array.',
    ].join('\n');

    const GEMINI_TX_SCHEMA = {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          accountNumber:       { type: 'STRING' },
          postingDate:         { type: 'STRING' },
          transactionDate:     { type: 'STRING' },
          description:         { type: 'STRING' },
          originalDescription: { type: 'STRING' },
          category:            { type: 'STRING' },
          parentCategory:      { type: 'STRING' },
          moneyIn:             { type: 'NUMBER' },
          moneyOut:            { type: 'NUMBER' },
          fee:                 { type: 'NUMBER' },
          balance:             { type: 'NUMBER' },
        },
        required: ['postingDate', 'description'],
      },
    };

    function getGeminiKey_() {
      const key = PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');
      if (!key) throw new Error('No GEMINI_API_KEY in Script Properties. See the comment above this function for setup.');
      return key;
    }

    // Shared retry wrapper for transient Gemini failures (503 = overload,
    // 429 = rate-limit, 500 = generic blip). Tries up to 3 times total with
    // 1s then 2s backoff. Re-throws if still failing or if the error is
    // not retryable (e.g. 400/401/403 — those are our problem, not theirs).
    function geminiFetch_(url, payload) {
      let lastErr = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt > 0) Utilities.sleep(1000 * attempt);
        const res = UrlFetchApp.fetch(url, {
          method: 'post',
          contentType: 'application/json',
          payload: payload,
          muteHttpExceptions: true,
        });
        const code = res.getResponseCode();
        if (code === 200) return res;
        const isRetryable = (code === 503 || code === 429 || code === 500 || code === 502 || code === 504);
        lastErr = 'Gemini API ' + code + ': ' + res.getContentText().slice(0, 400);
        if (!isRetryable) throw new Error(lastErr);
      }
      // All retries exhausted
      if (lastErr && lastErr.indexOf('503') >= 0) {
        throw new Error('Gemini is overloaded right now (still retrying tried 3 times). Please try again in a minute.');
      }
      throw new Error(lastErr || 'Gemini unreachable');
    }

    // Conversational budget assistant. Takes the user's message history plus
    // a snapshot of their current budget/settings/transactions, returns the
    // AI's reply. Same GEMINI_API_KEY as PDF parsing.
    function chatWithGemini_(messages, context) {
      const apiKey = getGeminiKey_();
      if (!messages.length) return { ok: false, error: 'no messages' };

      const systemPrompt = buildChatSystemPrompt_(context);

      // Gemini wants the conversation as contents[] with alternating user/model
      // roles. Inject the system context as a prelude to the first user turn.
      const contents = [];
      for (let i = 0; i < messages.length; i++) {
        const m = messages[i];
        const role = m.role === 'assistant' ? 'model' : 'user';
        const text = (i === 0 && role === 'user') ? (systemPrompt + '\n\n' + m.text) : m.text;
        contents.push({ role, parts: [{ text }] });
      }

      const tools = [{ functionDeclarations: CHAT_TOOL_DECLS }];
      const url = 'https://generativelanguage.googleapis.com/v1beta/models/' + GEMINI_MODEL + ':generateContent?key=' + apiKey;

      // Tool-call loop. Gemini calls get_line / find_transactions to fetch
      // exact numbers from the precomputed table; we execute server-side,
      // feed the result back, and let Gemini compose the prose answer.
      // Cap at 4 round-trips to prevent runaway loops if Gemini keeps calling.
      for (let iter = 0; iter < 4; iter++) {
        const body = {
          contents,
          tools,
          generationConfig: { temperature: 0.3, maxOutputTokens: 4000 },
        };
        const res = geminiFetch_(url, JSON.stringify(body));
        const data = JSON.parse(res.getContentText());
        const cand = data.candidates && data.candidates[0];
        if (!cand) return { ok: true, message: '' };

        const parts = (cand.content && cand.content.parts) || [];
        const functionCalls = parts.filter(p => p.functionCall);

        if (functionCalls.length) {
          // Echo back the model's tool-call turn, then a synthetic 'user' turn
          // containing the tool responses. Loop. Gemini will then either call
          // another tool or produce the final text reply.
          contents.push({ role: 'model', parts });
          const responseParts = functionCalls.map(p => ({
            functionResponse: {
              name: p.functionCall.name,
              response: executeChatTool_(p.functionCall.name, p.functionCall.args || {}, context),
            },
          }));
          contents.push({ role: 'user', parts: responseParts });
          continue;
        }

        let text = parts.map(p => p.text || '').join('');
        const finish = cand.finishReason;
        if (finish === 'MAX_TOKENS') {
          text += '\n\n— answer truncated at the token limit. Ask a more specific question, or "continue" to get the rest.';
        } else if (finish === 'SAFETY' || finish === 'RECITATION' || finish === 'BLOCKLIST') {
          text += '\n\n— Gemini stopped because of a content filter (finishReason: ' + finish + '). Try rephrasing.';
        }
        return { ok: true, message: text };
      }
      return { ok: true, message: 'Sorry, I got stuck looping while answering that. Try rephrasing the question.' };
    }

    // Tool declarations exposed to Gemini. The model is INSTRUCTED in the
    // system prompt to call get_line for any numeric budget question, so it
    // never has to do arithmetic itself.
    const CHAT_TOOL_DECLS = [
      {
        name: 'get_line',
        description: 'Returns the exact budget, spent, and remaining amount for a budget line in the current scope. Call this for ANY question that involves how much was budgeted, spent, or left on a category — never compute these yourself. Case-insensitive; tolerates close but not exact line names.',
        parameters: {
          type: 'object',
          properties: {
            line: { type: 'string', description: 'Budget line name, e.g. "Groceries", "Eating Out", "Petrol". Case-insensitive.' },
          },
          required: ['line'],
        },
      },
      {
        name: 'find_transactions',
        description: 'Returns transactions in the current scope, optionally filtered by budget line and/or description, sorted by size or recency. Call this for any "biggest", "most recent", "what did I spend at X" type question — do not eyeball it from the transactions list.',
        parameters: {
          type: 'object',
          properties: {
            line:     { type: 'string', description: 'Filter to transactions tagged to this budget line. Optional, case-insensitive substring match.' },
            contains: { type: 'string', description: 'Filter to transactions whose description contains this substring. Optional, case-insensitive.' },
            sort:     { type: 'string', enum: ['biggest', 'smallest', 'recent'], description: 'Ordering. Default biggest (largest absolute spend first).' },
            limit:    { type: 'integer', description: 'Max results to return. Default 5, capped at 20.' },
          },
        },
      },
    ];

    // Walks transactions + budget to produce the same {line, budget, spent, left}
    // table that buildBudgetContextForChat_ emits. Used as a server-side fallback
    // when the client (React app) sends context without a precomputed lineSummary.
    // Sign convention matches the dashboard: amount<0 = spend, splits override
    // a row's single line.
    function deriveLineSummaryFromContext_(context) {
      const budgetRows = (context.budget || []).map(b => ({ line: String(b.line || ''), amount: Number(b.amount) || 0 })).filter(b => b.line);
      const spent = {};
      for (const t of (context.transactions || [])) {
        const amount = Number(t.amount) || 0;
        if (!amount) continue;
        const sign = amount < 0 ? 1 : -1;
        const splits = Array.isArray(t.splits) ? t.splits : [];
        if (splits.length) {
          for (const s of splits) {
            const ln = String(s.line || '');
            const amt = Math.abs(Number(s.amount) || 0);
            if (!ln || !amt) continue;
            spent[ln] = (spent[ln] || 0) + sign * amt;
          }
        } else {
          const line = String(t.line || 'Review');
          spent[line] = (spent[line] || 0) - amount;
        }
      }
      const round2 = n => Math.round(n * 100) / 100;
      const summary = budgetRows.map(b => ({
        line: b.line,
        budget: round2(b.amount),
        spent:  round2(spent[b.line] || 0),
        left:   round2(b.amount - (spent[b.line] || 0)),
      }));
      for (const line of Object.keys(spent)) {
        if (!line || summary.find(s => s.line === line)) continue;
        summary.push({ line, budget: 0, spent: round2(spent[line]), left: round2(-spent[line]) });
      }
      return summary;
    }

    // Runs a tool call from Gemini against the precomputed context. Returns a
    // plain object that Gemini receives as functionResponse.response.
    function executeChatTool_(name, args, context) {
      try {
        if (name === 'get_line') {
          const target = String(args.line || '').trim().toLowerCase();
          if (!target) return { error: 'line is required' };
          const summary = (context.lineSummary && context.lineSummary.length)
            ? context.lineSummary
            : deriveLineSummaryFromContext_(context);
          let hit = summary.find(s => String(s.line).toLowerCase() === target);
          if (!hit) hit = summary.find(s => String(s.line).toLowerCase().includes(target));
          if (!hit) hit = summary.find(s => target.includes(String(s.line).toLowerCase()));
          if (!hit) return { error: 'no budget line matches "' + args.line + '"', available_lines: summary.map(s => s.line) };
          const budget = Number(hit.budget) || 0;
          const pct = budget > 0 ? Math.round((Number(hit.spent) / budget) * 100) : null;
          return {
            line: hit.line,
            budget,
            spent: Number(hit.spent) || 0,
            left:  Number(hit.left)  || 0,
            percent_used: pct,
            scope_from: context.windowFrom || null,
            scope_to:   context.windowTo   || null,
          };
        }
        if (name === 'find_transactions') {
          const txs = context.transactions || [];
          const lineFilter     = String(args.line     || '').trim().toLowerCase();
          const containsFilter = String(args.contains || '').trim().toLowerCase();
          const sort  = String(args.sort  || 'biggest');
          const limit = Math.min(Math.max(Number(args.limit) || 5, 1), 20);
          let filtered = txs.filter(t => {
            if (lineFilter     && !String(t.line || '').toLowerCase().includes(lineFilter)) return false;
            if (containsFilter && !String(t.description || '').toLowerCase().includes(containsFilter)) return false;
            return true;
          });
          if (sort === 'biggest') {
            filtered.sort((a, b) => Math.abs(Number(b.amount) || 0) - Math.abs(Number(a.amount) || 0));
          } else if (sort === 'smallest') {
            filtered.sort((a, b) => Math.abs(Number(a.amount) || 0) - Math.abs(Number(b.amount) || 0));
          } else {
            filtered.sort((a, b) => String(b.date).localeCompare(String(a.date)));
          }
          return {
            results: filtered.slice(0, limit).map(t => ({
              date: t.date,
              description: t.description,
              amount: Number(t.amount) || 0,
              line: t.line || '',
            })),
            total_matched: filtered.length,
          };
        }
        return { error: 'unknown tool: ' + name };
      } catch (e) {
        return { error: String(e) };
      }
    }

    function buildChatSystemPrompt_(ctx) {
      const lines = [];
      const isWhatsApp = ctx.channel === 'whatsapp';
      const isTelegram = ctx.channel === 'telegram';

      lines.push("You are CapiTracker's friendly budget assistant. The user banks in South Africa and is asking questions about their personal budget.");
      lines.push("");

      if (isWhatsApp) {
        lines.push("FORMATTING (this reply is sent over WhatsApp):");
        lines.push("- Use *single asterisks* for bold. Do NOT use **double asterisks** — WhatsApp shows them literally.");
        lines.push("- Use _underscores_ for italics.");
        lines.push("- No markdown # headers — WhatsApp ignores them. Use bold lines instead.");
        lines.push("- Break information across lines generously; WhatsApp renders \\n properly.");
        lines.push("- A relevant emoji or two adds clarity — 💸 spend, ✅ on track, ⚠️ over, 🛒 groceries, ⛽ petrol, 🍴 eating out, 🏠 rent.");
        lines.push("- Keep replies SHORT — 3-8 lines max unless the user explicitly asks for detail.");
        lines.push("- Format ZAR amounts as R1 234 (en-ZA thousands separator, no decimals unless precision matters).");
        lines.push("");
      } else if (isTelegram) {
        lines.push("FORMATTING (this reply is sent over Telegram with parse_mode=Markdown):");
        lines.push("- Use *single asterisks* for bold.");
        lines.push("- Use _underscores_ for italics.");
        lines.push("- Keep replies short; use line breaks generously.");
        lines.push("- Format ZAR amounts as R1 234 (en-ZA thousands separator).");
        lines.push("");
      } else {
        lines.push("STYLE:");
        lines.push("- Be concise. Use ZAR formatting (R1 234,56 with en-ZA locale).");
        lines.push("- Answer specifically with numbers when you can.");
        lines.push("- Say 'I don't have that info' rather than guessing.");
        lines.push("");
      }

      lines.push("SCOPE RULES (important):");
      lines.push("- The user picks a SCOPE for the chat (e.g. 'This cycle', 'Last 30 days', 'Last 90 days', 'All history'). Only transactions in that scope are provided in this prompt.");
      lines.push("- Treat 'now', 'so far', 'this month' as referring to the current scope.");
      lines.push("- If the user explicitly asks about a period outside the current scope, say plainly: 'My current scope is <scope> (<dates>). Change the chat scope dropdown at the top of the chat and ask me again, and I'll have that data.'");
      lines.push("- Never invent numbers for periods outside the scope.");
      lines.push("");

      lines.push("TOOLS — you MUST use these for numeric answers. Do not compute or eyeball numbers from the inline data below.");
      lines.push("- get_line(line) — call for ANY number involving budget, spent, or left on a category. Trust its output verbatim.");
      lines.push("- find_transactions({line?, contains?, sort?, limit?}) — call for 'biggest', 'most recent', or 'what did I spend at X' questions.");
      lines.push("If a tool returns an error with 'available_lines', pick the closest match and try again.");
      lines.push("");

      // Inline summary is kept for ORIENTATION ONLY — to help Gemini decide
      // which tool to call. Numbers in the final answer must come from
      // get_line, not from this table.
      if (ctx.lineSummary && ctx.lineSummary.length) {
        lines.push("AVAILABLE BUDGET LINES (for orientation — call get_line to cite a number):");
        for (const s of ctx.lineSummary) lines.push('- ' + s.line);
        lines.push('');
      } else if (ctx.budget && ctx.budget.length) {
        lines.push('BUDGET LINES (for orientation):');
        for (const b of ctx.budget) lines.push('- ' + b.line);
        lines.push('');
      }
      if (ctx.settings) {
        lines.push('SETTINGS: net income R' + (ctx.settings.netIncome || 0) + '/cycle, pay-cycle anchor day ' + (ctx.settings.anchorDay || 25) + '.');
        lines.push('');
      }
      const scopeName = ctx.scopeLabel || 'current cycle';
      if (ctx.windowFrom && ctx.windowTo) {
        lines.push('SCOPE: ' + scopeName + ' — ' + ctx.windowFrom + ' to ' + ctx.windowTo + '.');
      } else {
        lines.push('SCOPE: ' + scopeName + ' (all available history).');
      }
      lines.push('');
      const txCount = (ctx.transactions && ctx.transactions.length) || 0;
      if (txCount) {
        lines.push('TRANSACTIONS IN SCOPE: ' + (ctx.truncated ? ctx.totalCount + ' total, ' + txCount + ' indexed' : txCount + ' total') + '. Use find_transactions to inspect them — do not ask the user to provide them.');
      } else {
        lines.push('TRANSACTIONS IN SCOPE: none.');
      }
      lines.push('');
      return lines.join('\n');
    }

    function parseStatementPdf_(pdfBlob) {
      const apiKey = getGeminiKey_();
      const pdfBase64 = Utilities.base64Encode(pdfBlob.getBytes());

      const body = {
        contents: [{
          parts: [
            { inlineData: { mimeType: 'application/pdf', data: pdfBase64 } },
            { text: GEMINI_PROMPT },
          ],
        }],
        generationConfig: {
          responseMimeType: 'application/json',
          responseSchema: GEMINI_TX_SCHEMA,
          temperature: 0.0,
        },
      };

      const url = 'https://generativelanguage.googleapis.com/v1beta/models/' + GEMINI_MODEL + ':generateContent?key=' + apiKey;
      const res = geminiFetch_(url, JSON.stringify(body));
      const data = JSON.parse(res.getContentText());
      const cand = data.candidates && data.candidates[0];
      const text = cand && cand.content && cand.content.parts && cand.content.parts[0] && cand.content.parts[0].text;
      if (!text) throw new Error('Unexpected Gemini response shape: ' + JSON.stringify(data).slice(0, 500));
      try {
        return JSON.parse(text);
      } catch (e) {
        throw new Error('Gemini returned non-JSON: ' + text.slice(0, 500));
      }
    }

    // List every PDF in your Gmail (last 90 days, from you OR Capitec) so
    // you can see what testPdfParse() might pick up. Run when parsing's
    // grabbing the wrong file.
    function listGmailPdfs() {
      const threads = GmailApp.search('(from:me OR from:noreply@capitecbank.co.za) newer_than:90d has:attachment', 0, 30);
      let count = 0;
      for (const thread of threads) {
        for (const msg of thread.getMessages()) {
          for (const att of msg.getAttachments()) {
            const name = att.getName() || '';
            if (!name.toLowerCase().endsWith('.pdf')) continue;
            count++;
            Logger.log(count + '. ' + name + ' (' + Math.round(att.getSize() / 1024) + 'KB, sent ' + msg.getDate().toISOString().slice(0, 10) + ')');
          }
        }
      }
      if (count === 0) Logger.log('No PDF attachments found (from:me, last 90d).');
      else Logger.log('Total: ' + count + ' PDF(s)');
    }

    // Run from the editor (function dropdown → listPdfQueue → ▶) to see exactly
    // what the next "Sync PDF" would do — WITHOUT calling Gemini (free, instant).
    // Shows every bank-statement PDF in the window, whether it's already been
    // parsed (in the ParsedPdfs registry), and which ones would parse vs queue.
    // The fastest way to confirm batch handling is wired up correctly.
    function listPdfQueue() {
      const startMs = new Date().getTime();
      const cutoffMs = startMs - PDF_NEWER_THAN_DAYS * 86400000;
      const parsedSet = getParsedPdfs_();
      const threads = GmailApp.search(GMAIL_QUERY, 0, 30);
      let candidates = 0, alreadyDone = 0, wouldParse = 0, wouldQueue = 0;
      Logger.log('PDF window: last ' + PDF_NEWER_THAN_DAYS + ' days. Cap: ' +
                 MAX_PDFS_PER_SYNC + ' new PDF(s) per sync. Registry has ' +
                 parsedSet.size + ' already-parsed PDF(s).');
      Logger.log('---');
      for (const thread of threads) {
        for (const msg of thread.getMessages()) {
          const tooOld = msg.getDate().getTime() < cutoffMs;
          for (const att of msg.getAttachments()) {
            const name = (att.getName() || '');
            if (att.isGoogleType && att.isGoogleType()) continue;
            if (!name.toLowerCase().endsWith('.pdf')) continue;
            if (!isBankStatementPdf_(att, msg)) continue;
            const sent = msg.getDate().toISOString().slice(0, 10);
            if (tooOld) {
              Logger.log('SKIP (older than window, sent ' + sent + '): ' + name);
              continue;
            }
            candidates++;
            const done = parsedSet.has(pdfAttKey_(msg, att));
            let verdict;
            if (done) { alreadyDone++; verdict = 'ALREADY PARSED (skipped)'; }
            else if (wouldParse < MAX_PDFS_PER_SYNC) { wouldParse++; verdict = 'WOULD PARSE this sync'; }
            else { wouldQueue++; verdict = 'WOULD QUEUE for next sync'; }
            Logger.log(verdict + ' — ' + name + ' (' + Math.round(att.getSize() / 1024) + 'KB, sent ' + sent + ')');
          }
        }
      }
      Logger.log('---');
      Logger.log('In window: ' + candidates + ' statement PDF(s). Already parsed: ' + alreadyDone +
                 '. Would parse now: ' + wouldParse + '. Would queue: ' + wouldQueue + '.');
      if (candidates === 0) Logger.log('Nothing to parse. Email yourself a statement PDF (last ' + PDF_NEWER_THAN_DAYS + ' days) and re-run.');
    }

    // Run from the editor (function dropdown → testPdfParse → ▶). Picks the
    // most recent statement-looking PDF in your Gmail and parses it, logging
    // the result. No write to the Sheet — purely for verification.
    // Preference order: PDFs with "statement" or "capitec" in the name,
    // then any PDF as a fallback.
    function testPdfParse() {
      const threads = GmailApp.search('from:me newer_than:90d has:attachment', 0, 30);
      for (const wantStatement of [true, false]) {
        for (const thread of threads) {
          for (const msg of thread.getMessages()) {
            for (const att of msg.getAttachments()) {
              const name = (att.getName() || '').toLowerCase();
              if (!name.endsWith('.pdf')) continue;
              if (wantStatement && !name.includes('statement') && !name.includes('capitec')) continue;
              Logger.log('Parsing: ' + att.getName() + ' (' + Math.round(att.getSize() / 1024) + 'KB)');
              try {
                const txs = parseStatementPdf_(att);
                Logger.log('Parsed ' + txs.length + ' transactions. First 5:');
                Logger.log(JSON.stringify(txs.slice(0, 5), null, 2));
                if (txs.length > 5) Logger.log('... and ' + (txs.length - 5) + ' more.');
              } catch (e) {
                Logger.log('FAILED: ' + e);
              }
              return; // first match only
            }
          }
        }
      }
      Logger.log('No PDF attachments found in Gmail (from:me, last 90 days).');
    }

    // ============================================================================
    // PETROL PRICE — live coastal price scraped from Astron Energy.
    // Cached in Script Properties for 6 hours so heavy use doesn't hammer the
    // site. Returns { ok, price, asOf, source } shape.
    // ============================================================================
    // sa-fuel-api: monthly DMRE fuel prices, manually maintained by a third
    // party. Used as primary source — Astron scrape is fallback for when the
    // API is stale or down. See github.com/guerillagardeningkzn-design/sa-fuel-api.
    const SA_FUEL_API_BASE = 'https://sa-fuel-api-production.up.railway.app';
    const FUEL_PRICES_CACHE_KEY = 'FUEL_PRICES_CACHE';
    const FUEL_HISTORY_CACHE_KEY = 'FUEL_HISTORY_CACHE';

    // Returns the current fuel price for the requested grade, with smart
    // fallback. Cached 6h. Grades: 'p95Coastal' (default), 'p95Inland',
    // 'p93Inland', plus whatever diesel keys the API exposes.
    //
    // Resolution order:
    //   1. 6h cache hit → return cached value for grade.
    //   2. sa-fuel-api /v1/prices/latest → if its reported month is the
    //      current month or later, cache the whole record + return.
    //   3. If grade is p95Coastal AND API is stale/down, scrape Astron.
    //   4. Last cached value with source='stale-cache' (could be days old).
    function getPetrolPriceCached_(grade) {
      grade = grade || 'p95Coastal';
      const props = PropertiesService.getScriptProperties();
      const cachedRaw = props.getProperty(FUEL_PRICES_CACHE_KEY);
      let cached = null;
      if (cachedRaw) { try { cached = JSON.parse(cachedRaw); } catch (_) {} }

      // 1. Fresh cache
      if (cached && cached.fetchedAt && (Date.now() - cached.fetchedAt) < 6 * 60 * 60 * 1000) {
        const price = cached.prices && cached.prices[grade];
        if (price) return { ok: true, price, asOf: cached.fetchedAt, source: 'cache', month: cached.month, grade };
      }

      // 2. sa-fuel-api
      const currentMonth = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM');
      try {
        const api = getFuelPricesFromAPI_();
        // The API's `month` is the period the prices apply to. Treat it as
        // current if it's the current month or later (sometimes prices are
        // posted a few days before they take effect).
        if (api && api.month && api.prices && String(api.month) >= currentMonth) {
          const fresh = { month: api.month, prices: api.prices, fetchedAt: Date.now(), source: 'api' };
          props.setProperty(FUEL_PRICES_CACHE_KEY, JSON.stringify(fresh));
          const price = api.prices[grade];
          if (price) return { ok: true, price, asOf: fresh.fetchedAt, source: 'api', month: api.month, grade };
        }
      } catch (_) {}

      // 3. Astron fallback (coastal 95 only — Astron doesn't expose other grades)
      if (grade === 'p95Coastal') {
        try {
          const astronPrice = getCoastal95FromAstron_();
          if (astronPrice && astronPrice > 0) {
            // Merge so other grades in the cache aren't wiped.
            const next = cached || { prices: {} };
            next.prices = next.prices || {};
            next.prices.p95Coastal = astronPrice;
            next.fetchedAt = Date.now();
            next.source = 'astron';
            next.month = next.month || currentMonth;
            props.setProperty(FUEL_PRICES_CACHE_KEY, JSON.stringify(next));
            return { ok: true, price: astronPrice, asOf: next.fetchedAt, source: 'astron', month: next.month, grade };
          }
        } catch (_) {}
      }

      // 4. Stale cache last resort
      if (cached && cached.prices && cached.prices[grade]) {
        return { ok: true, price: cached.prices[grade], asOf: cached.fetchedAt, source: 'stale-cache', month: cached.month, grade };
      }

      return { ok: false, error: 'no fuel price source available for grade ' + grade, grade };
    }

    // GET /v1/prices/latest → {month, prices: {grade -> R/L}} or null.
    function getFuelPricesFromAPI_() {
      const resp = UrlFetchApp.fetch(SA_FUEL_API_BASE + '/v1/prices/latest', {
        muteHttpExceptions: true,
        headers: { 'User-Agent': 'CapiTracker/1.0' },
      });
      if (resp.getResponseCode() !== 200) return null;
      const data = JSON.parse(resp.getContentText());
      return normalizeFuelApiRecord_(data && (data.data || data));
    }

    // Flattens whatever shape the API returns into {month, prices: {grade: R/L}}.
    // The agent that surveyed the API reported nested groups like
    // prices.petrol.p95Coastal and prices.diesel.dieselWholesale, but older
    // revisions may inline grades directly under `prices`. Handle both.
    function normalizeFuelApiRecord_(rec) {
      if (!rec || typeof rec !== 'object') return null;
      const month = String(rec.month || '');
      const groups = rec.prices || {};
      const flat = {};
      for (const v of Object.values(groups)) {
        if (v && typeof v === 'object') {
          for (const k in v) {
            const n = Number(v[k]);
            if (isFinite(n) && n > 0) flat[k] = n;
          }
        }
      }
      for (const k in groups) {
        const n = Number(groups[k]);
        if (isFinite(n) && n > 0) flat[k] = n;
      }
      if (!month || !Object.keys(flat).length) return null;
      return { month, prices: flat };
    }

    // Astron Energy homepage scrape — coastal 95 fallback only.
    // Brittle by nature; Astron can change their HTML anytime.
    function getCoastal95FromAstron_() {
      const resp = UrlFetchApp.fetch('https://www.astronenergy.co.za/', {
        muteHttpExceptions: true,
        headers: { 'User-Agent': 'Mozilla/5.0 (AppsScript)' },
      });
      const html = resp.getContentText();
      const sectionMatch = html.match(/<section[^>]*class="desktop-prices[\s\S]*?<\/section>/i);
      const chunk = sectionMatch ? sectionMatch[0] : html;
      const re = /<div[^>]*class="[^"]*\bprice-coastal-col\b[^"]*"[^>]*>[\s\S]*?<div[^>]*class="[^"]*\bitem-price-col\b[^"]*"[^>]*>[\s\S]*?<p>\s*R\s*([0-9]+(?:[.,][0-9]{1,2})?)\s*<\/p>/i;
      const m = chunk.match(re);
      if (m && m[1]) return parseFloat(m[1].replace(',', '.'));
      return null;
    }

    // Last N months of fuel prices for `grade`, for the sparkline. Cached 24h
    // because monthly DMRE prices don't change intra-month. Returns
    // {ok, grade, months: [{month, price}], asOf, source}.
    function getFuelPriceHistoryCached_(grade, monthsBack) {
      grade = grade || 'p95Coastal';
      monthsBack = Math.min(Math.max(Number(monthsBack) || 12, 1), 36);
      const props = PropertiesService.getScriptProperties();
      const cachedRaw = props.getProperty(FUEL_HISTORY_CACHE_KEY);
      let cached = null;
      if (cachedRaw) { try { cached = JSON.parse(cachedRaw); } catch (_) {} }

      const slicePeak = list => list.slice(-monthsBack).map(m => ({
        month: m.month,
        price: m.prices && m.prices[grade] || null,
      })).filter(m => m.price != null);

      if (cached && cached.fetchedAt && (Date.now() - cached.fetchedAt) < 24 * 60 * 60 * 1000) {
        const sliced = slicePeak(cached.months || []);
        if (sliced.length) return { ok: true, grade, months: sliced, asOf: cached.fetchedAt, source: 'cache' };
      }

      try {
        // Always fetch a wide range (36 months) so the same cache backs any
        // sparkline length the UI might request later.
        const tz = Session.getScriptTimeZone();
        const today = new Date();
        const from = new Date(today.getFullYear(), today.getMonth() - 36, 1);
        const fromMonth = Utilities.formatDate(from, tz, 'yyyy-MM');
        const toMonth   = Utilities.formatDate(today, tz, 'yyyy-MM');
        const url = SA_FUEL_API_BASE + '/v1/prices/range?from=' + fromMonth + '&to=' + toMonth;
        const resp = UrlFetchApp.fetch(url, {
          muteHttpExceptions: true,
          headers: { 'User-Agent': 'CapiTracker/1.0' },
        });
        if (resp.getResponseCode() !== 200) throw new Error('history HTTP ' + resp.getResponseCode());
        const data = JSON.parse(resp.getContentText());
        const raw = (data && (data.data || data)) || [];
        const list = (Array.isArray(raw) ? raw : (raw.records || raw.results || []))
          .map(normalizeFuelApiRecord_)
          .filter(Boolean);
        list.sort((a, b) => String(a.month).localeCompare(String(b.month)));
        const next = { fetchedAt: Date.now(), months: list };
        props.setProperty(FUEL_HISTORY_CACHE_KEY, JSON.stringify(next));
        return { ok: true, grade, months: slicePeak(list), asOf: next.fetchedAt, source: 'api' };
      } catch (e) {
        if (cached && cached.months) {
          const sliced = slicePeak(cached.months);
          if (sliced.length) return { ok: true, grade, months: sliced, asOf: cached.fetchedAt, source: 'stale-cache' };
        }
        return { ok: false, error: String(e), grade };
      }
    }

    // ============================================================================
    // TELEGRAM BOT (opt-in) — chat with your budget from your phone.
    // Sends user messages through Gemini with your current cycle's budget +
    // transactions as context, then replies with the answer via Telegram's
    // sendMessage API.
    //
    // SETUP (~5 min):
    //   1. On Telegram, message @BotFather → /newbot → pick a name → copy the
    //      bot token (looks like 1234567:ABC-DEF...).
    //   2. Apps Script editor → ⚙ Project Settings → Script properties →
    //      add: TELEGRAM_BOT_TOKEN = <your token>.
    //   3. Save + redeploy.
    //   4. On Telegram, find your bot and send it: /start
    //      The bot replies with your chat ID.
    //   5. Apps Script Script Properties → add: TELEGRAM_CHAT_ID = <that id>.
    //      (This restricts the bot to ONLY you. Without it, anyone who finds
    //      the bot can read your budget.)
    //   6. Register the webhook so Telegram knows where to send messages.
    //      In a browser, visit (substitute your token + Apps Script URL):
    //        https://api.telegram.org/bot<TOKEN>/setWebhook?url=<APPS_SCRIPT_WEB_APP_URL>
    //      You should see {"ok":true,"result":true,"description":"Webhook was set"}.
    //
    // Then on your phone you can ask things like:
    //   "how much is left on Kos this cycle?"
    //   "what's my biggest expense so far?"
    //   "am I on track for groceries?"
    // ============================================================================
    function handleTelegramUpdate_(update) {
      const noOp = ContentService.createTextOutput('').setMimeType(ContentService.MimeType.TEXT);
      try {
        const props = PropertiesService.getScriptProperties();
        const botToken      = props.getProperty('TELEGRAM_BOT_TOKEN');
        const allowedChatId = props.getProperty('TELEGRAM_CHAT_ID');
        if (!botToken) {
          Logger.log('Telegram update received but TELEGRAM_BOT_TOKEN not set');
          return noOp;
        }

        // ---- Dedup: Apps Script's web-app response is a 302 that Telegram
        // treats as a failed delivery, so it RE-SENDS the same update many
        // times → duplicate replies. Each update has a unique update_id;
        // remember the ones we've handled (10 min) and ignore repeats. This is
        // the standard fix for Telegram-on-Apps-Script double-fires.
        if (update.update_id != null) {
          const seenKey = 'tg_seen_' + update.update_id;
          const cache = CacheService.getScriptCache();
          if (cache.get(seenKey)) return noOp;   // already handled this update
          cache.put(seenKey, '1', 600);
        }

        // ---- Inline-button taps arrive as callback_query, not message ----
        if (update.callback_query) {
          const cq = update.callback_query;
          const cqChat = cq.message && cq.message.chat && cq.message.chat.id;
          if (!allowedChatId || String(cqChat) !== String(allowedChatId)) {
            answerCallbackQuery_(botToken, cq.id, 'Not authorised');
            return noOp;
          }
          tgHandleCallback_(botToken, cq);
          return noOp;
        }

        const msg = update.message;
        const chatId = msg && msg.chat && msg.chat.id;
        if (!chatId) return noOp;
        const text = String(msg.text || '').trim();

        // /start or /id — echo the chat ID so the user can authorise themselves.
        if (text === '/start' || text === '/id') {
          sendTelegramMessage_(botToken, chatId,
            'Chat ID: `' + chatId + '`\n' +
            'Add it as `TELEGRAM_CHAT_ID` in Apps Script → Project Settings → Script properties to authorise this chat.');
          return noOp;
        }

        // Auth gate — only respond to the configured chat.
        if (!allowedChatId || String(chatId) !== String(allowedChatId)) {
          sendTelegramMessage_(botToken, chatId,
            '⛔ Not authorised. Add chat id `' + chatId + '` to Script Properties.');
          return noOp;
        }

        // ---- A bank-statement CSV shared into the chat → import it ----
        if (msg.document) {
          tgImportCsvDocument_(botToken, chatId, msg.document);
          return noOp;
        }

        if (!text) return noOp;
        const lower = text.toLowerCase();

        if (lower === '/help' || lower === '/menu' || lower === '/start@' || tgIsGreeting_(lower)) {
          sendTelegramMessage_(botToken, chatId, tgMenu_());
          return noOp;
        }
        if (lower === '/cashflow' || lower === '/left' || lower === '/flow') {
          sendTelegramMessage_(botToken, chatId, tgCashflow_());
          return noOp;
        }
        if (lower === '/review' || lower === '/classify') {
          tgClearSkips_();
          tgSendNextReview_(botToken, chatId);
          return noOp;
        }
        if (lower === '/budget' || lower.indexOf('/budget ') === 0) {
          sendTelegramMessage_(botToken, chatId, tgSetBudget_(text.slice(7).trim()));
          return noOp;
        }

        // ---- Natural-language fallback → Gemini (same context as in-app chat) ----
        const ctx = buildBudgetContextForChat_();
        ctx.channel = 'telegram';
        const result = chatWithGemini_([{ role: 'user', text: text }], ctx);
        sendTelegramMessage_(botToken, chatId,
          (result && result.message) || 'Sorry, I had trouble answering that.');
        return noOp;
      } catch (e) {
        Logger.log('Telegram handler error: ' + e + '\n' + (e && e.stack));
        return noOp;
      }
    }

    function sendTelegramMessage_(botToken, chatId, text) {
      const url = 'https://api.telegram.org/bot' + botToken + '/sendMessage';
      // Telegram caps messages at 4096 chars — Gemini may go longer.
      const safe = String(text || '').slice(0, 4000);
      UrlFetchApp.fetch(url, {
        method: 'post',
        contentType: 'application/json',
        payload: JSON.stringify({
          chat_id: chatId,
          text: safe,
          parse_mode: 'Markdown',
        }),
        muteHttpExceptions: true,
      });
    }

    // ============================================================================
    // TELEGRAM BOT — CSV import, inline-button classify, /cashflow, /budget
    // Everything here is driven from handleTelegramUpdate_ and writes through the
    // same Sheet helpers the web app uses (appendHistory_, updateHistoryLine_,
    // overwriteTab_) so the bot and the app never disagree.
    // ============================================================================

    // Strip Telegram-Markdown control chars from dynamic text (bank descriptions,
    // user line names) so an underscore/asterisk in the data can't break a send.
    function tgMdSafe_(s) {
      return String(s || '').replace(/[_*`\[\]]/g, ' ').trim();
    }

    // Friendly menu sent on /help, /menu, or a plain greeting (hi, howzit…).
    function tgMenu_() {
      return [
        '👋 Howzit! I\'m *CapiTracker*.',
        '',
        '💸 /cashflow — where you stand this cycle',
        '🏷 /review — tag uncategorised transactions',
        '📊 /budget — show budgets  _( /budget Groceries 3500 to set )_',
        '📥 Share a Capitec *.csv* — I\'ll import it',
        '',
        'Or just ask, e.g. "how much left on groceries?"',
      ].join('\n');
    }

    // True when the whole message is just a greeting, so we show the menu
    // instead of sending it to the AI. "hi how much left?" still goes to Gemini.
    function tgIsGreeting_(lower) {
      const greets = ['hi', 'hello', 'hey', 'yo', 'howzit', 'hola', 'hallo', 'haai',
        'sup', 'hiya', 'heita', 'aweh', 'oi', 'morning', 'goeie', 'dumela'];
      const t = String(lower || '').replace(/[!.,?]+/g, '').trim();
      if (!t) return false;
      const words = t.split(/\s+/);
      return words.length <= 2 && greets.indexOf(words[0]) >= 0;
    }

    // ZAR, en-ZA thousands with a space, no decimals. Sign preserved (- = spend).
    function tgFmtZar_(n) {
      const v = Math.round(Math.abs(Number(n) || 0));
      const grouped = String(v).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
      return (Number(n) < 0 ? '-R' : 'R') + grouped;
    }

    function answerCallbackQuery_(botToken, cbId, text) {
      UrlFetchApp.fetch('https://api.telegram.org/bot' + botToken + '/answerCallbackQuery', {
        method: 'post', contentType: 'application/json',
        payload: JSON.stringify({ callback_query_id: cbId, text: text || '' }),
        muteHttpExceptions: true,
      });
    }

    function sendTelegramKeyboard_(botToken, chatId, text, inlineKeyboard) {
      UrlFetchApp.fetch('https://api.telegram.org/bot' + botToken + '/sendMessage', {
        method: 'post', contentType: 'application/json',
        payload: JSON.stringify({
          chat_id: chatId,
          text: String(text || '').slice(0, 4000),
          parse_mode: 'Markdown',
          reply_markup: { inline_keyboard: inlineKeyboard },
        }),
        muteHttpExceptions: true,
      });
    }

    function editTelegramText_(botToken, chatId, messageId, text) {
      UrlFetchApp.fetch('https://api.telegram.org/bot' + botToken + '/editMessageText', {
        method: 'post', contentType: 'application/json',
        payload: JSON.stringify({
          chat_id: chatId, message_id: messageId,
          text: String(text || '').slice(0, 4000), parse_mode: 'Markdown',
        }),
        muteHttpExceptions: true,
      });
    }

    // Current pay cycle from the Anchor Day setting (same math as the dashboard).
    function currentCycle_() {
      const settings = readSettings_();
      const anchorDay = Number(settings['Anchor Day']) || 25;
      const tz = Session.getScriptTimeZone();
      const today = new Date();
      const day = today.getDate();
      const m = day >= anchorDay ? today.getMonth() : today.getMonth() - 1;
      const startDate = new Date(today.getFullYear(), m, anchorDay);
      const endDate   = new Date(today.getFullYear(), m + 1, anchorDay - 1);
      return {
        anchorDay, tz, today, startDate, endDate,
        start: Utilities.formatDate(startDate, tz, 'yyyy-MM-dd'),
        end:   Utilities.formatDate(endDate,   tz, 'yyyy-MM-dd'),
      };
    }

    // Server-side port of the web app's classify() — maps a raw CSV row to a
    // budget Line using the Rules tab. Returns 'Review' when nothing matches.
    function tgClassifyRow_(obj, rules) {
      const amount = (Number(obj['Money In']) || 0) + (Number(obj['Money Out']) || 0) + (Number(obj['Fee']) || 0);
      if (amount > 0) return String(obj['Category'] || '') === 'Salary' ? 'Salary' : 'Other Income';
      const desc = String(obj['Description'] || '').toLowerCase();
      const orig = String(obj['Original Description'] || '').toLowerCase();
      const cat  = String(obj['Category'] || '');
      const pcat = String(obj['Parent Category'] || '');
      for (const r of rules) {
        const type = String(r.Type || '');
        const val  = String(r.Value || '');
        const lval = val.toLowerCase();
        if (type === 'desc' && lval && (desc.indexOf(lval) >= 0 || orig.indexOf(lval) >= 0)) return r.Line;
        if (type === 'cat'  && cat  === val) return r.Line;
        if (type === 'pcat' && pcat === val) return r.Line;
      }
      return 'Review';
    }

    // 10-hex-char fingerprint of a full row hash — short enough for Telegram's
    // 64-byte callback_data budget, resolved back to the full hash at tap time.
    function tgShortHash_(fullHash) {
      const bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, fullHash);
      let hex = '';
      for (let i = 0; i < 5; i++) hex += ('0' + ((bytes[i] + 256) % 256).toString(16)).slice(-2);
      return hex;
    }

    function tgBudgetLineNames_() {
      return readTab_(T_BUDGET).map(r => String(r.Line || '')).filter(Boolean);
    }

    // Transactions still needing a category: Line empty or 'Review', no splits.
    function tgReviewPending_() {
      const out = [];
      for (const t of readTab_(T_HISTORY)) {
        if (String(t.Splits || '').trim()) continue;
        // Pending rows change when they clear (date + description shift), so the
        // bot never shows them — merge/split stays in the browser. Settled-only.
        if (isPendingDesc_(t['Original Description']) || isPendingDesc_(t.Description)) continue;
        const line = String(t.Line || '').trim();
        if (line && line !== 'Review') continue;
        const hash = hashRow_(t);
        out.push({
          hash, short: tgShortHash_(hash),
          desc: String(t.Description || t['Original Description'] || '').trim(),
          amount: (Number(t['Money In']) || 0) + (Number(t['Money Out']) || 0) + (Number(t['Fee']) || 0),
          date: String(t['Posting Date'] || '').slice(0, 10),
        });
      }
      out.sort((a, b) => String(b.date).localeCompare(String(a.date)));
      return out;
    }

    // Skipped-this-session rows live in CacheService so /review can move past
    // them without re-prompting, and revisit them on the next fresh /review.
    function tgSkipSet_() {
      const raw = CacheService.getScriptCache().get('tg_review_skips');
      if (!raw) return [];
      try { const a = JSON.parse(raw); return Array.isArray(a) ? a : []; } catch (_) { return []; }
    }
    function tgAddSkip_(short) {
      const set = tgSkipSet_();
      if (set.indexOf(short) < 0) set.push(short);
      CacheService.getScriptCache().put('tg_review_skips', JSON.stringify(set), 3600);
    }
    function tgClearSkips_() { CacheService.getScriptCache().remove('tg_review_skips'); }

    // Send the next untagged transaction with a tap-to-classify keyboard.
    function tgSendNextReview_(botToken, chatId) {
      const skips = tgSkipSet_();
      const pending = tgReviewPending_().filter(p => skips.indexOf(p.short) < 0);
      if (!pending.length) {
        const nSkip = skips.length;
        sendTelegramMessage_(botToken, chatId,
          nSkip ? ('✅ Done — ' + nSkip + ' skipped. /review to revisit.')
                : '✅ Nothing to tag — all classified.');
        return;
      }
      const p = pending[0];
      const names = tgBudgetLineNames_();
      const kb = [];
      let row = [];
      names.forEach((ln, i) => {
        row.push({ text: tgMdSafe_(ln) || ('line ' + i), callback_data: 'c|' + p.short + '|' + i });
        if (row.length === 2) { kb.push(row); row = []; }
      });
      if (row.length) kb.push(row);
      kb.push([{ text: '⏭ Skip', callback_data: 'c|' + p.short + '|skip' }]);

      const header = pending.length > 1 ? ('*Tag* — ' + pending.length + ' left') : '*Tag* — last one';
      sendTelegramKeyboard_(botToken, chatId,
        header + '\n' + (p.date ? p.date + '  ' : '') + tgMdSafe_(p.desc) + '\n' + tgFmtZar_(p.amount),
        kb);
    }

    // Handle a classify/skip button tap.
    function tgHandleCallback_(botToken, cq) {
      const data = String(cq.data || '');
      const chatId = cq.message && cq.message.chat && cq.message.chat.id;
      const messageId = cq.message && cq.message.message_id;
      const parts = data.split('|');
      if (parts[0] !== 'c') { answerCallbackQuery_(botToken, cq.id, ''); return; }
      const short = parts[1];
      const sel = parts[2];

      const match = tgReviewPending_().find(p => p.short === short);

      if (sel === 'skip') {
        tgAddSkip_(short);
        answerCallbackQuery_(botToken, cq.id, 'Skipped');
        if (messageId) editTelegramText_(botToken, chatId, messageId,
          '⏭ Skipped' + (match ? (': ' + tgMdSafe_(match.desc)) : ''));
        tgSendNextReview_(botToken, chatId);
        return;
      }

      if (!match) {
        answerCallbackQuery_(botToken, cq.id, 'Already handled');
        if (messageId) editTelegramText_(botToken, chatId, messageId, '✓ Already tagged.');
        return;
      }

      const line = tgBudgetLineNames_()[Number(sel)];
      if (!line) { answerCallbackQuery_(botToken, cq.id, 'Unknown line'); return; }

      const res = updateHistoryLine_(match.hash, line);
      if (res && res.ok) {
        answerCallbackQuery_(botToken, cq.id, 'Tagged ' + line);
        if (messageId) editTelegramText_(botToken, chatId, messageId,
          '✓ ' + tgMdSafe_(match.desc) + ' → *' + tgMdSafe_(line) + '*');
        tgSendNextReview_(botToken, chatId);
      } else {
        answerCallbackQuery_(botToken, cq.id, 'Failed: ' + (res && res.error));
      }
    }

    // Download a CSV shared into the chat, classify each row with the Rules tab,
    // and append to Transactions. appendHistory_ dedupes by row-hash, so re-sends
    // and overlap with Gmail pulls never create duplicates.
    function tgImportCsvDocument_(botToken, chatId, document) {
      const name = String(document.file_name || '').toLowerCase();
      const mime = String(document.mime_type || '');
      if (!(name.endsWith('.csv') || mime.indexOf('csv') >= 0)) {
        sendTelegramMessage_(botToken, chatId, 'Send me a *.csv* bank statement to import.');
        return;
      }

      let filePath;
      try {
        const r = UrlFetchApp.fetch('https://api.telegram.org/bot' + botToken +
          '/getFile?file_id=' + encodeURIComponent(document.file_id), { muteHttpExceptions: true });
        const j = JSON.parse(r.getContentText());
        if (!j.ok) throw new Error(j.description || 'getFile failed');
        filePath = j.result.file_path;
      } catch (e) {
        sendTelegramMessage_(botToken, chatId, '⚠️ Could not fetch that file: ' + e);
        return;
      }

      let content;
      try {
        content = UrlFetchApp.fetch('https://api.telegram.org/file/bot' + botToken + '/' + filePath,
          { muteHttpExceptions: true }).getContentText();
      } catch (e) {
        sendTelegramMessage_(botToken, chatId, '⚠️ Download failed: ' + e);
        return;
      }

      let csv;
      try { csv = Utilities.parseCsv(content); }
      catch (e) { sendTelegramMessage_(botToken, chatId, '⚠️ That was not valid CSV.'); return; }
      if (!csv || csv.length < 2) { sendTelegramMessage_(botToken, chatId, 'That CSV had no rows.'); return; }

      const idx = {};
      csv[0].forEach((c, i) => { idx[String(c).trim()] = i; });
      if (idx['Posting Date'] === undefined) {
        sendTelegramMessage_(botToken, chatId,
          '⚠️ Unexpected columns. Needs a Capitec-style export (Posting Date, Description, Money In/Out…).');
        return;
      }

      const rules = readTab_(T_RULES);
      const bankCols = ['Account', 'Posting Date', 'Transaction Date', 'Description',
        'Original Description', 'Parent Category', 'Category', 'Money In', 'Money Out', 'Fee'];
      const rows = [];
      let pendingHeld = 0;
      for (let r = 1; r < csv.length; r++) {
        const row = csv[r];
        if (!row[idx['Posting Date']]) continue;
        const obj = {};
        bankCols.forEach(col => { obj[col] = (idx[col] === undefined) ? '' : row[idx[col]]; });
        // Hold pending rows back — they'll import cleanly once they settle on a
        // later statement, so the bot never deals with merge/split.
        if (isPendingDesc_(obj['Original Description']) || isPendingDesc_(obj['Description'])) {
          pendingHeld++;
          continue;
        }
        obj['Line'] = tgClassifyRow_(obj, rules);
        obj['Splits'] = '';
        obj['Budget Date'] = '';
        rows.push(obj);
      }
      if (!rows.length) {
        let none = 'No new transactions found in that CSV.';
        if (pendingHeld) none += '\n' + pendingHeld + ' still pending — held until they settle.';
        sendTelegramMessage_(botToken, chatId, none);
        return;
      }

      const res = appendHistory_(rows);
      const added = (res && res.appended) || 0;
      const dupes = rows.length - added;

      let txt = '📥 Imported *' + added + '* new';
      if (dupes) txt += ' · ' + dupes + ' already in';
      if (pendingHeld) txt += ' · ' + pendingHeld + ' pending held';
      txt += '.';

      if (added) {
        tgClearSkips_();
        const pend = tgReviewPending_();
        if (pend.length) txt += '\n' + pend.length + ' need a category.';
        sendTelegramMessage_(botToken, chatId, txt);
        if (pend.length) tgSendNextReview_(botToken, chatId);
      } else {
        sendTelegramMessage_(botToken, chatId, txt);
      }
    }

    // Deterministic cashflow snapshot — exact numbers from the same cycle math the
    // dashboard uses, no LLM in the loop.
    function tgCashflow_() {
      const ctx = buildBudgetContextForChat_();
      const cyc = currentCycle_();
      let budgeted = 0, spent = 0;
      const over = [];
      for (const s of (ctx.lineSummary || [])) {
        const b = Number(s.budget) || 0, sp = Number(s.spent) || 0;
        budgeted += b;
        if (sp > 0) spent += sp;
        if (b > 0 && (b - sp) < 0) over.push({ line: s.line, by: sp - b });
      }
      const left = budgeted - spent;
      const daysLeft = Math.max(0, Math.ceil((cyc.endDate.getTime() - cyc.today.getTime()) / 86400000));
      const pct = budgeted > 0 ? Math.round(spent / budgeted * 100) : 0;

      const out = [];
      out.push('*Cashflow* ' + ctx.windowFrom + ' → ' + ctx.windowTo);
      out.push('Budgeted  ' + tgFmtZar_(budgeted));
      out.push('Spent     ' + tgFmtZar_(spent) + '  (' + pct + '%)');
      out.push((left >= 0 ? 'Left      ' : 'Over      ') + tgFmtZar_(Math.abs(left)));
      out.push(daysLeft + ' days left');
      if (over.length) {
        over.sort((a, b) => b.by - a.by);
        out.push('');
        out.push('⚠️ Over: ' + over.slice(0, 4).map(o => tgMdSafe_(o.line) + ' ' + tgFmtZar_(-o.by)).join(', '));
      }
      return out.join('\n');
    }

    // /budget  → list this cycle's effective budgets.
    // /budget <line> <amount> → upsert a Budget Overrides row for the current
    // cycle (non-destructive; leaves the base Budget tab untouched).
    function tgSetBudget_(argStr) {
      const s = String(argStr || '').trim();
      if (!s) {
        const ctx = buildBudgetContextForChat_();
        const rows = (ctx.lineSummary || [])
          .filter(x => (Number(x.budget) || 0) > 0)
          .map(x => tgMdSafe_(x.line) + '  ' + tgFmtZar_(x.budget));
        return '*Budgets this cycle*\n' + (rows.join('\n') || '(none set)') +
               '\n\nSet with: /budget <line> <amount>';
      }
      const m = s.match(/^(.*?)[\s=]+(-?[\d\s.,]+)$/);
      if (!m) return 'Format: /budget <line> <amount>   e.g. /budget Groceries 3500';
      const query = m[1].trim().toLowerCase();
      const amount = Number(String(m[2]).replace(/[\s,]/g, ''));
      if (!isFinite(amount)) return 'Could not read the amount.';

      const names = tgBudgetLineNames_();
      let line = names.find(n => n.toLowerCase() === query)
              || names.find(n => n.toLowerCase().indexOf(query) >= 0)
              || names.find(n => query.indexOf(n.toLowerCase()) >= 0)
              || m[1].trim();

      const cyc = currentCycle_();
      const overrides = readTab_(T_OVERRIDES);
      let found = false;
      for (const o of overrides) {
        if (String(o.Cycle || '').slice(0, 10) === cyc.start && String(o.Line || '') === line) {
          o.Amount = amount; found = true; break;
        }
      }
      if (!found) overrides.push({ Cycle: cyc.start, Line: line, Amount: amount });
      overwriteTab_(T_OVERRIDES, overrides);

      return '✓ ' + tgMdSafe_(line) + ' set to ' + tgFmtZar_(amount) + ' for this cycle (' + cyc.start + ').';
    }

    // WhatsApp Cloud API webhook handler. Meta POSTs message events here in
    // the shape: { object:'whatsapp_business_account', entry:[{ changes:[{
    // value:{ messages:[{ from, text:{body} }], metadata:{phone_number_id} }
    // }]}]}. We dig out the first text message, auth by sender's phone
    // number against WHATSAPP_CHAT_ID, then route the same way Telegram does.
    function handleWhatsAppUpdate_(body) {
      const noOp = ContentService.createTextOutput('EVENT_RECEIVED').setMimeType(ContentService.MimeType.TEXT);
      try {
        const entry  = (body.entry && body.entry[0]) || {};
        const change = (entry.changes && entry.changes[0]) || {};
        const value  = change.value || {};
        const msg    = (value.messages && value.messages[0]);
        if (!msg || msg.type !== 'text') return noOp;

        const from  = String(msg.from || '');
        const text  = String((msg.text && msg.text.body) || '').trim();
        if (!from || !text) return noOp;

        const props        = PropertiesService.getScriptProperties();
        const token        = props.getProperty('WHATSAPP_TOKEN');
        const phoneId      = props.getProperty('WHATSAPP_PHONE_ID');
        const allowedChat  = props.getProperty('WHATSAPP_CHAT_ID');

        if (!token || !phoneId) {
          Logger.log('WhatsApp message received but WHATSAPP_TOKEN or WHATSAPP_PHONE_ID not set');
          return noOp;
        }

        // /id — echo back the sender so the owner can authorize themselves.
        if (text === '/id' || text === '/start') {
          sendWhatsAppMessage_(token, phoneId, from,
            'Your WhatsApp number is: ' + from + '\n\n' +
            'Add this to Apps Script → Project Settings → Script properties as ' +
            'WHATSAPP_CHAT_ID to authorize this number.');
          return noOp;
        }

        // Auth gate — only respond to the configured number.
        if (!allowedChat || String(from) !== String(allowedChat)) {
          sendWhatsAppMessage_(token, phoneId, from,
            'Not authorised. The bot owner needs to add ' + from +
            ' to Script Properties as WHATSAPP_CHAT_ID.');
          return noOp;
        }

        if (text === '/help') {
          sendWhatsAppMessage_(token, phoneId, from,
            'Ask me about your budget in plain English. Examples:\n' +
            '• "how much left on Kos?"\n' +
            '• "what did I spend most on this cycle?"\n' +
            '• "am I on track for petrol?"\n' +
            '• "what\'s my biggest transaction in eating out?"');
          return noOp;
        }

        const ctx = buildBudgetContextForChat_();
        ctx.channel = 'whatsapp';
        const result = chatWithGemini_([{ role: 'user', text: text }], ctx);
        const reply = (result && result.message) || 'Sorry, I had trouble answering that.';

        sendWhatsAppMessage_(token, phoneId, from, reply);
        return noOp;
      } catch (e) {
        Logger.log('WhatsApp handler error: ' + e + '\n' + (e && e.stack));
        return noOp;
      }
    }

    function sendWhatsAppMessage_(token, phoneId, to, text) {
      const url = 'https://graph.facebook.com/v18.0/' + phoneId + '/messages';
      // WhatsApp text body caps at 4096 chars.
      const safe = String(text || '').slice(0, 4000);
      UrlFetchApp.fetch(url, {
        method: 'post',
        contentType: 'application/json',
        headers: { Authorization: 'Bearer ' + token },
        payload: JSON.stringify({
          messaging_product: 'whatsapp',
          to: String(to),
          type: 'text',
          text: { body: safe },
        }),
        muteHttpExceptions: true,
      });
    }

    // Computes the current pay cycle from the Anchor Day setting and
    // pre-computes a per-line { budget, spent, left } summary so the AI
    // doesn't have to re-derive these (and get them wrong) from raw
    // transactions. Same math the in-app Dashboard does:
    //   - effective date = Budget Date override if set, else Posting Date
    //   - splits override single Line
    //   - amount sign convention: negative = spend, positive = income
    //   - overrides for THIS cycle replace the default budget amount
    function buildBudgetContextForChat_() {
      const settings = readSettings_();
      const anchorDay = Number(settings['Anchor Day']) || 25;
      const tz = Session.getScriptTimeZone();
      const today = new Date();

      const day = today.getDate();
      const cycleStartMonth = day >= anchorDay ? today.getMonth() : today.getMonth() - 1;
      const cycleStartDate = new Date(today.getFullYear(), cycleStartMonth, anchorDay);
      const cycleEndDate   = new Date(today.getFullYear(), cycleStartMonth + 1, anchorDay - 1);
      const cycleStart = Utilities.formatDate(cycleStartDate, tz, 'yyyy-MM-dd');
      const cycleEnd   = Utilities.formatDate(cycleEndDate,   tz, 'yyyy-MM-dd');

      // Effective budget per line (default amount, overridden for this cycle).
      const budgetDefaults = readTab_(T_BUDGET).map(r => ({
        line: String(r.Line || ''), amount: Number(r.Amount) || 0,
      })).filter(b => b.line);
      const overrideRows = readTab_(T_OVERRIDES);
      const overrideMap = {};
      for (const o of overrideRows) {
        const cy = String(o.Cycle || '').slice(0, 10);
        if (cy === cycleStart) overrideMap[String(o.Line || '')] = Number(o.Amount) || 0;
      }
      const effectiveBudget = budgetDefaults.map(b => ({
        line: b.line,
        amount: overrideMap[b.line] !== undefined ? overrideMap[b.line] : b.amount,
        overridden: overrideMap[b.line] !== undefined,
      }));
      // One-off override-only lines (e.g. "Mission Trip" added just for this cycle).
      const defaultLineNames = new Set(budgetDefaults.map(b => b.line));
      for (const line of Object.keys(overrideMap)) {
        if (!defaultLineNames.has(line) && line) {
          effectiveBudget.push({ line, amount: overrideMap[line], overridden: true, addedOnly: true });
        }
      }

      // Walk Transactions and sum spent per line for this cycle.
      const historyRows = readTab_(T_HISTORY);
      const spent = {};
      const txsInCycle = [];
      const fmtDate = v => {
        if (v instanceof Date) return Utilities.formatDate(v, tz, 'yyyy-MM-dd');
        return String(v || '').slice(0, 10);
      };
      for (const t of historyRows) {
        const effDate = fmtDate(t['Budget Date']) || fmtDate(t['Posting Date']);
        if (!effDate || effDate < cycleStart || effDate > cycleEnd) continue;
        const mi = Number(t['Money In']) || 0;
        const mo = Number(t['Money Out']) || 0;
        const fe = Number(t['Fee']) || 0;
        const amount = mi + mo + fe;
        if (!amount) continue;
        const sign = amount < 0 ? 1 : -1;

        // Parse splits: "Line1:Amount1|Line2:Amount2".
        const splits = [];
        const splitsRaw = String(t['Splits'] || '').trim();
        if (splitsRaw) {
          for (const piece of splitsRaw.split('|')) {
            const idx = piece.lastIndexOf(':');
            if (idx < 0) continue;
            const ln = piece.slice(0, idx).trim();
            const amt = Math.abs(Number(piece.slice(idx + 1)));
            if (!ln || !isFinite(amt) || amt === 0) continue;
            splits.push({ line: ln, amount: amt });
          }
        }
        if (splits.length) {
          for (const s of splits) {
            spent[s.line] = (spent[s.line] || 0) + sign * s.amount;
          }
        } else {
          const line = String(t.Line || 'Review');
          spent[line] = (spent[line] || 0) - amount;
        }
        txsInCycle.push({
          date: effDate,
          description: String(t.Description || ''),
          amount,
          line: String(t.Line || ''),
        });
      }

      // Round to 2dp and build the line-level summary.
      const round2 = n => Math.round(n * 100) / 100;
      const lineSummary = effectiveBudget.map(b => {
        const sp = spent[b.line] || 0;
        return {
          line: b.line,
          budget: round2(b.amount),
          spent:  round2(sp),
          left:   round2(b.amount - sp),
        };
      });
      // Lines with spend but no budget row (e.g. a deleted budget line still
      // tagging old txs). Show them so the user/AI can see where R is going.
      for (const line of Object.keys(spent)) {
        if (!line || lineSummary.find(s => s.line === line)) continue;
        lineSummary.push({
          line,
          budget: 0,
          spent: round2(spent[line]),
          left:  round2(-spent[line]),
        });
      }

      // Sort tx list newest-first to match the rest of the app.
      txsInCycle.sort((a, b) => String(b.date).localeCompare(String(a.date)));

      return {
        budget: effectiveBudget.map(b => ({ line: b.line, amount: b.amount })),
        settings: {
          netIncome: Number(settings['Net Income']) || 0,
          anchorDay,
        },
        scopeLabel: 'current cycle',
        windowFrom: cycleStart,
        windowTo: cycleEnd,
        // No slice — transactions aren't dumped into the prompt anymore;
        // find_transactions filters them on demand, so it needs the full set.
        transactions: txsInCycle,
        totalCount: txsInCycle.length,
        lineSummary,
      };
    }

    // ============================================================================
    // DIAGNOSTIC — run manually from the editor to see what Gmail sees
    // ============================================================================
    function gmailDiag() {
      Logger.log('Active user:    ' + Session.getActiveUser().getEmail());
      Logger.log('Effective user: ' + Session.getEffectiveUser().getEmail());

      const queries = [
        'newer_than:7d',
        'newer_than:30d has:attachment',
        'filename:account_statement',
        'filename:account',
        'filename:csv newer_than:30d',
        'from:me newer_than:30d has:attachment',
      ];
      for (const q of queries) {
        const n = GmailApp.search(q, 0, 10).length;
        Logger.log(q + '  →  ' + n + ' threads');
      }

      Logger.log('--- recent threads (last 7d, up to 5) ---');
      const recent = GmailApp.search('newer_than:7d', 0, 5);
      for (const t of recent) {
        const m = t.getMessages()[0];
        const attNames = m.getAttachments().map(a => a.getName()).join(', ') || '(none)';
        Logger.log('  · "' + m.getSubject() + '" from ' + m.getFrom() + ' / attachments: ' + attNames);
      }
    }
