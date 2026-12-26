import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EXIT,
  parseTree,
  findControl,
  extractAnswer,
  detectFailureState,
  isAnswerComplete,
  withGeminiLock,
  askGemini,
} from './ask-gemini.ts';
import type { Runner } from './ask-gemini.ts';

const NEW_CHAT_TREE = `App=com.google.GeminiMacOS (pid 91093)
Window: "Gemini — New chat", App: Gemini.

0 standard window Gemini — New chat
\t1 split group
\t\t2 button Search
\t\t3 button Toggle Sidebar
\t\t4 button Gemini
\t\t5 button (selected) New chat
\t\t32 menu button Account and settings
\t\t34 scroll area, Secondary Actions: scroll up, scroll down
\t\t\t35 text Hi Ya, what’s on your mind?
\t\t\t36 scroll area, Value: Ask Gemini, Secondary Actions: scroll up, scroll down
\t\t\t\t37 text entry area (settable) Ask Gemini
\t\t\t38 button Attach
\t\t\t39 button Share screen
\t\t\t40 button 4 Neon, Choose model, Secondary Actions: 4 Neon
\t\t\t41 button Use microphone (⌘D)`;

const TYPED_TREE = `App=com.google.GeminiMacOS (pid 91093)
Window: "Gemini — New chat", App: Gemini.

0 standard window Gemini — New chat
\t1 split group
\t\t5 button (selected) New chat
\t\t32 menu button Account and settings
\t\t34 scroll area, Secondary Actions: scroll up, scroll down
\t\t\t36 scroll area, Value: Reply with PONG 42, Secondary Actions: scroll up, scroll down
\t\t\t\t37 text entry area (settable) Ask Gemini
\t\t\t40 button 4 Neon, Choose model, Secondary Actions: 4 Neon
\t\t\t94 button Submit`;

const STREAMING_TREE = `App=com.google.GeminiMacOS (pid 91093)
Window: "Gemini — PONG 42", App: Gemini.

0 standard window Gemini — PONG 42
\t1 split group
\t\t5 button New chat
\t\t32 menu button Account and settings
\t\t34 scroll area, Secondary Actions: scroll up, scroll down
\t\t\t35 heading Reply with PONG 42
\t\t\t36 text PONG
\t\t\t41 scroll area, Value: Ask Gemini, Secondary Actions: scroll up, scroll down
\t\t\t\t42 text entry area (settable) Ask Gemini
\t\t\t45 button 4 Neon, Choose model
\t\t\t46 button Stop`;

const COMPLETED_TREE = `App=com.google.GeminiMacOS (pid 91093)
Window: "Gemini — PONG 42", App: Gemini.

0 standard window Gemini — PONG 42
\t1 split group
\t\t5 button New chat
\t\t32 menu button Account and settings
\t\t34 scroll area, Secondary Actions: scroll up, scroll down
\t\t\t35 heading Reply with PONG 42
\t\t\t36 heading Summary
\t\t\t37 text PONG 42
\t\t\t38 table row
\t\t\t\t39 cell Key
\t\t\t\t40 cell Value
\t\t\t41 button Copy
\t\t\t42 button Good response
\t\t\t43 scroll area, Value: Ask Gemini, Secondary Actions: scroll up, scroll down
\t\t\t\t44 text entry area (settable) Ask Gemini
\t\t\t47 button 4 Neon, Choose model
\t\t\t48 button Use microphone (⌘D)`;

const NOT_SIGNED_IN_TREE = `App=com.google.GeminiMacOS (pid 91093)
Window: "Gemini", App: Gemini.

0 standard window Gemini
\t1 split group
\t\t2 text Welcome to Gemini
\t\t3 button Sign in`;

const QUOTA_TREE = `App=com.google.GeminiMacOS (pid 91093)
Window: "Gemini — Research", App: Gemini.

0 standard window Gemini — Research
\t1 split group
\t\t5 button New chat
\t\t32 menu button Account and settings
\t\t34 scroll area, Secondary Actions: scroll up, scroll down
\t\t\t35 heading Research question
\t\t\t36 text You’ve reached your usage limit for 4 Neon. Try again later or switch models.`;

test('parseTree and findControl locate controls by role and label regardless of index', () => {
  const nodes = parseTree(NEW_CHAT_TREE);
  assert.equal(findControl(nodes, 'newChat')?.index, 5);
  assert.equal(findControl(nodes, 'input')?.index, 37);
  assert.equal(findControl(nodes, 'modelPicker')?.index, 40);
  assert.equal(findControl(nodes, 'submit'), null);

  const typedNodes = parseTree(TYPED_TREE);
  assert.equal(findControl(typedNodes, 'submit')?.index, 94);
});

test('extractAnswer extracts answer text after prompt heading and excludes UI buttons', () => {
  const nodes = parseTree(COMPLETED_TREE);
  const answer = extractAnswer(nodes, 'Reply with PONG 42');
  assert.equal(answer, 'Summary\nPONG 42\nKey\nValue');
});

test('isAnswerComplete stays false while Stop button is present and true once gone with answer', () => {
  assert.equal(isAnswerComplete(parseTree(STREAMING_TREE), 'Reply with PONG 42'), false);
  assert.equal(isAnswerComplete(parseTree(COMPLETED_TREE), 'Reply with PONG 42'), true);
});

test('detectFailureState identifies not-signed-in and quota-limit fixtures', () => {
  assert.equal(detectFailureState(parseTree(NOT_SIGNED_IN_TREE))?.code, EXIT.NOT_SIGNED_IN);
  assert.equal(detectFailureState(parseTree(QUOTA_TREE))?.code, EXIT.QUOTA_EXCEEDED);
  assert.equal(detectFailureState(parseTree(NEW_CHAT_TREE)), null);
});

test('askGemini returns distinct non-zero exit codes and actionable stderr for each failure fixture', async () => {
  const cases: Array<{ name: string; expectedCode: number; match: RegExp; runner: Runner; extraOpts?: { timeoutMs?: number; pollMs?: number } }> = [
    {
      name: 'app not running',
      expectedCode: EXIT.APP_NOT_RUNNING,
      match: /not running/i,
      runner: async (args) => {
        if (args[1] === 'list-apps') return { ok: true, result: { apps: [] } };
        throw new Error(`unexpected: ${args.join(' ')}`);
      },
    },
    {
      name: 'no window',
      expectedCode: EXIT.NO_WINDOW,
      match: /no open window/i,
      runner: async (args) => {
        if (args[1] === 'list-apps') return { ok: true, result: { apps: [{ bundleId: 'com.google.GeminiMacOS' }] } };
        if (args[1] === 'list-windows') return { ok: true, result: { windows: [] } };
        throw new Error(`unexpected: ${args.join(' ')}`);
      },
    },
    {
      name: 'not signed in',
      expectedCode: EXIT.NOT_SIGNED_IN,
      match: /not signed in/i,
      runner: async (args) => {
        if (args[1] === 'list-apps') return { ok: true, result: { apps: [{ bundleId: 'com.google.GeminiMacOS' }] } };
        if (args[1] === 'list-windows') return { ok: true, result: { windows: [{ id: 91768 }] } };
        if (args[1] === 'get-app-state') return { ok: true, result: { snapshot: { treeText: NOT_SIGNED_IN_TREE } } };
        throw new Error(`unexpected: ${args.join(' ')}`);
      },
    },
    {
      name: 'quota exceeded',
      expectedCode: EXIT.QUOTA_EXCEEDED,
      match: /account "Ya".*Account and settings/i,
      runner: async (args) => {
        if (args[1] === 'list-apps') return { ok: true, result: { apps: [{ bundleId: 'com.google.GeminiMacOS' }] } };
        if (args[1] === 'list-windows') return { ok: true, result: { windows: [{ id: 91768 }] } };
        if (args[1] === 'get-app-state') return { ok: true, result: { snapshot: { treeText: NEW_CHAT_TREE } } };
        if (args[1] === 'set-value') return { ok: true, result: { snapshot: { treeText: TYPED_TREE } } };
        if (args[1] === 'click') return { ok: true, result: { snapshot: { treeText: QUOTA_TREE } } };
        throw new Error(`unexpected: ${args.join(' ')}`);
      },
    },
    {
      name: 'timeout',
      expectedCode: EXIT.TIMED_OUT,
      match: /timed out/i,
      runner: async (args) => {
        if (args[1] === 'list-apps') return { ok: true, result: { apps: [{ bundleId: 'com.google.GeminiMacOS' }] } };
        if (args[1] === 'list-windows') return { ok: true, result: { windows: [{ id: 91768 }] } };
        if (args[1] === 'get-app-state') return { ok: true, result: { snapshot: { treeText: STREAMING_TREE } } };
        if (args[1] === 'set-value') return { ok: true, result: { snapshot: { treeText: TYPED_TREE } } };
        if (args[1] === 'click') return { ok: true, result: { snapshot: { treeText: STREAMING_TREE } } };
        throw new Error(`unexpected: ${args.join(' ')}`);
      },
      extraOpts: { timeoutMs: 25, pollMs: 5 },
    },
  ];

  const codes = new Set();
  for (const c of cases) {
    const res = await askGemini({
      prompt: 'Reply with PONG 42',
      model: 'neon',
      noLock: true,
      pollMs: 1,
      stablePolls: 1,
      ...c.extraOpts,
      runner: c.runner,
    });
    assert.equal(res.exitCode, c.expectedCode, `${c.name} exit code`);
    assert.match(res.stderr, c.match, `${c.name} stderr`);
    assert.equal(res.stderr.trim().split('\n').length, 1, `${c.name} single stderr line`);
    codes.add(res.exitCode);
  }
  assert.equal(codes.size, cases.length, 'each failure mode has a distinct exit code');
});

