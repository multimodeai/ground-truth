// Automated regression suite for the background script (background.js).
// Zero dependencies, plain Node assertions - run with: node test/background.test.js
//
// Exists because background.js is the ONE file that has to satisfy two
// browsers at once, and its cross-browser failure mode is invisible to every
// other test here: Chrome's chrome.* returns a Promise, Firefox's chrome.*
// compatibility alias returns undefined, and `await undefined` resolves
// immediately instead of waiting. Under the old promise-style code that made
// the second scripting.executeScript call fire BEFORE the first had finished
// injecting the function it calls - on Firefox only, intermittently, load
// dependent. test/e2e.js cannot catch it (Chromium only), and web-ext lint
// cannot either (it reads the manifest, not the runtime ordering).
//
// So both browsers' calling conventions get simulated here explicitly, and
// the ordering is asserted rather than assumed.

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '../extension/background.js'), 'utf8');

let pass = 0, fail = 0;
const failures = [];

function check(label, fn) {
  try {
    fn();
    pass++;
  } catch (e) {
    fail++;
    failures.push({ label, error: e.message });
  }
}

function assertEqual(actual, expected, msg) {
  if (actual !== expected) throw new Error((msg || 'assertion failed') + `: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

function assertTrue(actual, msg) {
  if (!actual) throw new Error(msg || 'expected truthy');
}

// ---------------------------------------------------------------------------
// Browser simulation
//
// The ONLY difference between the two modes is what an API method returns:
// Chrome hands back a Promise as well as invoking the callback, Firefox's
// chrome.* alias invokes the callback and returns undefined. Both deliver the
// result via the callback, which is exactly why background.js standardises on
// callbacks. Callbacks always fire asynchronously, as the real APIs do - a
// synchronous callback would mask precisely the ordering bug under test.
// ---------------------------------------------------------------------------
function makeBrowser({ mode, failMenuCreateWith = null }) {
  const calls = [];
  // Records the true async interleaving: a call is only "ended" once its
  // callback has actually run, so a second call starting before the first
  // ends is visible in this log rather than being silently squashed.
  const settle = (name, result, lastError) => (cb) => {
    calls.push({ name, phase: 'start' });
    const run = () => {
      chrome.runtime.lastError = lastError || undefined;
      calls.push({ name, phase: 'end' });
      if (cb) cb(result);
      chrome.runtime.lastError = undefined;
    };
    if (mode === 'chrome') {
      // Chrome MV3: returns a Promise AND supports the callback.
      return new Promise((resolve) => setTimeout(() => { run(); resolve(result); }, 5));
    }
    // Firefox chrome.* alias: callback only, returns undefined.
    setTimeout(run, 5);
    return undefined;
  };

  const listeners = {};
  const chrome = {
    runtime: {
      id: 'test-extension-id',
      lastError: undefined,
      getManifest: () => ({ version: '0.0.0-test' }),
      onInstalled: { addListener: (fn) => { listeners.onInstalled = fn; } },
      onStartup: { addListener: (fn) => { listeners.onStartup = fn; } },
    },
    contextMenus: {
      removeAll: (cb) => settle('removeAll')(cb),
      create: (props, cb) => {
        calls.push({ name: 'create', phase: 'props', props });
        return settle('create', undefined, failMenuCreateWith ? { message: failMenuCreateWith } : null)(cb);
      },
      onClicked: { addListener: (fn) => { listeners.onClicked = fn; } },
    },
    scripting: {
      executeScript: (injection, cb) => {
        calls.push({ name: 'executeScript', phase: 'props', injection });
        return settle('executeScript')(cb);
      },
    },
  };

  const logs = [];
  const sandbox = {
    chrome,
    console: {
      log: (...a) => logs.push({ level: 'log', args: a }),
      warn: (...a) => logs.push({ level: 'warn', args: a }),
      error: (...a) => logs.push({ level: 'error', args: a }),
    },
    setTimeout,
    Promise,
    Date,
    Error,
  };
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox);

  return { calls, logs, listeners };
}

const tick = () => new Promise((r) => setTimeout(r, 60));

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
async function run() {
  for (const mode of ['chrome', 'firefox']) {
    // -- menu registration ---------------------------------------------------
    const b = makeBrowser({ mode });

    check(`[${mode}] registers onInstalled and onStartup listeners`, () => {
      assertTrue(typeof b.listeners.onInstalled === 'function', 'onInstalled not registered');
      assertTrue(typeof b.listeners.onStartup === 'function', 'onStartup not registered');
    });

    check(`[${mode}] registers an onClicked listener`, () => {
      assertTrue(typeof b.listeners.onClicked === 'function', 'onClicked not registered');
    });

    b.listeners.onInstalled();
    await tick();

    check(`[${mode}] removeAll fully completes before create is issued`, () => {
      const removeEnd = b.calls.findIndex((c) => c.name === 'removeAll' && c.phase === 'end');
      const createStart = b.calls.findIndex((c) => c.name === 'create' && c.phase === 'props');
      assertTrue(removeEnd !== -1, 'removeAll never completed');
      assertTrue(createStart !== -1, 'create was never called');
      assertTrue(removeEnd < createStart, 'create was issued before removeAll finished - the stale-menu bug removeAll exists to prevent');
    });

    check(`[${mode}] creates the menu item with the expected id and selection context`, () => {
      const created = b.calls.find((c) => c.name === 'create' && c.phase === 'props');
      assertEqual(created.props.id, 'ground-truth-selection', 'menu id');
      assertEqual(created.props.contexts.join(','), 'selection', 'menu contexts');
    });

    check(`[${mode}] reports successful menu registration, with no error logged`, () => {
      const errors = b.logs.filter((l) => l.level === 'error');
      assertEqual(errors.length, 0, `unexpected error log: ${JSON.stringify(errors)}`);
      assertTrue(
        b.logs.some((l) => String(l.args[0]).includes('context menu created OK')),
        'no success log emitted',
      );
    });

    // -- the ordering guarantee, the actual point of this file ---------------
    const c = makeBrowser({ mode });
    c.listeners.onInstalled();
    await tick();
    const before = c.calls.length;
    c.listeners.onClicked({ menuItemId: 'ground-truth-selection', selectionText: 'Quran 2:255' }, { id: 42 });
    await tick();

    const clickCalls = c.calls.slice(before).filter((x) => x.name === 'executeScript');

    check(`[${mode}] injects the dependency files, then the invocation`, () => {
      const props = clickCalls.filter((x) => x.phase === 'props');
      assertEqual(props.length, 2, 'expected exactly two executeScript calls');
      assertEqual(
        props[0].injection.files.join(','),
        'quran-data.js,checker.js,inject-selection.js',
        'first injection should load the checker files',
      );
      assertTrue(typeof props[1].injection.func === 'function', 'second injection should call the entry point');
      assertEqual(props[1].injection.args[0], 'Quran 2:255', 'selected text should be forwarded');
    });

    check(`[${mode}] second injection does not start until the first has finished`, () => {
      // The regression this whole file exists for. On Firefox the promise-style
      // code produced start,start,end,end here instead of start,end,start,end.
      const seq = clickCalls.map((x) => x.phase).join(',');
      assertEqual(
        seq,
        'props,start,end,props,start,end',
        'injections overlapped - the entry point can be called before it is defined',
      );
    });

    check(`[${mode}] targets the tab the click came from`, () => {
      const props = clickCalls.filter((x) => x.phase === 'props');
      assertEqual(props[0].injection.target.tabId, 42, 'first injection tabId');
      assertEqual(props[1].injection.target.tabId, 42, 'second injection tabId');
    });

    // -- ignoring other menu items -------------------------------------------
    const d = makeBrowser({ mode });
    d.listeners.onInstalled();
    await tick();
    const beforeOther = d.calls.length;
    d.listeners.onClicked({ menuItemId: 'some-other-extension-item', selectionText: 'x' }, { id: 7 });
    d.listeners.onClicked({ menuItemId: 'ground-truth-selection', selectionText: 'x' }, {});
    await tick();

    check(`[${mode}] ignores clicks on other menu items and tabs with no id`, () => {
      const injected = d.calls.slice(beforeOther).filter((x) => x.name === 'executeScript');
      assertEqual(injected.length, 0, 'should not inject for a foreign menu id or a tab without an id');
    });

    // -- failure path --------------------------------------------------------
    const e = makeBrowser({ mode, failMenuCreateWith: 'item already exists' });
    e.listeners.onInstalled();
    await tick();

    check(`[${mode}] surfaces a menu registration failure instead of throwing`, () => {
      const errors = e.logs.filter((l) => l.level === 'error');
      assertEqual(errors.length, 1, 'expected exactly one error log');
      assertTrue(
        String(errors[0].args[0]).includes('context menu registration FAILED'),
        'error log should name the failure',
      );
      assertTrue(
        String(errors[0].args[1]).includes('item already exists'),
        'error log should carry the underlying reason',
      );
    });
  }
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------
run().then(() => {
  console.log(`\n${pass} passed, ${fail} failed (${pass + fail} total)`);
  if (failures.length) {
    console.log('\nFAILURES:');
    for (const f of failures) console.log(`  - ${f.label}\n      ${f.error}`);
    process.exit(1);
  }
});