test('askGemini happy path switches model if needed, submits prompt, waits for stable answer, and prints stdout', async () => {
  const calls: string[][] = [];
  let stateCalls = 0;
  const res = await askGemini({
    prompt: 'Reply with PONG 42',
    model: 'hydrogen',
    noLock: true,
    pollMs: 1,
    stablePolls: 2,
    runner: async (args) => {
      calls.push(args);
      const cmd = args[1];
      if (cmd === 'list-apps') return { ok: true, result: { apps: [{ bundleId: 'com.google.GeminiMacOS' }] } };
      if (cmd === 'list-windows') return { ok: true, result: { windows: [{ id: 91768 }] } };
      if (cmd === 'get-app-state') {
        stateCalls++;
        if (stateCalls === 1) return { ok: true, result: { snapshot: { treeText: NEW_CHAT_TREE } } };
        if (stateCalls === 2) return { ok: true, result: { snapshot: { treeText: STREAMING_TREE } } };
        return { ok: true, result: { snapshot: { treeText: COMPLETED_TREE } } };
      }
      if (cmd === 'click' && args.includes('40')) {
        return {
          ok: true,
          result: {
            snapshot: {
              treeText: `${NEW_CHAT_TREE}\n\t\t\t54 popover\n\t\t\t\t56 button Everyday help, 4 Hydrogen\n\t\t\t\t57 button Deeper analysis, 4 Neon`,
            },
          },
        };
      }
      if (cmd === 'click' && args.includes('56')) {
        return {
          ok: true,
          result: {
            snapshot: {
              treeText: NEW_CHAT_TREE.replace('40 button 4 Neon, Choose model', '40 button 4 Hydrogen, Choose model'),
            },
          },
        };
      }
      if (cmd === 'set-value') return { ok: true, result: { snapshot: { treeText: TYPED_TREE } } };
      if (cmd === 'click' && args.includes('94')) return { ok: true, result: { snapshot: { treeText: STREAMING_TREE } } };
      throw new Error(`unexpected: ${args.join(' ')}`);
    },
  });

  assert.equal(res.exitCode, EXIT.OK);
  assert.equal(res.stdout, 'Summary\nPONG 42\nKey\nValue');
  assert.ok(calls.some((a) => a.includes('click') && a.includes('56')), 'clicked Hydrogen option');
  assert.ok(calls.some((a) => a.includes('click') && a.includes('94')), 'clicked Submit');
});

test('askGemini selects model directly when model picker popover is already open', async () => {
  const OPEN_PICKER_TREE = `${NEW_CHAT_TREE.replace('40 button 4 Neon, Choose model, Secondary Actions: 4 Neon', '40 button 4 Hydrogen, Choose model, Secondary Actions: 4 Hydrogen')}\n\t\t\t54 popover\n\t\t\t\t56 button Everyday help, 4 Hydrogen\n\t\t\t\t57 button Deeper analysis, 4 Neon`;
  const calls: string[][] = [];
  let stateCalls = 0;
  const res = await askGemini({
    prompt: 'Reply with PONG 42',
    model: 'neon',
    noLock: true,
    pollMs: 1,
    stablePolls: 1,
    runner: async (args) => {
      calls.push(args);
      const cmd = args[1];
      if (cmd === 'list-apps') return { ok: true, result: { apps: [{ bundleId: 'com.google.GeminiMacOS' }] } };
      if (cmd === 'list-windows') return { ok: true, result: { windows: [{ id: 91768 }] } };
      if (cmd === 'get-app-state') {
        stateCalls++;
        if (stateCalls === 1) return { ok: true, result: { snapshot: { treeText: OPEN_PICKER_TREE } } };
        return { ok: true, result: { snapshot: { treeText: COMPLETED_TREE } } };
      }
      if (cmd === 'click' && args.includes('40')) {
        return {
          ok: true,
          result: {
            snapshot: {
              treeText: NEW_CHAT_TREE.replace('40 button 4 Neon, Choose model', '40 button 4 Hydrogen, Choose model'),
            },
          },
        };
      }
      if (cmd === 'click' && args.includes('57')) {
        return { ok: true, result: { snapshot: { treeText: NEW_CHAT_TREE } } };
      }
      if (cmd === 'set-value') return { ok: true, result: { snapshot: { treeText: TYPED_TREE } } };
      if (cmd === 'click' && args.includes('94')) return { ok: true, result: { snapshot: { treeText: COMPLETED_TREE } } };
      throw new Error(`unexpected: ${args.join(' ')}`);
    },
  });

  assert.equal(res.exitCode, EXIT.OK);
  assert.equal(res.stdout, 'Summary\nPONG 42\nKey\nValue');
  assert.ok(!calls.some((a) => a.includes('click') && a.includes('40')), 'did not toggle already-open model picker closed');
  assert.ok(calls.some((a) => a.includes('click') && a.includes('57')), 'clicked Neon option directly');
});

test('askGemini fails with MODEL_UNAVAILABLE without clicking when open picker option is disabled', async () => {
  const OPEN_DISABLED_TREE = `${NEW_CHAT_TREE.replace('40 button 4 Neon, Choose model, Secondary Actions: 4 Neon', '40 button 4 Hydrogen, Choose model, Secondary Actions: 4 Hydrogen')}\n\t\t\t54 popover\n\t\t\t\t56 button Everyday help, 4 Hydrogen\n\t\t\t\t57 button (disabled) Deeper analysis, 4 Neon`;
  const calls: string[][] = [];
  const res = await askGemini({
    prompt: 'Reply with PONG 42',
    model: 'neon',
    noLock: true,
    pollMs: 1,
    stablePolls: 1,
    runner: async (args) => {
      calls.push(args);
      const cmd = args[1];
      if (cmd === 'list-apps') return { ok: true, result: { apps: [{ bundleId: 'com.google.GeminiMacOS' }] } };
      if (cmd === 'list-windows') return { ok: true, result: { windows: [{ id: 91768 }] } };
      if (cmd === 'get-app-state') return { ok: true, result: { snapshot: { treeText: OPEN_DISABLED_TREE } } };
      throw new Error(`unexpected: ${args.join(' ')}`);
    },
  });

  assert.equal(res.exitCode, EXIT.MODEL_UNAVAILABLE);
  assert.match(res.stderr, /unavailable or locked/i);
  assert.ok(!calls.some((a) => a.includes('click')), 'did not click disabled option or toggle picker');
});

test('withGeminiLock serializes concurrent calls and fails fast with LOCK_BUSY when held past waitMs', async () => {
  const lockDir = mkdtempSync(join(tmpdir(), 'ask-gemini-lock-test-'));
  try {
    let releaseFirst!: () => void;
    const firstDone = new Promise<void>((r) => { releaseFirst = r; });
    let firstStarted!: () => void;
    const firstStartedP = new Promise<void>((r) => { firstStarted = r; });

    const p1 = withGeminiLock({ lockDir, waitMs: 500, pollMs: 10, staleMs: 60000 }, async () => {
      firstStarted();
      await firstDone;
      return 'first';
    });

    await firstStartedP;

    await assert.rejects(
      () => withGeminiLock({ lockDir, waitMs: 30, pollMs: 5, staleMs: 60000 }, async () => 'second'),
      (err) => err instanceof Error && 'exitCode' in err && err.exitCode === EXIT.LOCK_BUSY && /another ask-gemini session/i.test(err.message),
    );

    releaseFirst();
    assert.equal(await p1, 'first');

    const third = await withGeminiLock({ lockDir, waitMs: 200, pollMs: 5, staleMs: 60000 }, async () => 'third');
    assert.equal(third, 'third');
  } finally {
    rmSync(lockDir, { recursive: true, force: true });
  }
});

const TABLE_ROW_COMPLETED_TREE = `App=com.google.GeminiMacOS (pid 3141)
Window: "Gemini — Evaluating RAG Systems", App: Gemini.

0 standard window Gemini — Evaluating RAG Systems
\t80 split group
\t\t84 button New chat
\t\t152 menu button Account and settings
\t\t185 scroll area, Value: Ask Gemini, Secondary Actions: scroll up, scroll down
\t\t\t186 text entry area (settable) Ask Gemini
\t\t189 button Neon, Choose model, Secondary Actions: Neon
\t\t222 button Use microphone (⌘D)
\t\t191 scroll area, Secondary Actions: scroll up, scroll down
\t\t\t192 table row
\t\t\t\t193 cell
\t\t\t\t\t223 heading Explain the main approaches to evaluating retrieval augmented generation systems, including practical metrics, limitations, and a worked example. Provide a detailed answer., Secondary Actions: show menu
\t\t\t210 table row
\t\t\t\t211 cell To take this further into implementation:
\t\t\t\t\t224 container Evaluating a RAG system requires separating **retrieval quality** from **generation quality**. ## Practical Metrics | Metric | Meaning | |---|---| | **Context Recall** | Ground truth coverage. |
\t\t\t\t\t\t225 text entry area Evaluating a RAG system requires separating retrieval quality from generation quality.
\t\t\t\t\t\t227 text entry area ￼
\t\t\t\t\t\t228 text entry area Metric Meaning Context Recall Ground truth coverage.
\t\t\t\t\t\t229 button Copy table
\t\t\t\t\t\t239 text To take this further into implementation:
\t\t\t\t\t\t240 button Write a runnable Python evaluation script
\t\t\t\t\t243 button Good response
\t\t\t\t\t244 button Bad response
\t\t\t\t\t245 button Regenerate
\t\t\t\t\t246 button Copy response
\t\t\t\t\t247 button More actions
\t\t\t248 table row
\t\t\t\t249 cell Your privacy & Gemini
\t\t\t\t\t250 container Gemini is AI and can make mistakes, including about people. Your privacy & Gemini
\t\t\t\t\t\t251 link [Your privacy & Gemini](https://support.google.com/gemini?p=privacy_help)`;

test('extractAnswer and isAnswerComplete handle table-row prompt/response layout and container markdown', () => {
  const prompt = 'Explain the main approaches to evaluating retrieval augmented generation systems, including practical metrics, limitations, and a worked example. Provide a detailed answer.';
  const nodes = parseTree(TABLE_ROW_COMPLETED_TREE);
  assert.equal(isAnswerComplete(nodes, prompt), true);
  assert.equal(
    extractAnswer(nodes, prompt),
    'Evaluating a RAG system requires separating **retrieval quality** from **generation quality**. ## Practical Metrics | Metric | Meaning | |---|---| | **Context Recall** | Ground truth coverage. |',
  );
});

test('askGemini ignores quota-like text in stale chat before opening New chat', async () => {
  const STALE_QUOTA_CHAT_TREE = `App=com.google.GeminiMacOS (pid 91093)
Window: "Gemini — Old chat", App: Gemini.

0 standard window Gemini — Old chat
\t1 split group
\t\t5 button New chat
\t\t32 menu button Account and settings
\t\t34 scroll area, Secondary Actions: scroll up, scroll down
\t\t\t35 heading Old prompt
\t\t\t36 text You’ve reached your usage limit for 4 Neon. Try again later or switch models.
\t\t\t43 scroll area, Value: Ask Gemini, Secondary Actions: scroll up, scroll down
\t\t\t\t44 text entry area (settable) Ask Gemini`;

  const res = await askGemini({
    prompt: 'Reply with PONG 42',
    model: 'neon',
    noLock: true,
    pollMs: 1,
    stablePolls: 1,
    runner: async (args) => {
      const cmd = args[1];
      if (cmd === 'list-apps') return { ok: true, result: { apps: [{ bundleId: 'com.google.GeminiMacOS' }] } };
      if (cmd === 'list-windows') return { ok: true, result: { windows: [{ id: 91768 }] } };
      if (cmd === 'get-app-state') return { ok: true, result: { snapshot: { treeText: STALE_QUOTA_CHAT_TREE } } };
      if (cmd === 'click' && args.includes('5')) return { ok: true, result: { snapshot: { treeText: NEW_CHAT_TREE } } };
      if (cmd === 'set-value') return { ok: true, result: { snapshot: { treeText: TYPED_TREE } } };
      if (cmd === 'click' && args.includes('94')) return { ok: true, result: { snapshot: { treeText: COMPLETED_TREE } } };
      throw new Error(`unexpected: ${args.join(' ')}`);
    },
  });

  assert.equal(res.exitCode, EXIT.OK);
  assert.equal(res.stdout, 'Summary\nPONG 42\nKey\nValue');
});

test('askGemini does not false-positive QUOTA_EXCEEDED on prompts or normal answers mentioning rate limits', async () => {
  const prompt = 'Explain HTTP 429 too many requests and quota exceeded handling';
  const STREAMING_RATE_LIMIT_TREE = `App=com.google.GeminiMacOS (pid 91093)
Window: "Gemini — Rate Limits", App: Gemini.

0 standard window Gemini — Rate Limits
\t1 split group
\t\t5 button New chat
\t\t32 menu button Account and settings
\t\t34 scroll area, Secondary Actions: scroll up, scroll down
\t\t\t35 heading ${prompt}
\t\t\t36 text HTTP 429 Too Many Requests means the client hit an API usage limit or quota exceeded threshold.
\t\t\t45 button 4 Neon, Choose model
\t\t\t46 button Stop`;

  const COMPLETED_RATE_LIMIT_TREE = `App=com.google.GeminiMacOS (pid 91093)
Window: "Gemini — Rate Limits", App: Gemini.

0 standard window Gemini — Rate Limits
\t1 split group
\t\t5 button New chat
\t\t32 menu button Account and settings
\t\t34 scroll area, Secondary Actions: scroll up, scroll down
\t\t\t35 heading ${prompt}
\t\t\t36 text HTTP 429 Too Many Requests means the client hit an API usage limit or quota exceeded threshold.
\t\t\t41 button Copy response
\t\t\t42 button Good response
\t\t\t43 scroll area, Value: Ask Gemini, Secondary Actions: scroll up, scroll down
\t\t\t\t44 text entry area (settable) Ask Gemini`;

  let stateCalls = 0;
  const res = await askGemini({
    prompt,
    model: 'neon',
    noLock: true,
    pollMs: 1,
    stablePolls: 1,
    runner: async (args) => {
      const cmd = args[1];
      if (cmd === 'list-apps') return { ok: true, result: { apps: [{ bundleId: 'com.google.GeminiMacOS' }] } };
      if (cmd === 'list-windows') return { ok: true, result: { windows: [{ id: 91768 }] } };
      if (cmd === 'get-app-state') {
        stateCalls++;
        if (stateCalls === 1) return { ok: true, result: { snapshot: { treeText: NEW_CHAT_TREE } } };
        return { ok: true, result: { snapshot: { treeText: COMPLETED_RATE_LIMIT_TREE } } };
      }
      if (cmd === 'set-value') return { ok: true, result: { snapshot: { treeText: TYPED_TREE } } };
      if (cmd === 'click' && args.includes('94')) return { ok: true, result: { snapshot: { treeText: STREAMING_RATE_LIMIT_TREE } } };
      throw new Error(`unexpected: ${args.join(' ')}`);
    },
  });

  assert.equal(res.exitCode, EXIT.OK);
  assert.equal(
    res.stdout,
    'HTTP 429 Too Many Requests means the client hit an API usage limit or quota exceeded threshold.',
  );
});

test('extractAnswer does not collide short prompt with answer subheadings starting with the prompt', () => {
  const SHORT_PROMPT_COLLISION_TREE = `App=com.google.GeminiMacOS (pid 91093)
Window: "Gemini — Summary", App: Gemini.

0 standard window Gemini — Summary
\t1 split group
\t\t5 button New chat
\t\t32 menu button Account and settings
\t\t34 scroll area, Secondary Actions: scroll up, scroll down
\t\t\t35 heading Summary
\t\t\t36 text Intro paragraph
\t\t\t37 heading Summary of key points
\t\t\t38 text Bullet details
\t\t\t41 button Good response`;

  const nodes = parseTree(SHORT_PROMPT_COLLISION_TREE);
  assert.equal(
    extractAnswer(nodes, 'Summary'),
    'Intro paragraph\nSummary of key points\nBullet details',
  );
});

const ASK_GEMINI_BIN = fileURLToPath(new URL('./ask-gemini.ts', import.meta.url));

function makeFakeOrca(dir: string, scriptBody: string) {
  const scriptPath = join(dir, 'fake-orca.mjs');
  writeFileSync(scriptPath, `#!/usr/bin/env node\n${scriptBody}`, 'utf8');
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

async function runAskGeminiCli(args: string[], { env = {}, stdin }: { env?: Record<string, string | undefined>; stdin?: string } = {}) {
  return await new Promise<{ exitCode: number; stdout: string; stderr: string }>((resolve) => {
    const child = execFile(
      process.execPath,
      [ASK_GEMINI_BIN, ...args],
      { env: { ...process.env, ...env }, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        resolve({
          exitCode: err ? ((err.code ?? 1) as number) : 0,
          stdout,
          stderr,
        });
      },
    );
    child.stdin?.on('error', () => {});
    if (stdin !== undefined) child.stdin?.end(stdin);
    else child.stdin?.end();
  });
}

test('askGemini requests --full-tree on actions and falls back to get-app-state when treeDiff is returned', async () => {
  const seenActions: string[][] = [];
  let forceDiffOnce = true;
  let stateCalls = 0;

  const res = await askGemini({
    prompt: 'Reply with PONG 42',
    model: 'hydrogen',
    noLock: true,
    pollMs: 1,
    stablePolls: 1,
    runner: async (args) => {
      const cmd = args[1];
      if (cmd === 'list-apps') return { ok: true, result: { apps: [{ bundleId: 'com.google.GeminiMacOS' }] } };
      if (cmd === 'list-windows') return { ok: true, result: { windows: [{ id: 91768 }] } };
      if (cmd === 'get-app-state') {
        stateCalls++;
        if (stateCalls === 1) {
          const STALE_TREE = NEW_CHAT_TREE.replace('5 button (selected) New chat', '5 button New chat');
          return { ok: true, result: { snapshot: { treeText: STALE_TREE } } };
        }
        if (stateCalls === 2) return { ok: true, result: { snapshot: { treeText: NEW_CHAT_TREE } } };
        return { ok: true, result: { snapshot: { treeText: COMPLETED_TREE } } };
      }
      if (cmd === 'click' || cmd === 'set-value') {
        seenActions.push(args);
        if (!args.includes('--full-tree')) {
          return { ok: true, result: { snapshot: { treeDiff: true, treeText: 'No change in the accessibility tree' } } };
        }
        if (cmd === 'click' && args.includes('5') && forceDiffOnce) {
          forceDiffOnce = false;
          return { ok: true, result: { snapshot: { treeDiff: true, treeText: '~\t\t5 button (selected) New chat' } } };
        }
        if (cmd === 'click' && args.includes('40')) {
          return {
            ok: true,
            result: {
              snapshot: {
                treeText: `${NEW_CHAT_TREE}\n\t\t\t54 popover\n\t\t\t\t56 button Everyday help, 4 Hydrogen\n\t\t\t\t57 button Deeper analysis, 4 Neon`,
              },
            },
          };
        }
        if (cmd === 'click' && args.includes('56')) {
          return {
            ok: true,
            result: {
              snapshot: {
                treeText: NEW_CHAT_TREE.replace('40 button 4 Neon, Choose model', '40 button 4 Hydrogen, Choose model'),
              },
            },
          };
        }
        if (cmd === 'set-value') return { ok: true, result: { snapshot: { treeText: TYPED_TREE } } };
        if (cmd === 'click' && args.includes('94')) return { ok: true, result: { snapshot: { treeText: STREAMING_TREE } } };
      }
      throw new Error(`unexpected: ${args.join(' ')}`);
    },
  });

  assert.equal(res.exitCode, EXIT.OK);
  assert.equal(res.stdout, 'Summary\nPONG 42\nKey\nValue');
  assert.ok(seenActions.length >= 4);
  for (const args of seenActions) {
    assert.ok(args.includes('--full-tree'), `expected --full-tree in: ${args.join(' ')}`);
  }
});

test('isAnswerComplete rejects snapshots containing non-sidebar truncation markers', () => {
  const TRUNCATED_RESPONSE_TREE = `App=com.google.GeminiMacOS (pid 91093)
Window: "Gemini — Long", App: Gemini.

0 standard window Gemini — Long
\t1 split group
\t\t5 button New chat
\t\t32 menu button Account and settings
\t\t34 scroll area, Secondary Actions: scroll up, scroll down
\t\t\t35 heading Reply with PONG 42
\t\t\t36 text Part 1
\t\t\t... 40 more not shown (snapshot limit)`;

  assert.equal(isAnswerComplete(parseTree(TRUNCATED_RESPONSE_TREE), 'Reply with PONG 42'), false);
});

test('askGemini expands truncated answer subtrees via --element-index and waits if Stop is revealed', async () => {
  const TRUNCATED_POLL_1 = `App=com.google.GeminiMacOS (pid 91093)
Window: "Gemini — Long", App: Gemini.

0 standard window Gemini — Long
\t1 split group
\t\t5 button New chat
\t\t32 menu button Account and settings
\t\t34 scroll area, Secondary Actions: scroll up, scroll down
\t\t\t35 heading Reply with PONG 42
\t\t\t36 text Part 1
\t\t\t... 40 more not shown (snapshot limit)`;

  const SUBTREE_34_STREAMING = `App=com.google.GeminiMacOS (pid 91093)
Window: "Gemini — Long", App: Gemini.
Showing element 34 and its descendants.

34 scroll area, Secondary Actions: scroll up, scroll down
\t35 heading Reply with PONG 42
\t36 text Part 1
\t37 button Stop`;

  const TRUNCATED_POLL_2 = TRUNCATED_POLL_1;
  const SUBTREE_34_COMPLETE = `App=com.google.GeminiMacOS (pid 91093)
Window: "Gemini — Long", App: Gemini.
Showing element 34 and its descendants.

34 scroll area, Secondary Actions: scroll up, scroll down
\t35 heading Reply with PONG 42
\t36 text Part 1
\t37 text Part 2 (complete)
\t38 button Good response`;

  let pollReads = 0;
  let subtreeReads = 0;
  const res = await askGemini({
    prompt: 'Reply with PONG 42',
    model: 'neon',
    noLock: true,
    pollMs: 1,
    stablePolls: 1,
    runner: async (args) => {
      const cmd = args[1];
      if (cmd === 'list-apps') return { ok: true, result: { apps: [{ bundleId: 'com.google.GeminiMacOS' }] } };
      if (cmd === 'list-windows') return { ok: true, result: { windows: [{ id: 91768 }] } };
      if (cmd === 'get-app-state') {
        const idxFlag = args.indexOf('--element-index');
        if (idxFlag !== -1) {
          assert.equal(args[idxFlag + 1], '34');
          subtreeReads++;
          if (subtreeReads === 1) {
            return { ok: true, result: { snapshot: { treeText: SUBTREE_34_STREAMING, truncation: { truncated: false } } } };
          }
          return { ok: true, result: { snapshot: { treeText: SUBTREE_34_COMPLETE, truncation: { truncated: false } } } };
        }
        pollReads++;
        if (pollReads === 1) return { ok: true, result: { snapshot: { treeText: NEW_CHAT_TREE } } };
        return { ok: true, result: { snapshot: { treeText: TRUNCATED_POLL_2, truncation: { truncated: true, maxNodes: 1200 } } } };
      }
      if (cmd === 'set-value') return { ok: true, result: { snapshot: { treeText: TYPED_TREE } } };
      if (cmd === 'click' && args.includes('94')) {
        return { ok: true, result: { snapshot: { treeText: TRUNCATED_POLL_1, truncation: { truncated: true, maxNodes: 1200 } } } };
      }
      throw new Error(`unexpected: ${args.join(' ')}`);
    },
  });

  assert.equal(res.exitCode, EXIT.OK);
  assert.equal(res.stdout, 'Part 1\nPart 2 (complete)');
  assert.equal(subtreeReads, 2);
});

test('askGemini refuses to return an incomplete answer when truncation cannot be resolved', async () => {
  const TRUNCATED_STUCK = `App=com.google.GeminiMacOS (pid 91093)
Window: "Gemini — Huge", App: Gemini.

0 standard window Gemini — Huge
\t1 split group
\t\t5 button New chat
\t\t32 menu button Account and settings
\t\t34 scroll area, Secondary Actions: scroll up, scroll down
\t\t\t35 heading Reply with PONG 42
\t\t\t36 text Partial answer only
\t\t\t... 900 more not shown (snapshot limit)`;

  const SUBTREE_STUCK = `App=com.google.GeminiMacOS (pid 91093)
Window: "Gemini — Huge", App: Gemini.
Showing element 34 and its descendants.

34 scroll area, Secondary Actions: scroll up, scroll down
\t35 heading Reply with PONG 42
\t36 text Partial answer only
\t... 500 more not shown (snapshot limit)`;

  let stateReads = 0;
  const res = await askGemini({
    prompt: 'Reply with PONG 42',
    model: 'neon',
    noLock: true,
    pollMs: 1,
    stablePolls: 2,
    timeoutMs: 100,
    runner: async (args) => {
      const cmd = args[1];
      if (cmd === 'list-apps') return { ok: true, result: { apps: [{ bundleId: 'com.google.GeminiMacOS' }] } };
      if (cmd === 'list-windows') return { ok: true, result: { windows: [{ id: 91768 }] } };
      if (cmd === 'get-app-state') {
        if (args.includes('--element-index')) {
          return { ok: true, result: { snapshot: { treeText: SUBTREE_STUCK, truncation: { truncated: true } } } };
        }
        stateReads++;
        if (stateReads === 1) return { ok: true, result: { snapshot: { treeText: NEW_CHAT_TREE } } };
        return { ok: true, result: { snapshot: { treeText: TRUNCATED_STUCK, truncation: { truncated: true } } } };
      }
      if (cmd === 'set-value') return { ok: true, result: { snapshot: { treeText: TYPED_TREE } } };
      if (cmd === 'click' && args.includes('94')) {
        return { ok: true, result: { snapshot: { treeText: TRUNCATED_STUCK, truncation: { truncated: true } } } };
      }
      throw new Error(`unexpected: ${args.join(' ')}`);
    },
  });

  assert.notEqual(res.exitCode, EXIT.OK);
  assert.equal(res.stdout, '');
  assert.match(res.stderr, /truncat|snapshot limit/i);
});

test('askGemini ignores truncation strictly inside Sidebar when chat answer is complete', async () => {
  const SIDEBAR_TRUNCATED_COMPLETE = `App=com.google.GeminiMacOS (pid 91093)
Window: "Gemini — PONG 42", App: Gemini.

0 standard window Gemini — PONG 42
\t1 split group
\t\t5 button New chat
\t\t6 scroll area, Secondary Actions: scroll up, scroll down
\t\t\t7 list Sidebar
\t\t\t\t8 outline row
\t\t\t\t\t9 cell
\t\t\t\t\t\t10 button Old chat
\t\t\t\t... 200 more not shown (snapshot limit)
\t\t32 menu button Account and settings
\t\t34 scroll area, Secondary Actions: scroll up, scroll down
\t\t\t35 heading Reply with PONG 42
\t\t\t36 text Complete answer
\t\t\t41 button Good response
\t\t43 scroll area, Value: Ask Gemini, Secondary Actions: scroll up, scroll down
\t\t\t44 text entry area (settable) Ask Gemini`;

  let stateCalls = 0;
  const res = await askGemini({
    prompt: 'Reply with PONG 42',
    model: 'neon',
    noLock: true,
    pollMs: 1,
    stablePolls: 1,
    runner: async (args) => {
      const cmd = args[1];
      if (cmd === 'list-apps') return { ok: true, result: { apps: [{ bundleId: 'com.google.GeminiMacOS' }] } };
      if (cmd === 'list-windows') return { ok: true, result: { windows: [{ id: 91768 }] } };
      if (cmd === 'get-app-state') {
        stateCalls++;
        if (stateCalls === 1) return { ok: true, result: { snapshot: { treeText: NEW_CHAT_TREE } } };
        return { ok: true, result: { snapshot: { treeText: SIDEBAR_TRUNCATED_COMPLETE, truncation: { truncated: true } } } };
      }
      if (cmd === 'set-value') return { ok: true, result: { snapshot: { treeText: TYPED_TREE } } };
      if (cmd === 'click' && args.includes('94')) {
        return { ok: true, result: { snapshot: { treeText: SIDEBAR_TRUNCATED_COMPLETE, truncation: { truncated: true } } } };
      }
      throw new Error(`unexpected: ${args.join(' ')}`);
    },
  });

  assert.equal(res.exitCode, EXIT.OK);
  assert.equal(res.stdout, 'Complete answer');
});

function makeFakeOrcaSh(dir: string, name: string, scriptBody: string) {
  const scriptPath = join(dir, name);
  writeFileSync(scriptPath, `#!/bin/sh\n${scriptBody}`, 'utf8');
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

test('askGemini uses --value-stdin without exposing hyphen or sensitive prompts in argv', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ask-gemini-cli-stdin-'));
  try {
    const argvLog = join(dir, 'argv.json');
    const promptState = join(dir, 'last-prompt.txt');
    const fakeOrca = makeFakeOrca(dir, `
      import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
      const args = process.argv.slice(2);
      const stdinText = readFileSync(0, 'utf8');
      appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify({ args, stdinText }) + '\\n');
      const cmd = args[1];
      const emit = (result) => process.stdout.write(JSON.stringify({ ok: true, result }));
      if (cmd === 'list-apps') emit({ apps: [{ bundleId: 'com.google.GeminiMacOS' }] });
      else if (cmd === 'list-windows') emit({ windows: [{ id: 91768 }] });
      else if (cmd === 'get-app-state') emit({ snapshot: { treeText: ${JSON.stringify(NEW_CHAT_TREE)} } });
      else if (cmd === 'set-value') {
        if (!args.includes('--value-stdin') || args.includes('--value')) process.exit(2);
        writeFileSync(${JSON.stringify(promptState)}, stdinText.replace(/\\s+/g, ' '), 'utf8');
        emit({ snapshot: { treeText: ${JSON.stringify(TYPED_TREE)} } });
      } else if (cmd === 'click') {
        const p = existsSync(${JSON.stringify(promptState)}) ? readFileSync(${JSON.stringify(promptState)}, 'utf8') : 'Reply with PONG 42';
        emit({ snapshot: { treeText: ${JSON.stringify(COMPLETED_TREE)}.replace('35 heading Reply with PONG 42', '35 heading ' + p) } });
      }
    `);

    const secretPrompt = '- sensitive token --help';
    const res = await runAskGeminiCli(['--model', 'neon', '--timeout', '2000', '--no-lock', '--', secretPrompt], {
      env: { ORCA_CLI_COMMAND: fakeOrca, BANK_ORCA_TIMEOUT_MS: '1', BANK_GEMINI_POLL_MS: '1', BANK_GEMINI_STABLE_POLLS_COUNT: '1' },
    });

    assert.equal(res.exitCode, EXIT.OK, `expected OK, got ${res.exitCode}: ${res.stderr}`);
    assert.equal(res.stdout.trim(), 'Summary\nPONG 42\nKey\nValue');
    const calls = readFileSync(argvLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const setCall = calls.find((c) => c.args[1] === 'set-value');
    assert.ok(setCall, 'expected set-value call');
    assert.ok(setCall.args.includes('--value-stdin'));
    assert.ok(!setCall.args.includes('--value'));
    assert.ok(!setCall.args.includes(secretPrompt));
    assert.equal(setCall.stdinText, secretPrompt);

    const stdinPrompt = '- line one\n--json line two';
    const stdinRes = await runAskGeminiCli(['--model', 'neon', '--timeout', '2000', '--no-lock'], {
      stdin: stdinPrompt,
      env: { ORCA_CLI_COMMAND: fakeOrca, BANK_ORCA_TIMEOUT_MS: '1', BANK_GEMINI_POLL_MS: '1', BANK_GEMINI_STABLE_POLLS_COUNT: '1' },
    });
    assert.equal(stdinRes.exitCode, EXIT.OK, `expected OK from stdin, got ${stdinRes.exitCode}: ${stdinRes.stderr}`);
    const callsAfter = readFileSync(argvLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const lastSetCall = callsAfter.filter((c) => c.args[1] === 'set-value').at(-1);
    assert.equal(lastSetCall.stdinText, stdinPrompt);
    assert.ok(!lastSetCall.args.includes('--value'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('askGemini reports clear timeout/killed diagnostics and does not leak prompt on set-value kill', async () => {
  const hangTimeoutMs = 10000;
  const dir = mkdtempSync(join(tmpdir(), 'ask-gemini-cli-kill-'));
  try {
    const hangOrca = makeFakeOrcaSh(dir, 'hang-orca.sh', `
      case "$2" in
        list-apps) printf '%s' ${JSON.stringify(JSON.stringify({ ok: true, result: { apps: [{ bundleId: 'com.google.GeminiMacOS' }] } }))} ;;
        list-windows) printf '%s' ${JSON.stringify(JSON.stringify({ ok: true, result: { windows: [{ id: 91768 }] } }))} ;;
        get-app-state) printf '%s' ${JSON.stringify(JSON.stringify({ ok: true, result: { snapshot: { treeText: NEW_CHAT_TREE } } }))} ;;
        set-value) exec sleep 60 ;;
      esac
    `);
    const secret = 'TOP_SECRET_PROMPT_BODY';
    const timedOut = await runAskGeminiCli(['--no-lock', '--timeout', '2000'], {
      stdin: secret,
      env: { ORCA_CLI_COMMAND: hangOrca, BANK_GEMINI_ORCA_TIMEOUT_MS: String(hangTimeoutMs) },
    });
    assert.equal(timedOut.exitCode, EXIT.ERROR);
    assert.match(timedOut.stderr, /orca computer set-value/i);
    assert.match(timedOut.stderr, new RegExp(`timed out after ${hangTimeoutMs}ms`, 'i'));
    assert.match(timedOut.stderr, /SIGTERM/);
    assert.ok(!timedOut.stderr.includes(secret));

    const sigkillOrca = makeFakeOrcaSh(dir, 'kill-orca.sh', `
      if [ "$2" = "list-apps" ]; then
        kill -KILL $$
      fi
    `);
    const killed = await runAskGeminiCli(['--no-lock', '--timeout', '2000', 'hello'], {
      env: { ORCA_CLI_COMMAND: sigkillOrca },
    });
    assert.equal(killed.exitCode, EXIT.ERROR);
    assert.match(killed.stderr, /orca computer list-apps/i);
    assert.match(killed.stderr, /SIGKILL/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('askGemini expands chat scroll area when truncation flag is set without markers and fails if still truncated', async () => {
  const PARTIAL_NO_MARKER = `App=com.google.GeminiMacOS (pid 91093)
Window: "Gemini — Long", App: Gemini.

0 standard window Gemini — Long
\t1 split group
\t\t5 button New chat
\t\t32 menu button Account and settings
\t\t34 scroll area, Secondary Actions: scroll up, scroll down
\t\t\t35 heading Reply with PONG 42
\t\t\t36 text Part 1`;

  const SUBTREE_FULL = `App=com.google.GeminiMacOS (pid 91093)
Window: "Gemini — Long", App: Gemini.
Showing element 34 and its descendants.

34 scroll area, Secondary Actions: scroll up, scroll down
\t35 heading Reply with PONG 42
\t36 text Part 1
\t37 text Part 2
\t38 button Good response`;

  let mode = 'resolve';
  const runScenario = async () => askGemini({
    prompt: 'Reply with PONG 42',
    model: 'neon',
    noLock: true,
    pollMs: 1,
    stablePolls: 1,
    runner: async (args) => {
      const cmd = args[1];
      if (cmd === 'list-apps') return { ok: true, result: { apps: [{ bundleId: 'com.google.GeminiMacOS' }] } };
      if (cmd === 'list-windows') return { ok: true, result: { windows: [{ id: 91768 }] } };
      if (cmd === 'get-app-state') {
        if (args.includes('--element-index')) {
          assert.equal(args[args.indexOf('--element-index') + 1], '34');
          if (mode === 'resolve') {
            return { ok: true, result: { snapshot: { treeText: SUBTREE_FULL, truncation: { truncated: false } } } };
          }
          return { ok: true, result: { snapshot: { treeText: SUBTREE_FULL, truncation: { truncated: true, maxDepthReached: true } } } };
        }
        return { ok: true, result: { snapshot: { treeText: NEW_CHAT_TREE } } };
      }
      if (cmd === 'set-value') return { ok: true, result: { snapshot: { treeText: TYPED_TREE } } };
      if (cmd === 'click' && args.includes('94')) {
        return { ok: true, result: { snapshot: { treeText: PARTIAL_NO_MARKER, truncation: { truncated: true } } } };
      }
      throw new Error(`unexpected: ${args.join(' ')}`);
    },
  });

  const resolved = await runScenario();
  assert.equal(resolved.exitCode, EXIT.OK);
  assert.equal(resolved.stdout, 'Part 1\nPart 2');

  mode = 'stuck';
  const stuck = await runScenario();
  assert.equal(stuck.exitCode, EXIT.ERROR);
  assert.equal(stuck.stdout, '');
  assert.match(stuck.stderr, /truncat|snapshot limit/i);
});

test('askGemini expands chat scroll area when maxDepthReached is set alongside Sidebar truncation', async () => {
  const SIDEBAR_AND_MAX_DEPTH = `App=com.google.GeminiMacOS (pid 91093)
Window: "Gemini — Deep", App: Gemini.

0 standard window Gemini — Deep
\t1 split group
\t\t5 button New chat
\t\t6 scroll area, Secondary Actions: scroll up, scroll down
\t\t\t7 list Sidebar
\t\t\t\t8 outline row
\t\t\t\t\t9 cell
\t\t\t\t\t\t10 button Old chat
\t\t\t\t... 200 more not shown (snapshot limit)
\t\t32 menu button Account and settings
\t\t34 scroll area, Secondary Actions: scroll up, scroll down
\t\t\t35 heading Reply with PONG 42
\t\t\t36 text Part 1`;

  const SUBTREE_34_FULL = `App=com.google.GeminiMacOS (pid 91093)
Window: "Gemini — Deep", App: Gemini.
Showing element 34 and its descendants.

34 scroll area, Secondary Actions: scroll up, scroll down
\t35 heading Reply with PONG 42
\t36 text Part 1
\t37 text Part 2 (deep)
\t38 button Good response`;

  const res = await askGemini({
    prompt: 'Reply with PONG 42',
    model: 'neon',
    noLock: true,
    pollMs: 1,
    stablePolls: 1,
    runner: async (args) => {
      const cmd = args[1];
      if (cmd === 'list-apps') return { ok: true, result: { apps: [{ bundleId: 'com.google.GeminiMacOS' }] } };
      if (cmd === 'list-windows') return { ok: true, result: { windows: [{ id: 91768 }] } };
      if (cmd === 'get-app-state') {
        if (args.includes('--element-index')) {
          assert.equal(args[args.indexOf('--element-index') + 1], '34');
          return { ok: true, result: { snapshot: { treeText: SUBTREE_34_FULL, truncation: { truncated: false, maxDepthReached: false } } } };
        }
        return { ok: true, result: { snapshot: { treeText: NEW_CHAT_TREE } } };
      }
      if (cmd === 'set-value') return { ok: true, result: { snapshot: { treeText: TYPED_TREE } } };
      if (cmd === 'click' && args.includes('94')) {
        return { ok: true, result: { snapshot: { treeText: SIDEBAR_AND_MAX_DEPTH, truncation: { truncated: true, maxDepthReached: true } } } };
      }
      throw new Error(`unexpected: ${args.join(' ')}`);
    },
  });

  assert.equal(res.exitCode, EXIT.OK);
  assert.equal(res.stdout, 'Part 1\nPart 2 (deep)');
});

test('askGemini expands outer truncated subtrees before inner ones so outer splices do not clobber inner expansions', async () => {
  const NESTED_TRUNCATED = `App=com.google.GeminiMacOS (pid 91093)
Window: "Gemini — Nested", App: Gemini.

0 standard window Gemini — Nested
\t1 split group
\t\t5 button New chat
\t\t32 menu button Account and settings
\t\t34 scroll area, Secondary Actions: scroll up, scroll down
\t\t\t35 heading Reply with PONG 42
\t\t\t36 table row
\t\t\t\t37 cell
\t\t\t\t\t38 text Part 1
\t\t\t\t\t... 30 more not shown (snapshot limit)
\t\t\t... 20 more not shown (snapshot limit)`;

  const SUBTREE_34 = `App=com.google.GeminiMacOS (pid 91093)
Window: "Gemini — Nested", App: Gemini.
Showing element 34 and its descendants.

34 scroll area, Secondary Actions: scroll up, scroll down
\t35 heading Reply with PONG 42
\t36 table row
\t\t37 cell
\t\t\t38 text Part 1
\t\t\t... 30 more not shown (snapshot limit)
\t39 text Part 3
\t40 button Good response`;

  const SUBTREE_37 = `App=com.google.GeminiMacOS (pid 91093)
Window: "Gemini — Nested", App: Gemini.
Showing element 37 and its descendants.

37 cell
\t38 text Part 1
\t41 text Part 2`;

  const expandedOrder: string[] = [];
  const res = await askGemini({
    prompt: 'Reply with PONG 42',
    model: 'neon',
    noLock: true,
    pollMs: 1,
    stablePolls: 1,
    runner: async (args) => {
      const cmd = args[1];
      if (cmd === 'list-apps') return { ok: true, result: { apps: [{ bundleId: 'com.google.GeminiMacOS' }] } };
      if (cmd === 'list-windows') return { ok: true, result: { windows: [{ id: 91768 }] } };
      if (cmd === 'get-app-state') {
        const idxFlag = args.indexOf('--element-index');
        if (idxFlag !== -1) {
          const idx = args[idxFlag + 1];
          expandedOrder.push(idx);
          if (idx === '34') return { ok: true, result: { snapshot: { treeText: SUBTREE_34, truncation: { truncated: true } } } };
          if (idx === '37') return { ok: true, result: { snapshot: { treeText: SUBTREE_37, truncation: { truncated: false } } } };
        }
        return { ok: true, result: { snapshot: { treeText: NEW_CHAT_TREE } } };
      }
      if (cmd === 'set-value') return { ok: true, result: { snapshot: { treeText: TYPED_TREE } } };
      if (cmd === 'click' && args.includes('94')) {
        return { ok: true, result: { snapshot: { treeText: NESTED_TRUNCATED, truncation: { truncated: true } } } };
      }
      throw new Error(`unexpected: ${args.join(' ')}`);
    },
  });

  assert.equal(res.exitCode, EXIT.OK);
  assert.equal(res.stdout, 'Part 1\nPart 2\nPart 3');
  assert.deepEqual(expandedOrder, ['34', '37']);
});

test('askGemini falls back to get-app-state on diff-formatted treeText even when snapshot.treeDiff is omitted', async () => {
  const STALE_TREE = NEW_CHAT_TREE.replace('5 button (selected) New chat', '5 button New chat');
  let stateCalls = 0;

  const res = await askGemini({
    prompt: 'Reply with PONG 42',
    model: 'neon',
    noLock: true,
    pollMs: 1,
    stablePolls: 1,
    runner: async (args) => {
      const cmd = args[1];
      if (cmd === 'list-apps') return { ok: true, result: { apps: [{ bundleId: 'com.google.GeminiMacOS' }] } };
      if (cmd === 'list-windows') return { ok: true, result: { windows: [{ id: 91768 }] } };
      if (cmd === 'get-app-state') {
        stateCalls++;
        if (stateCalls === 1) return { ok: true, result: { snapshot: { treeText: STALE_TREE } } };
        if (stateCalls === 2) return { ok: true, result: { snapshot: { treeText: NEW_CHAT_TREE } } };
        return { ok: true, result: { snapshot: { treeText: COMPLETED_TREE } } };
      }
      if (cmd === 'click' && args.includes('5')) {
        return {
          ok: true,
          result: {
            snapshot: {
              treeText: 'App=com.google.GeminiMacOS (pid 91093)\nWindow: "Gemini — New chat", App: Gemini.\n\n~\t\t5 button (selected) New chat\nThe focused UI element is 5.',
            },
          },
        };
      }
      if (cmd === 'set-value') return { ok: true, result: { snapshot: { treeText: TYPED_TREE } } };
      if (cmd === 'click' && args.includes('94')) return { ok: true, result: { snapshot: { treeText: COMPLETED_TREE } } };
      throw new Error(`unexpected: ${args.join(' ')}`);
    },
  });

  assert.equal(res.exitCode, EXIT.OK);
  assert.equal(res.stdout, 'Summary\nPONG 42\nKey\nValue');
});

test('askGemini fails when one expanded subtree hits unresolvable maxDepthReached even if a sibling resolves, and keeps CLI stderr single-line', async () => {
  const TWO_BRANCH_TRUNCATED = `App=com.google.GeminiMacOS (pid 91093)
Window: "Gemini — Two", App: Gemini.

0 standard window Gemini — Two
\t1 split group
\t\t5 button New chat
\t\t32 menu button Account and settings
\t\t34 scroll area, Secondary Actions: scroll up, scroll down
\t\t\t35 heading Reply with PONG 42
\t\t\t36 table row
\t\t\t\t37 text Part 1
\t\t\t\t... 10 more not shown (snapshot limit)
\t\t\t39 table row
\t\t\t\t40 text Part 2
\t\t\t\t... 10 more not shown (snapshot limit)`;

  const SUBTREE_36_STILL_DEPTH_LIMITED = `App=com.google.GeminiMacOS (pid 91093)
Window: "Gemini — Two", App: Gemini.
Showing element 36 and its descendants.

36 table row
\t37 text Part 1`;

  const SUBTREE_39_OK = `App=com.google.GeminiMacOS (pid 91093)
Window: "Gemini — Two", App: Gemini.
Showing element 39 and its descendants.

39 table row
\t40 text Part 2
\t41 button Good response`;

  const res = await askGemini({
    prompt: 'Reply with PONG 42',
    model: 'neon',
    noLock: true,
    pollMs: 1,
    stablePolls: 1,
    runner: async (args) => {
      const cmd = args[1];
      if (cmd === 'list-apps') return { ok: true, result: { apps: [{ bundleId: 'com.google.GeminiMacOS' }] } };
      if (cmd === 'list-windows') return { ok: true, result: { windows: [{ id: 91768 }] } };
      if (cmd === 'get-app-state') {
        const idxFlag = args.indexOf('--element-index');
        if (idxFlag !== -1) {
          const idx = args[idxFlag + 1];
          if (idx === '36') return { ok: true, result: { snapshot: { treeText: SUBTREE_36_STILL_DEPTH_LIMITED, truncation: { truncated: true, maxDepthReached: true } } } };
          if (idx === '39') return { ok: true, result: { snapshot: { treeText: SUBTREE_39_OK, truncation: { truncated: false } } } };
        }
        return { ok: true, result: { snapshot: { treeText: NEW_CHAT_TREE } } };
      }
      if (cmd === 'set-value') return { ok: true, result: { snapshot: { treeText: TYPED_TREE } } };
      if (cmd === 'click' && args.includes('94')) {
        return { ok: true, result: { snapshot: { treeText: TWO_BRANCH_TRUNCATED, truncation: { truncated: true } } } };
      }
      throw new Error(`unexpected: ${args.join(' ')}`);
    },
  });

  assert.equal(res.exitCode, EXIT.ERROR);
  assert.equal(res.stdout, '');
  assert.match(res.stderr, /truncat|snapshot limit/i);

  const dir = mkdtempSync(join(tmpdir(), 'ask-gemini-cli-multiline-'));
  try {
    const multilineErrOrca = makeFakeOrcaSh(dir, 'err-orca.sh', `
      printf 'first detail\\nsecond detail\\n' >&2
      exit 3
    `);
    const cliRes = await runAskGeminiCli(['--no-lock', 'hello'], {
      env: { ORCA_CLI_COMMAND: multilineErrOrca },
    });
    assert.equal(cliRes.exitCode, EXIT.ERROR);
    assert.equal(cliRes.stderr.trim().split('\n').length, 1);
    assert.match(cliRes.stderr, /orca computer list-apps failed \(exit 3\): first detail second detail/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('askGemini rejects missing modelPicker when model is explicit and allows omitted model', async () => {
  const NO_PICKER_TREE = NEW_CHAT_TREE.replace('\n\t\t\t40 button 4 Neon, Choose model, Secondary Actions: 4 Neon', '');
  assert.equal(findControl(parseTree(NO_PICKER_TREE), 'modelPicker'), null);

  for (const model of ['hydrogen', 'neon']) {
    const calls: string[][] = [];

    let stateCalls = 0;
    const res = await askGemini({
      prompt: 'Reply with PONG 42',
      model,
      noLock: true,
      pollMs: 1,
      stablePolls: 1,
      runner: async (args) => {
        calls.push(args);
        const cmd = args[1];
        if (cmd === 'list-apps') return { ok: true, result: { apps: [{ bundleId: 'com.google.GeminiMacOS' }] } };
        if (cmd === 'list-windows') return { ok: true, result: { windows: [{ id: 91768 }] } };
        if (cmd === 'get-app-state') {
          stateCalls++;
          if (stateCalls === 1) return { ok: true, result: { snapshot: { treeText: NO_PICKER_TREE } } };
          return { ok: true, result: { snapshot: { treeText: COMPLETED_TREE } } };
        }
        if (cmd === 'set-value') return { ok: true, result: { snapshot: { treeText: TYPED_TREE } } };
        if (cmd === 'click' && args.includes('94')) return { ok: true, result: { snapshot: { treeText: COMPLETED_TREE } } };
        throw new Error(`unexpected: ${args.join(' ')}`);
      },
    });
    assert.equal(res.exitCode, EXIT.MODEL_UNAVAILABLE, `model=${model} should fail with MODEL_UNAVAILABLE`);
    assert.match(res.stderr, /model picker/i);
    assert.ok(!calls.some((a) => a[1] === 'set-value' || a[1] === 'click'), `model=${model} should not submit prompt`);
  }

  const emptyModelRes = await askGemini({
    prompt: 'Reply with PONG 42',
    model: '',
    noLock: true,
    runner: async (args) => {
      throw new Error(`unexpected: ${args.join(' ')}`);
    },
  });
  assert.equal(emptyModelRes.exitCode, EXIT.USAGE);

  let omittedStateCalls = 0;
  const omittedRes = await askGemini({
    prompt: 'Reply with PONG 42',
    noLock: true,
    pollMs: 1,
    stablePolls: 1,
    runner: async (args) => {
      const cmd = args[1];
      if (cmd === 'list-apps') return { ok: true, result: { apps: [{ bundleId: 'com.google.GeminiMacOS' }] } };
      if (cmd === 'list-windows') return { ok: true, result: { windows: [{ id: 91768 }] } };
      if (cmd === 'get-app-state') {
        omittedStateCalls++;
        if (omittedStateCalls === 1) return { ok: true, result: { snapshot: { treeText: NO_PICKER_TREE } } };
        return { ok: true, result: { snapshot: { treeText: COMPLETED_TREE } } };
      }
      if (cmd === 'set-value') return { ok: true, result: { snapshot: { treeText: TYPED_TREE } } };
      if (cmd === 'click' && args.includes('94')) return { ok: true, result: { snapshot: { treeText: COMPLETED_TREE } } };
      throw new Error(`unexpected: ${args.join(' ')}`);
    },
  });
  assert.equal(omittedRes.exitCode, EXIT.OK);
  assert.equal(omittedRes.stdout, 'Summary\nPONG 42\nKey\nValue');

  const dir = mkdtempSync(join(tmpdir(), 'ask-gemini-cli-picker-'));
  try {
    const argvLog = join(dir, 'argv.log');
    const fakeOrca = makeFakeOrca(dir, `
      import { appendFileSync } from 'node:fs';
      const args = process.argv.slice(2);
      appendFileSync(${JSON.stringify(argvLog)}, args.join(' ') + '\\n');
      const cmd = args[1];
      const emit = (result) => process.stdout.write(JSON.stringify({ ok: true, result }));
      if (cmd === 'list-apps') emit({ apps: [{ bundleId: 'com.google.GeminiMacOS' }] });
      else if (cmd === 'list-windows') emit({ windows: [{ id: 91768 }] });
      else if (cmd === 'get-app-state') emit({ snapshot: { treeText: ${JSON.stringify(NO_PICKER_TREE)} } });
      else if (cmd === 'set-value') emit({ snapshot: { treeText: ${JSON.stringify(TYPED_TREE)} } });
      else if (cmd === 'click') emit({ snapshot: { treeText: ${JSON.stringify(COMPLETED_TREE)} } });
    `);

    const cliExplicit = await runAskGeminiCli(['--no-lock', '--model', 'neon', 'Reply with PONG 42'], {
      env: { ORCA_CLI_COMMAND: fakeOrca, BANK_GEMINI_POLL_MS: '1', BANK_GEMINI_STABLE_POLLS_COUNT: '1' },
    });
    assert.equal(cliExplicit.exitCode, EXIT.MODEL_UNAVAILABLE);
    assert.match(cliExplicit.stderr, /model picker/i);
    assert.ok(!readFileSync(argvLog, 'utf8').includes('set-value'));

    const cliOmitted = await runAskGeminiCli(['--no-lock', 'Reply with PONG 42'], {
      env: { ORCA_CLI_COMMAND: fakeOrca, BANK_GEMINI_POLL_MS: '1', BANK_GEMINI_STABLE_POLLS_COUNT: '1' },
    });
    assert.equal(cliOmitted.exitCode, EXIT.OK, `expected OK when --model omitted, got ${cliOmitted.exitCode}: ${cliOmitted.stderr}`);
    assert.equal(cliOmitted.stdout.trim(), 'Summary\nPONG 42\nKey\nValue');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('askGemini expands truncated get-app-state subtree to find modelPicker when New chat is already selected', async () => {
  const TRUNCATED_SELECTED_CHAT = `App=com.google.GeminiMacOS (pid 91093)
Window: "Gemini — New chat", App: Gemini.

0 standard window Gemini — New chat
\t1 split group
\t\t5 button (selected) New chat
\t\t32 menu button Account and settings
\t\t34 scroll area, Secondary Actions: scroll up, scroll down
\t\t\t35 text Hi Ya, what’s on your mind?
\t\t\t36 scroll area, Value: Ask Gemini, Secondary Actions: scroll up, scroll down
\t\t\t\t37 text entry area (settable) Ask Gemini
\t\t\t... 4 more not shown (snapshot limit)`;

  const SUBTREE_34_WITH_PICKER = `App=com.google.GeminiMacOS (pid 91093)
Window: "Gemini — New chat", App: Gemini.
Showing element 34 and its descendants.

34 scroll area, Secondary Actions: scroll up, scroll down
\t35 text Hi Ya, what’s on your mind?
\t36 scroll area, Value: Ask Gemini, Secondary Actions: scroll up, scroll down
\t\t37 text entry area (settable) Ask Gemini
\t40 button 4 Neon, Choose model, Secondary Actions: 4 Neon`;

  let stateCalls = 0;
  let expanded34 = false;
  const res = await askGemini({
    prompt: 'Reply with PONG 42',
    model: 'hydrogen',
    noLock: true,
    pollMs: 1,
    stablePolls: 1,
    runner: async (args) => {
      const cmd = args[1];
      if (cmd === 'list-apps') return { ok: true, result: { apps: [{ bundleId: 'com.google.GeminiMacOS' }] } };
      if (cmd === 'list-windows') return { ok: true, result: { windows: [{ id: 91768 }] } };
      if (cmd === 'get-app-state') {
        if (args.includes('--element-index')) {
          assert.equal(args[args.indexOf('--element-index') + 1], '34');
          expanded34 = true;
          return { ok: true, result: { snapshot: { treeText: SUBTREE_34_WITH_PICKER, truncation: { truncated: false } } } };
        }
        stateCalls++;
        if (stateCalls === 1) {
          return { ok: true, result: { snapshot: { treeText: TRUNCATED_SELECTED_CHAT, truncation: { truncated: true } } } };
        }
        return { ok: true, result: { snapshot: { treeText: COMPLETED_TREE } } };
      }
      if (cmd === 'click' && args.includes('40')) {
        return {
          ok: true,
          result: {
            snapshot: {
              treeText: `${NEW_CHAT_TREE}\n\t\t\t54 popover\n\t\t\t\t56 button Everyday help, 4 Hydrogen\n\t\t\t\t57 button Deeper analysis, 4 Neon`,
            },
          },
        };
      }
      if (cmd === 'click' && args.includes('56')) {
        return {
          ok: true,
          result: {
            snapshot: {
              treeText: NEW_CHAT_TREE.replace('40 button 4 Neon, Choose model', '40 button 4 Hydrogen, Choose model'),
            },
          },
        };
      }
      if (cmd === 'set-value') return { ok: true, result: { snapshot: { treeText: TYPED_TREE } } };
      if (cmd === 'click' && args.includes('94')) return { ok: true, result: { snapshot: { treeText: COMPLETED_TREE } } };
      throw new Error(`unexpected: ${args.join(' ')}`);
    },
  });

  assert.equal(res.exitCode, EXIT.OK);
  assert.equal(res.stdout, 'Summary\nPONG 42\nKey\nValue');
  assert.equal(expanded34, true);
});

test('askGemini reports quota or missing-input error before checking modelPicker when input is absent', async () => {
  const NO_INPUT_QUOTA_TREE = `App=com.google.GeminiMacOS (pid 91093)
Window: "Gemini — Research", App: Gemini.

0 standard window Gemini — Research
\t1 split group
\t\t5 button (selected) New chat
\t\t32 menu button Account and settings
\t\t34 scroll area, Secondary Actions: scroll up, scroll down
\t\t\t36 text You’ve reached your usage limit for 4 Neon. Try again later or switch models.`;

  const res = await askGemini({
    prompt: 'Reply with PONG 42',
    model: 'hydrogen',
    noLock: true,
    runner: async (args) => {
      const cmd = args[1];
      if (cmd === 'list-apps') return { ok: true, result: { apps: [{ bundleId: 'com.google.GeminiMacOS' }] } };
      if (cmd === 'list-windows') return { ok: true, result: { windows: [{ id: 91768 }] } };
      if (cmd === 'get-app-state') return { ok: true, result: { snapshot: { treeText: NO_INPUT_QUOTA_TREE } } };
      throw new Error(`unexpected: ${args.join(' ')}`);
    },
  });
  assert.equal(res.exitCode, EXIT.QUOTA_EXCEEDED);
});
